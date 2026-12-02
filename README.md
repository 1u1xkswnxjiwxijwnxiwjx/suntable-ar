# SunTable AR

Mobile AR tabletop for exploring urban shadows and rooftop solar potential around **Tower 28, Long Island City (NYC)**.
NYU Tandon VR/AR final project — Zeqing Shen (zs1599).

- **Android (Chrome):** open the site → *Start AR* → tap a table to place the block → drag the date/time sliders → tap roofs.
- **iPhone / desktop:** runs in 3D mode (no WebXR AR on iOS Safari).
- URL options: `?mode=3d`, `?shadows=0`, `?smap=1024` (for performance tests).

## Data
- Building footprints & roof heights: NYC Open Data, *Building Footprints* (`5zhs-2jue`).
- Aerial imagery: NYS ITS Geospatial Services orthoimagery (Latest), 2048×2048 px over ~240 m.
- Sun position: NOAA solar equations (in browser) / pvlib SPA (offline).

## Pipeline
```
cd pipeline
pip install -r requirements.txt
python build_city.py block.geojson ../city.json --lat 40.749575 --lon -73.939608 --half 150 --pv --hero 4617820 \
  --ortho ../ortho.jpg --ortho-bbox -73.94104151343602 40.74848898990307 -73.93817445037521 40.75066099036803
```
