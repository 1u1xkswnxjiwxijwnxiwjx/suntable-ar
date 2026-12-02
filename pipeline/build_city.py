"""
SunTable AR - offline data pipeline.

Input : NYC Open Data "Building Footprints" GeoJSON (WGS84 lon/lat), clipped to the study area.
Output: web/city.json with, per building:
          id, height (m), footprint polygon(s) in a local East-North frame (m),
          and (with --pv) roof area, annual insolation, annual PV yield,
          shaded fraction of direct sun, and a 12x24 month-by-hour sun-fraction table.

Usage:
  python build_city.py footprints.geojson ../web/city.json --pv
  python build_city.py footprints.geojson ../web/city.json --lat 40.745 --lon -73.950 --half 300 --pv
"""
import argparse
import json
import math
import time

import numpy as np
from shapely.geometry import shape, box, Polygon, MultiPolygon
from shapely.ops import unary_union

FT = 0.3048


def project(lon, lat, lon0, lat0):
    """Local tangent-plane approximation (good to cm level over ~1 km)."""
    x = (lon - lon0) * math.cos(math.radians(lat0)) * 111320.0
    y = (lat - lat0) * 110540.0
    return x, y


def to_local(geom, lon0, lat0):
    def ring(coords):
        return [project(lon, lat, lon0, lat0) for lon, lat, *_ in coords]

    polys = [geom] if isinstance(geom, Polygon) else list(geom.geoms)
    out = []
    for p in polys:
        out.append(Polygon(ring(p.exterior.coords), [ring(i.coords) for i in p.interiors]))
    return out


def get_height(props):
    for k in ("heightroof", "height_roof", "HEIGHTROOF", "height"):
        v = props.get(k)
        if v not in (None, ""):
            try:
                return float(v) * FT
            except ValueError:
                pass
    return None


def get_id(props, i):
    for k in ("bin", "BIN", "doitt_id", "DOITT_ID", "base_bbl"):
        if props.get(k):
            return str(props[k])
    return f"b{i}"


def load_buildings(path, lat0, lon0, half):
    gj = json.load(open(path))
    clip = box(-half, -half, half, half)
    out = []
    for i, f in enumerate(gj["features"]):
        if not f.get("geometry"):
            continue
        h = get_height(f.get("properties", {}))
        if h is None or h < 2.0:
            continue
        bid = get_id(f["properties"], i)
        for p in to_local(shape(f["geometry"]), lon0, lat0):
            p = p.buffer(0).intersection(clip).simplify(0.4, preserve_topology=True)
            parts = [p] if isinstance(p, Polygon) else [g for g in getattr(p, "geoms", []) if isinstance(g, Polygon)]
            for q in parts:
                if q.is_empty or q.area < 8:
                    continue
                out.append({"id": bid, "h": round(h, 2), "poly": q})
    return out


# ---------------------------------------------------------------- solar / PV
def compute_pv(buildings, lat0, lon0, spacing=3.0, max_pts=60,
               eff=0.20, pr=0.80, usable=0.65):
    import pandas as pd
    import pvlib
    import trimesh

    print("building mesh ...")
    meshes = []
    for b in buildings:
        try:
            m = trimesh.creation.extrude_polygon(b["poly"], b["h"])
            meshes.append(m)
        except Exception:
            pass
    scene = trimesh.util.concatenate(meshes)
    try:
        from trimesh.ray.ray_pyembree import RayMeshIntersector
        caster = RayMeshIntersector(scene)
        print("  using embree")
    except Exception:
        caster = scene.ray

    # Representative day per month (15th) x 24 hours, weighted by days in month
    loc = pvlib.location.Location(lat0, lon0, tz="America/New_York", altitude=10)
    days_in_month = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    rows = []
    for m in range(1, 13):
        for hr in range(24):
            rows.append(pd.Timestamp(2026, m, 15, hr, 30, tz="America/New_York"))
    times = pd.DatetimeIndex(rows)
    sp = loc.get_solarposition(times)
    cs = loc.get_clearsky(times, model="ineichen")
    # Clear-sky overestimates real weather; NYC clear-sky index ~0.72 annual average
    KT = 0.72
    zen = np.radians(sp["apparent_zenith"].values)
    az = np.radians(sp["azimuth"].values)
    up = zen < math.radians(89)
    dni = cs["dni"].values * KT
    dhi = cs["dhi"].values * KT
    weights = np.repeat(days_in_month, 24)  # hours represented by each sample

    # sun direction in local frame: x=east, y=north, z=up
    sun = np.stack([np.sin(az) * np.sin(zen), np.cos(az) * np.sin(zen), np.cos(zen)], axis=1)
    idx_up = np.where(up)[0]
    print(f"  {len(idx_up)} daylight timesteps")

    t0 = time.time()
    for bi, b in enumerate(buildings):
        poly = b["poly"]
        minx, miny, maxx, maxy = poly.bounds
        xs = np.arange(minx + spacing / 2, maxx, spacing)
        ys = np.arange(miny + spacing / 2, maxy, spacing)
        from shapely import contains_xy
        gx, gy = np.meshgrid(xs, ys)
        gx, gy = gx.ravel(), gy.ravel()
        inside = contains_xy(poly, gx, gy) if len(gx) else np.array([], bool)
        pts = np.stack([gx[inside], gy[inside]], 1)
        if len(pts) == 0:
            rp = poly.representative_point()
            pts = np.array([[rp.x, rp.y]])
        if len(pts) > max_pts:
            pts = pts[np.random.default_rng(bi).choice(len(pts), max_pts, replace=False)]
        P = len(pts)
        T = len(idx_up)
        origins = np.column_stack([pts, np.full(P, b["h"] + 0.05)])
        O = np.repeat(origins, T, axis=0)
        D = np.tile(sun[idx_up], (P, 1))
        hit = caster.intersects_any(O, D).reshape(P, T)
        lit_frac = 1.0 - hit.mean(axis=0)  # fraction of roof points in sun, per timestep

        direct = dni[idx_up] * np.cos(zen[idx_up]) * lit_frac
        diffuse = dhi[idx_up]  # flat roof, sky view ~1
        insol = float(((direct + diffuse) * weights[idx_up]).sum() / 1000.0)  # kWh/m2/yr
        direct_open = dni[idx_up] * np.cos(zen[idx_up])
        shaded = 1.0 - float((direct * weights[idx_up]).sum() / max((direct_open * weights[idx_up]).sum(), 1e-9))

        table = np.zeros(12 * 24)
        table[idx_up] = lit_frac
        area = poly.area
        b["area"] = round(area, 1)
        b["insol"] = round(insol, 1)
        b["kwh"] = round(area * usable * insol * eff * pr)
        b["shaded"] = round(shaded, 3)
        b["sun"] = [round(v, 2) for v in table]
        if bi % 50 == 0:
            print(f"  {bi}/{len(buildings)}  {time.time() - t0:.0f}s")
    return buildings


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("geojson")
    ap.add_argument("out")
    ap.add_argument("--lat", type=float, default=40.7450)
    ap.add_argument("--lon", type=float, default=-73.9500)
    ap.add_argument("--half", type=float, default=300, help="half side of square study area (m)")
    ap.add_argument("--pv", action="store_true")
    ap.add_argument("--hero", help="BIN of the building to feature (textured roof, selected on load)")
    ap.add_argument("--ortho", help="aerial photo (jpg/png) to drape on roofs and ground")
    ap.add_argument("--ortho-bbox", nargs=4, type=float, metavar=("W", "S", "E", "N"),
                    help="lon/lat extent of the aerial photo")
    a = ap.parse_args()

    bs = load_buildings(a.geojson, a.lat, a.lon, a.half)
    print(f"{len(bs)} building parts")
    if a.pv:
        compute_pv(bs, a.lat, a.lon)

    out = {"center": [a.lat, a.lon], "half": a.half, "buildings": []}
    if a.hero:
        out["hero"] = a.hero
    if a.ortho:
        import os, shutil
        W, S, E, N = a.ortho_bbox
        x0, y0 = project(W, S, a.lon, a.lat)
        x1, y1 = project(E, N, a.lon, a.lat)
        ext = os.path.splitext(a.ortho)[1].lower()
        dst = os.path.join(os.path.dirname(os.path.abspath(a.out)), "ortho" + ext)
        if os.path.abspath(a.ortho) != dst:
            shutil.copy(a.ortho, dst)
        out["ortho"] = {"file": "ortho" + ext, "x0": round(x0, 2), "y0": round(y0, 2), "x1": round(x1, 2), "y1": round(y1, 2)}
        print("ortho extent (m):", out["ortho"])
    for b in bs:
        p = b["poly"]
        e = {"id": b["id"], "h": b["h"],
             "poly": [[round(x, 2), round(y, 2)] for x, y in list(p.exterior.coords)[:-1]],
             "holes": [[[round(x, 2), round(y, 2)] for x, y in list(r.coords)[:-1]] for r in p.interiors]}
        for k in ("area", "insol", "kwh", "shaded", "sun"):
            if k in b:
                e[k] = b[k]
        out["buildings"].append(e)
    json.dump(out, open(a.out, "w"), separators=(",", ":"))
    print("wrote", a.out)


if __name__ == "__main__":
    main()
