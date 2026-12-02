// SunTable AR — mobile AR tabletop for urban shadows and rooftop solar (three.js + WebXR)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';

const params = new URLSearchParams(location.search);
const SHADOWS = params.get('shadows') !== '0';
const SMAP = parseInt(params.get('smap') || '2048', 10);
const FORCE_3D = params.get('mode') === '3d';
const YEAR = 2026;

const $ = (id) => document.getElementById(id);
const status = (s) => { $('status').textContent = s; };

// ------------------------------------------------------------------ sun position (NOAA)
const rad = Math.PI / 180;
function sunPosition(ms, lat, lon) {
  const jd = ms / 86400000 + 2440587.5;
  const T = (jd - 2451545) / 36525;
  const L0 = ((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360 + 360) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(M * rad) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
            Math.sin(2 * M * rad) * (0.019993 - 0.000101 * T) + Math.sin(3 * M * rad) * 0.000289;
  const omega = 125.04 - 1934.136 * T;
  const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * rad);
  const eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const eps = eps0 + 0.00256 * Math.cos(omega * rad);
  const decl = Math.asin(Math.sin(eps * rad) * Math.sin(lambda * rad));
  const y = Math.tan(eps * rad / 2) ** 2;
  const eqt = 4 / rad * (y * Math.sin(2 * L0 * rad) - 2 * e * Math.sin(M * rad) +
    4 * e * y * Math.sin(M * rad) * Math.cos(2 * L0 * rad) - 0.5 * y * y * Math.sin(4 * L0 * rad) -
    1.25 * e * e * Math.sin(2 * M * rad));
  const d = new Date(ms);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  const tst = utcMin + eqt + 4 * lon;
  const ha = (tst / 4 - 180) * rad;
  const phi = lat * rad;
  const cz = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(ha);
  const zen = Math.acos(Math.min(1, Math.max(-1, cz)));
  const az = (Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) / rad + 180) % 360;
  return { az, el: 90 - zen / rad };
}

// New York wall-clock time -> UTC milliseconds (handles DST)
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
function nyOffsetMin(ms) {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date(ms)).map((x) => [x.type, +x.value || 0]));
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - ms) / 60000);
}
function nyToUTC(dayOfYear, minutes) {
  const wall = Date.UTC(YEAR, 0, dayOfYear, 0, minutes);
  let off = nyOffsetMin(wall + 5 * 3600e3);
  off = nyOffsetMin(wall - off * 60000);
  return { ms: wall - off * 60000, dst: off === -240 };
}

// ------------------------------------------------------------------ renderer / scene
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = SHADOWS;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.xr.enabled = true;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.005, 50);
const hemi = new THREE.HemisphereLight(0xdde8ff, 0x55504a, 1.1);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xfff3dd, 3.0);
sun.castShadow = SHADOWS;
sun.shadow.mapSize.set(SMAP, SMAP);
sun.shadow.bias = -0.0002;
scene.add(sun, sun.target);

const root = new THREE.Group();          // city anchor: position = table hit, rotation.y = yaw, scale = s
root.scale.setScalar(1 / 1500);
scene.add(root);

const reticle = new THREE.Mesh(new THREE.RingGeometry(0.06, 0.075, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff }));
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

// ------------------------------------------------------------------ city
let city, cityMesh, ground, triStart, vBuilding, vRoof, R = 300;
let pvOn = false, selected = -1, pvRange = [0, 1], orthoTex = null, orthoUniform = null, photoOn = true;
const WALL = new THREE.Color(0xb9bbc0), ROOF = new THREE.Color(0xd9dade), SEL = new THREE.Color(0x35d0ff), HERO = new THREE.Color(0xf0b35a);
const STOPS = [[0, 0x2c1e5c], [0.35, 0x8a2e6f], [0.7, 0xe0603a], [1, 0xf9d24a]].map(([t, c]) => [t, new THREE.Color(c)]);
function cmap(t) {
  t = Math.min(1, Math.max(0, t));
  for (let i = 1; i < STOPS.length; i++) if (t <= STOPS[i][0]) {
    const [t0, c0] = STOPS[i - 1], [t1, c1] = STOPS[i];
    return c0.clone().lerp(c1, (t - t0) / (t1 - t0));
  }
  return STOPS.at(-1)[1].clone();
}

function buildCity(data) {
  city = data;
  R = (data.half || 300) * Math.SQRT2;
  root.scale.setScalar(0.4 / (2 * (data.half || 300)));   // model ~40 cm wide on the table
  const pos = [], nor = [];
  triStart = [];
  vBuilding = [];
  data.buildings.forEach((b, bi) => {
    const shape = new THREE.Shape(b.poly.map(([x, y]) => new THREE.Vector2(x, y)));
    for (const h of b.holes || []) shape.holes.push(new THREE.Path(h.map(([x, y]) => new THREE.Vector2(x, y))));
    let g = new THREE.ExtrudeGeometry(shape, { depth: b.h, bevelEnabled: false });
    g.rotateX(-Math.PI / 2);                 // shape XY (east,north) -> three XZ with -Z = north; extrusion -> +Y
    if (g.index) g = g.toNonIndexed();
    triStart.push(pos.length / 9);
    pos.push(...g.attributes.position.array);
    nor.push(...g.attributes.normal.array);
    for (let i = 0; i < g.attributes.position.count; i++) vBuilding.push(bi);
    g.dispose();
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(pos.length), 3));
  vRoof = new Uint8Array(pos.length / 3);
  for (let i = 0; i < vRoof.length; i++) vRoof[i] = nor[i * 3 + 1] > 0.5 ? 1 : 0;
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
  if (data.ortho) {
    const o = data.ortho, uv = new Float32Array(vRoof.length * 2), aR = new Float32Array(vRoof.length);
    for (let i = 0; i < vRoof.length; i++) {
      const u = (pos[i * 3] - o.x0) / (o.x1 - o.x0), v = (-pos[i * 3 + 2] - o.y0) / (o.y1 - o.y0);
      uv[i * 2] = u; uv[i * 2 + 1] = v;
      aR[i] = vRoof[i] && u >= 0 && u <= 1 && v >= 0 && v <= 1 && (!data.hero || data.buildings[vBuilding[i]].id === data.hero) ? 1 : 0;
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('aRoof', new THREE.BufferAttribute(aR, 1));
    orthoTex = new THREE.TextureLoader().load('./' + o.file);
    orthoTex.colorSpace = THREE.SRGBColorSpace;
    orthoTex.anisotropy = 8;
    orthoUniform = { value: 1 };
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.orthoMap = { value: orthoTex };
      sh.uniforms.uOrtho = orthoUniform;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aRoof;\nvarying float vRoofW;\nvarying vec2 vOrthoUv;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoofW = aRoof;\nvOrthoUv = uv;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D orthoMap;\nuniform float uOrtho;\nvarying float vRoofW;\nvarying vec2 vOrthoUv;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = mix(diffuseColor.rgb, texture2D(orthoMap, vOrthoUv).rgb, vRoofW * uOrtho);');
    };
    $('photo').style.display = '';
  }
  cityMesh = new THREE.Mesh(geo, mat);
  cityMesh.castShadow = cityMesh.receiveShadow = SHADOWS;
  root.add(cityMesh);

  const hasPV = data.buildings.length && data.buildings[0].insol !== undefined;
  if (hasPV) {
    const v = data.buildings.map((b) => b.insol).sort((a, b) => a - b);
    pvRange = [v[Math.floor(v.length * 0.02)], v[Math.floor(v.length * 0.98)]];
    $('lmin').textContent = Math.round(pvRange[0]);
    $('lmax').textContent = Math.round(pvRange[1]) + ' kWh/m²·yr';
  } else {
    $('pv').disabled = true; $('pv').textContent = 'PV (no data)';
  }

  // north arrow at the north edge
  const arrow = new THREE.Mesh(new THREE.ConeGeometry(8, 24, 16).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xe5484d }));
  arrow.position.set(0, 2, -(data.half || 300) - 20);
  root.add(arrow);
  recolor();
}

function recolor() {
  const col = cityMesh.geometry.attributes.color;
  const bcol = city.buildings.map((b, i) => (pvOn && b.insol !== undefined)
    ? cmap((b.insol - pvRange[0]) / (pvRange[1] - pvRange[0])) : null);
  for (let i = 0; i < vBuilding.length; i++) {
    const bi = vBuilding[i];
    const hero = city.hero && city.buildings[bi].id === city.hero;
    const c = bi === selected && !hero ? SEL : (vRoof[i] ? (bcol[bi] || ROOF) : (hero ? HERO : WALL));
    col.setXYZ(i, c.r, c.g, c.b);
  }
  col.needsUpdate = true;
  $('legend').style.display = pvOn ? 'flex' : 'none';
  if (orthoUniform) orthoUniform.value = photoOn && !pvOn ? 1 : 0;
}

function makeGround(ar) {
  if (ground) root.remove(ground);
  const o = city?.ortho;
  let geo, mat;
  if (o && photoOn) {
    geo = new THREE.PlaneGeometry(o.x1 - o.x0, o.y1 - o.y0).rotateX(-Math.PI / 2)
      .translate((o.x0 + o.x1) / 2, 0, -(o.y0 + o.y1) / 2);
    mat = new THREE.MeshLambertMaterial({ map: orthoTex });
  } else {
    const size = (city?.half || 300) * 2.6;
    geo = new THREE.PlaneGeometry(size, size).rotateX(-Math.PI / 2);
    mat = ar ? new THREE.ShadowMaterial({ opacity: 0.38 }) : new THREE.MeshLambertMaterial({ color: 0x3a3d44 });
  }
  ground = new THREE.Mesh(geo, mat);
  ground.userData.ar = ar;
  ground.position.y = -0.05;
  ground.receiveShadow = SHADOWS;
  root.add(ground);
}

// ------------------------------------------------------------------ sun update
let lastSun = { az: 0, el: 0 };
function updateSun() {
  const day = +$('day').value, tod = +$('tod').value;
  const { ms, dst } = nyToUTC(day, tod);
  const lat = city?.center?.[0] ?? 40.745, lon = city?.center?.[1] ?? -73.95;
  const s = sunPosition(ms, lat, lon);
  lastSun = s;
  const d = new Date(Date.UTC(YEAR, 0, day));
  $('dayv').textContent = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  $('todv').textContent = `${String(Math.floor(tod / 60)).padStart(2, '0')}:${String(tod % 60).padStart(2, '0')} ${dst ? 'EDT' : 'EST'}`;
  $('sunv').textContent = s.el > 0 ? `Sun azimuth ${s.az.toFixed(0)}°, elevation ${s.el.toFixed(1)}°` : 'Sun below horizon';

  const scale = root.scale.x;
  const dir = new THREE.Vector3(Math.sin(s.az * rad) * Math.cos(s.el * rad), Math.sin(s.el * rad),
    -Math.cos(s.az * rad) * Math.cos(s.el * rad)).applyAxisAngle(new THREE.Vector3(0, 1, 0), root.rotation.y);
  const dist = R * scale * 2;
  sun.position.copy(root.position).addScaledVector(dir, dist);
  sun.target.position.copy(root.position);
  const up = Math.max(0, Math.min(1, s.el / 6));
  sun.intensity = 3.0 * up;
  hemi.intensity = 0.35 + 0.8 * up;
  const sc = sun.shadow.camera, ext = R * scale * 1.05;
  sc.left = sc.bottom = -ext; sc.right = sc.top = ext;
  sc.near = dist * 0.2; sc.far = dist * 2;
  sc.updateProjectionMatrix();
  sun.shadow.normalBias = 0.25 * scale;      // 0.25 m in city units
  if (selected >= 0) showCard(selected);
}

// ------------------------------------------------------------------ picking + info card
const raycaster = new THREE.Raycaster();
function pick(origin, direction) {
  raycaster.set(origin, direction);
  const hit = raycaster.intersectObject(cityMesh, false)[0];
  if (!hit) { selected = -1; $('card').style.display = 'none'; recolor(); return; }
  let lo = 0, hi = triStart.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (triStart[m] <= hit.faceIndex) lo = m; else hi = m - 1; }
  selected = lo;
  recolor();
  showCard(lo);
}

function showCard(bi) {
  const b = city.buildings[bi];
  const rows = [['Height', `${b.h.toFixed(0)} m (${(b.h / 0.3048).toFixed(0)} ft)`]];
  let heat = '';
  if (b.insol !== undefined) {
    const day = +$('day').value, tod = +$('tod').value;
    const month = new Date(Date.UTC(YEAR, 0, day)).getUTCMonth();
    const now = b.sun[month * 24 + Math.floor(tod / 60)];
    rows.push(['Roof area', `${b.area.toLocaleString()} m²`],
      ['Insolation', `${Math.round(b.insol)} kWh/m²·yr`],
      ['Est. PV yield', `${(b.kwh / 1000).toFixed(1)} MWh/yr`],
      ['Direct sun lost', `${Math.round(b.shaded * 100)}%`],
      ['Roof in sun now', lastSun.el > 0 ? `${Math.round(now * 100)}%` : '—']);
    heat = '<div style="margin-top:6px;opacity:.75">Roof sun fraction · month × hour (5–20h)</div><canvas id="heat" width="176" height="72"></canvas>';
  }
  $('card').innerHTML = `<span id="cardx" style="float:right;cursor:pointer;padding:0 4px">✕</span><h3>${b.id === city.hero ? 'Tower 28' : 'Building ' + b.id}</h3><table>${rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('')}</table>${heat}`;
  $('card').style.display = 'block';
  $('cardx').onclick = (e) => { e.stopPropagation(); $('card').style.display = 'none'; selected = -1; recolor(); };
  const cv = $('heat');
  if (cv) {
    const ctx = cv.getContext('2d'), H0 = 5, H1 = 21, cw = cv.width / (H1 - H0), ch = cv.height / 12;
    for (let m = 0; m < 12; m++) for (let h = H0; h < H1; h++) {
      const v = b.sun[m * 24 + h];
      ctx.fillStyle = v > 0 ? `#${cmap(v).getHexString()}` : '#15161a';
      ctx.fillRect((h - H0) * cw, m * ch, cw - 1, ch - 1);
    }
  }
}

// ------------------------------------------------------------------ UI
$('day').oninput = $('tod').oninput = updateSun;
document.querySelectorAll('[data-day]').forEach((b) => (b.onclick = () => { $('day').value = b.dataset.day; updateSun(); }));
let playing = false;
$('play').onclick = () => { playing = !playing; $('play').classList.toggle('on', playing); $('play').textContent = playing ? '❚❚ Pause' : '▶ Day'; };
$('pv').onclick = () => { pvOn = !pvOn; $('pv').classList.toggle('on', pvOn); recolor(); };
$('photo').onclick = () => { photoOn = !photoOn; $('photo').classList.toggle('on', photoOn); recolor(); if (ground) makeGround(ground.userData.ar); };
for (const id of ['ui', 'top', 'card', 'enter']) $(id).addEventListener('beforexrselect', (e) => e.preventDefault());

// ------------------------------------------------------------------ 3D (non-AR) mode — iPhone / desktop fallback
let controls = null;
function start3D(note) {
  $('gesture').style.display = 'none';
  $('enter').style.display = 'none';
  scene.background = new THREE.Color(0x1b1d22);
  makeGround(false);
  root.visible = true;
  camera.position.set(-0.5, 0.42, -0.5);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0.06, 0);
  controls.maxPolarAngle = Math.PI * 0.48;
  controls.update();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => (down = [e.clientX, e.clientY]));
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6) return;
    const ndc = new THREE.Vector2(e.clientX / innerWidth * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    pick(raycaster.ray.origin, raycaster.ray.direction);
  });
  status(note || '3D mode — drag to orbit, tap a roof');
  updateSun();
}

// ------------------------------------------------------------------ AR mode
let hitSource = null, placed = false, lastGesture = 0;
async function startAR() {
  const overlay = $('overlay');
  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test'], optionalFeatures: ['dom-overlay'], domOverlay: { root: overlay } });
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(session);
  $('enter').style.display = 'none';
  scene.background = null;
  makeGround(true);
  root.visible = false;
  const viewer = await session.requestReferenceSpace('viewer');
  hitSource = await session.requestHitTestSource({ space: viewer });
  status('Move the phone slowly over a table… then tap to place');

  session.addEventListener('select', (ev) => {
    if (performance.now() - lastGesture < 350) return;
    if (!placed) {
      if (!reticle.visible) return;
      root.position.setFromMatrixPosition(reticle.matrix);
      root.visible = true; placed = true; reticle.visible = false;
      $('replace').style.display = '';
      status('Pinch = scale · twist = rotate · tap a roof for details');
      updateSun();
      return;
    }
    const pose = ev.frame.getPose(ev.inputSource.targetRaySpace, renderer.xr.getReferenceSpace());
    if (!pose) return;
    const m = new THREE.Matrix4().fromArray(pose.transform.matrix);
    const o = new THREE.Vector3().setFromMatrixPosition(m);
    const d = new THREE.Vector3(0, 0, -1).transformDirection(m);
    pick(o, d);
  });
  session.addEventListener('end', () => location.reload());
  $('replace').onclick = () => { placed = false; root.visible = false; $('replace').style.display = 'none'; status('Tap to place again'); };

  // pinch-scale + twist-rotate on the overlay
  let g0 = null;
  const gest = $('gesture');
  const two = (t) => ({ d: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
    a: Math.atan2(t[1].clientY - t[0].clientY, t[1].clientX - t[0].clientX) });
  gest.addEventListener('touchstart', (e) => { if (e.touches.length === 2) g0 = { ...two(e.touches), s: root.scale.x, r: root.rotation.y }; });
  gest.addEventListener('touchmove', (e) => {
    if (!g0 || e.touches.length !== 2) return;
    const g = two(e.touches);
    root.scale.setScalar(Math.min(1 / 150, Math.max(1 / 15000, g0.s * g.d / g0.d)));
    root.rotation.y = g0.r - (g.a - g0.a);
    lastGesture = performance.now();
    updateSun();
  });
  gest.addEventListener('touchend', () => { if (g0) lastGesture = performance.now(); g0 = null; });
}

// ------------------------------------------------------------------ loop
let frames = 0, tPrev = performance.now(), fpsHist = [];
renderer.setAnimationLoop((t, frame) => {
  if (playing) {
    let v = +$('tod').value + 1;
    if (v > +$('tod').max) v = +$('tod').min;
    $('tod').value = v; updateSun();
  }
  if (frame && hitSource && !placed) {
    const res = frame.getHitTestResults(hitSource);
    if (res.length) {
      const pose = res[0].getPose(renderer.xr.getReferenceSpace());
      reticle.visible = true;
      reticle.matrix.fromArray(pose.transform.matrix);
    } else reticle.visible = false;
  }
  controls?.update();
  renderer.render(scene, camera);
  frames++;
  const now = performance.now();
  if (now - tPrev >= 1000) {
    const fps = frames * 1000 / (now - tPrev);
    fpsHist.push(fps); if (fpsHist.length > 30) fpsHist.shift();
    const avg = fpsHist.reduce((a, b) => a + b, 0) / fpsHist.length;
    $('fps').textContent = `${fps.toFixed(0)} fps · avg ${avg.toFixed(0)}${SHADOWS ? '' : ' (no shadows)'}`;
    frames = 0; tPrev = now;
  }
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

// ------------------------------------------------------------------ boot
(async () => {
  try {
    const data = await (await fetch('./city.json')).json();
    buildCity(data);
  } catch (e) { status('Could not load city.json: ' + e); return; }
  updateSun();
  if (city.hero) { const hi = city.buildings.findIndex((b) => b.id === city.hero); if (hi >= 0) { selected = hi; recolor(); showCard(hi); } }
  const arOK = !FORCE_3D && navigator.xr && await navigator.xr.isSessionSupported('immersive-ar').catch(() => false);
  if (arOK) {
    status(`${city.buildings.length} buildings loaded — tap Start AR`);
    $('enter').style.display = '';
    $('enter').onclick = () => startAR().catch((e) => start3D('AR failed (' + e.message + ') — 3D mode'));
    // show a 3D preview behind the button
    start3D(`${city.buildings.length} buildings loaded — tap Start AR`);
    $('enter').style.display = '';
    $('gesture').style.display = '';
    $('gesture').style.pointerEvents = 'none';
    $('enter').onclick = () => {
      controls.dispose(); controls = null;
      $('gesture').style.pointerEvents = 'auto';
      startAR().catch((e) => { location.search = '?mode=3d'; });
    };
  } else {
    start3D(navigator.xr ? '3D mode (AR not available on this browser)' : '3D mode (this browser has no WebXR — e.g. iPhone Safari)');
  }
})();
