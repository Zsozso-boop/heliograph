// @ts-check
/**
 * Heliograph – application controller.
 */
import { sunPosition, sunEvents, sunPath, sunEquatorial, compass, THRESHOLDS } from './solar.js';
import { zonedToUtc, dayBounds, partsInZone, offsetMinutes, fmtOffset, tzAbbrev, hhmm, pad2, daysInMonth, weekday, dateKey, isValidZone, utcMs, localSecondsOfDay } from './tz.js';
import { Dem } from './dem.js';
import { PointAnalysis, STATE } from './analysis.js';
import { getWeather, weatherAt, hoursOfDay, skyCondition, directSunLikely, WMO, rainIntensityLabel, resolveTimezone, SOURCES, sourceForDate } from './weather.js';
import { parseCoordinates, photonSearch, nominatimSearch, reverseName } from './search.js';
import { Store, loadSettings, saveSettings, uid, DEFAULT_SETTINGS } from './storage.js';
import { WeatherFX } from './fx.js';
import { horizonChart } from './chart.js';
import { SunDial } from './dial.js';
import { esc, makeFormat, deg, azText, duration, toDMS, coordText } from './format.js';

const CESIUM_VERSION = '1.120.0';
const CESIUM_BASES = [
  `https://cdn.jsdelivr.net/npm/cesium@${CESIUM_VERSION}/Build/Cesium/`,
  `https://cesium.com/downloads/cesiumjs/releases/${CESIUM_VERSION.replace(/\.0$/, '')}/Build/Cesium/`,
  `https://unpkg.com/cesium@${CESIUM_VERSION}/Build/Cesium/`,
];
const SPEEDS = [1, 2, 5, 10, 30, 60];
const MAX_POINTS = 8;
const POINT_COLORS = ['#ffc24a', '#7aa2ff', '#6fdca0', '#ff7a6b', '#c39bff', '#5ad1e6', '#ff9fd0', '#e6e08a'];

const $ = (s, el = document) => /** @type {HTMLElement} */ (el.querySelector(s));
const $$ = (s, el = document) => /** @type {HTMLElement[]} */ ([...el.querySelectorAll(s)]);

// ------------------------------------------------------------------ state
const cfg = /** @type {any} */ (window).HELIOGRAPH_CONFIG || {};
const settings = loadSettings();
if (!settings.ionToken && cfg.ionToken) settings.ionToken = cfg.ionToken;
if (!settings.googleKey && cfg.googleKey) settings.googleKey = cfg.googleKey;
const F = makeFormat(() => settings.units);

const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const now0 = partsInZone(deviceTz, Date.now());
const state = {
  tz: deviceTz,
  tzSource: 'device',
  date: { y: now0.y, m: now0.m, d: now0.d },
  secs: now0.h * 3600 + now0.mi * 60,
  playing: false,
  speed: SPEEDS.includes(settings.playbackSpeed) ? settings.playbackSpeed : 10,
  /** @type {any[]} */ points: [],
  activeId: /** @type {string|null} */ (null),
  /** @type {Map<string, PointAnalysis>} */ analyses: new Map(),
  addMode: false,
  wx: /** @type {any} */ (null), wxError: '', wxLoading: false,
  day: { t0: 0, t1: 0 },
  events: /** @type {any} */ (null),
  path: /** @type {any[]} */ ([]),
  hours: /** @type {any[]} */ ([]),
  daySamples: /** @type {any[]} */ ([]),
  profile: /** @type {any} */ (null),
  utc: Date.now(),
  sun: /** @type {any} */ (null),
  w: /** @type {any} */ (null),
  lightStates: new Map(),
  tab: 'light',
};

const dem = new Dem();
/** @type {any} */ let scene = null;
/** @type {WeatherFX} */ let fx;
/** @type {SunDial|null} */ let dial = null;

// ------------------------------------------------------------------ boot
function bootProgress(pct, msg) {
  $('#bootBar').style.width = `${pct}%`;
  if (msg) $('#bootMsg').textContent = msg;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true; s.crossOrigin = 'anonymous';
    s.onload = () => resolve(undefined); s.onerror = () => { s.remove(); reject(new Error(`Failed to load ${src}`)); };
    document.head.appendChild(s);
  });
}

async function loadCesium() {
  let lastErr;
  for (const base of CESIUM_BASES) {
    try {
      /** @type {any} */ (window).CESIUM_BASE_URL = base;
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = `${base}Widgets/widgets.css`;
      document.head.appendChild(link);
      await loadScript(`${base}Cesium.js`);
      if (/** @type {any} */ (window).Cesium) return base;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Could not load CesiumJS');
}

function webglAvailable() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch { return false; }
}

async function boot() {
  try {
    if (!webglAvailable()) throw new Error('This device or browser does not support WebGL, which is required for the 3D map.');
    bootProgress(20, 'Loading 3D engine (CesiumJS)…');
    await loadCesium();
    bootProgress(55, 'Preparing terrain & lighting…');
    const { Scene3D } = await import('./scene.js');
    scene = new Scene3D($('#cesium'), $('#credits'), settings);
    await scene.init();
    scene.onPick = handlePick;
    scene.onCamera = onCamera;
    scene.onRenderError = (msg) => toast(msg, 5000);
    bootProgress(85, 'Restoring your session…');
    fx = new WeatherFX(/** @type {HTMLCanvasElement} */ ($('#fx')));
    initUI();
    await restoreSession();
    bootProgress(100, 'Ready');
    setTimeout(() => $('#boot').classList.add('done'), 250);
    setTimeout(() => $('#boot').remove(), 1000);
  } catch (e) {
    console.error(e);
    const msg = $('#bootMsg');
    msg.classList.add('error');
    msg.innerHTML = `${esc(e?.message || e)}<br><br><button class="btn" onclick="location.reload()">Retry</button>`;
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW registration failed', e));
  }
}

// ------------------------------------------------------------------ helpers
const activePoint = () => state.points.find((p) => p.id === state.activeId) || null;
const pointColor = (p) => POINT_COLORS[state.points.indexOf(p) % POINT_COLORS.length];

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(/** @type {any} */ (toast).timer);
  /** @type {any} */ (toast).timer = setTimeout(() => t.classList.add('hidden'), ms);
}

/** True if the selected local day is exactly 24 h long (no DST switch). */
const regularDay = () => state.day.t1 - state.day.t0 === 86400000;
/** Seconds since local midnight → UTC instant on the selected day. */
function utcForSecs(s) {
  if (regularDay()) return state.day.t0 + s * 1000;
  const h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60);
  const { y, m, d } = state.date;
  return zonedToUtc(state.tz, y, m, d, h, mi, 0) + (s - h * 3600 - mi * 60) * 1000;
}
/** UTC instant → seconds since local midnight of the selected day. */
function secsOfUtc(t) { return regularDay() ? (t - state.day.t0) / 1000 : localSecondsOfDay(state.tz, t); }

function currentUtc() {
  if (regularDay()) return utcForSecs(state.secs);
  const s = state.secs;
  const h = Math.floor(s / 3600), mi = Math.floor((s % 3600) / 60);
  const { y, m, d } = state.date;
  return zonedToUtc(state.tz, y, m, d, h, mi, 0) + (s - h * 3600 - mi * 60) * 1000;
}

function secsFromUtc(t) {
  if (t == null) return null;
  const p = partsInZone(state.tz, t);
  const dk = dateKey({ y: p.y, m: p.m, d: p.d });
  if (dk !== dateKey(state.date)) return null;
  return p.h * 3600 + p.mi * 60 + p.s;
}

const tfmt = (t) => hhmm(state.tz, t);
const ivText = (iv) => (iv ? `${tfmt(iv[0])}–${tfmt(iv[1])}` : '—');

/** Effective cloud fraction (0..1) that blocks direct sunlight. */
function effectiveCloud(w) {
  if (!w) return null;
  const lo = w.cloud_cover_low, mid = w.cloud_cover_mid, hi = w.cloud_cover_high;
  if (lo != null || mid != null) return Math.min(1, Math.max(lo ?? 0, 0.85 * (mid ?? 0), 0.35 * (hi ?? 0)) / 100);
  return w.cloud_cover != null ? w.cloud_cover / 100 : null;
}

// ------------------------------------------------------------------ points
function makePoint(o) {
  return { id: uid(), lon: o.lon, lat: o.lat, height: o.height ?? null, agl: o.agl ?? 0, eye: o.eye ?? null, name: o.name ?? null, placeName: o.placeName ?? null, onBuilding: !!o.onBuilding };
}

async function handlePick(pick) {
  if (pick.selectPointId) { setActive(pick.selectPointId); return; }
  hideWelcome();
  const ap = activePoint();
  if (state.addMode || !ap) {
    if (state.points.length >= MAX_POINTS) { toast(`Up to ${MAX_POINTS} points can be analysed at once`); return; }
    const p = makePoint({ ...pick, placeName: pick.featureName });
    state.points.push(p);
    setAddMode(false);
    await setActive(p.id);
    runAnalysis(p);
  } else {
    // move the active point
    Object.assign(ap, { lon: pick.lon, lat: pick.lat, height: pick.height ?? null, agl: pick.agl ?? 0, eye: null, onBuilding: !!pick.onBuilding, placeName: pick.featureName || null, name: null, savedId: null });
    await setActive(ap.id, { force: true });
    runAnalysis(ap);
  }
  persistSession();
}

function addPointAt(o, { fly = true, range = 1500, replace = true } = {}) {
  hideWelcome();
  let p;
  const ap = activePoint();
  if (replace && ap && !state.addMode) {
    Object.assign(ap, makePoint(o), { id: ap.id, savedId: null });
    p = ap;
  } else {
    if (state.points.length >= MAX_POINTS) state.points.shift();
    p = makePoint(o);
    state.points.push(p);
  }
  setAddMode(false);
  setActive(p.id, { force: true });
  runAnalysis(p);
  if (fly) scene.flyTo(p.lon, p.lat, range, { height: p.height ?? 0 });
  persistSession();
  return p;
}

function removePoint(id) {
  const a = state.analyses.get(id);
  a?.cancel();
  state.analyses.delete(id);
  scene.removeAnalysisBuildings(id);
  state.points = state.points.filter((p) => p.id !== id);
  if (state.activeId === id) state.activeId = state.points[0]?.id ?? null;
  if (state.activeId) setActive(state.activeId, { force: true });
  else { scene.setObserver(null); scene.drawSunPath([], [], null); recomputeDay(); }
  syncMarkers();
  persistSession();
}

async function setActive(id, { force = false } = {}) {
  const p = state.points.find((x) => x.id === id);
  if (!p) return;
  const changed = state.activeId !== id;
  state.activeId = id;
  if (!changed && !force) { renderAll(); return; }
  if (!Number.isFinite(p.height)) {
    p.height = null;
    scene.groundHeight(p.lon, p.lat).then((h) => {
      if (state.points.includes(p) && !Number.isFinite(p.height)) {
        p.height = h + (p.agl || 0);
        if (state.activeId === p.id) { scene.setObserver({ lon: p.lon, lat: p.lat, height: p.height }); scene.drawSunPath(state.path, state.hours, currentMarker()); }
        syncMarkers();
      }
    });
  }
  scene.setObserver({ lon: p.lon, lat: p.lat, height: p.height ?? 0 });
  if (!p.placeName) reverseName(p.lat, p.lon).then((n) => { if (n) { p.placeName = n; renderAll(); persistSession(); } });
  // time zone of the location (keep the wall-clock date/time)
  resolveTimezone(p.lat, p.lon).then((tz) => {
    if (tz && isValidZone(tz) && tz !== state.tz) { state.tz = tz; state.tzSource = 'location'; recomputeDay(); }
    else if (tz) state.tzSource = 'location';
  }).catch(() => { state.tzSource = state.tzSource === 'location' ? 'location' : 'device'; renderAll(); });
  recomputeDay();
}

function runAnalysis(p) {
  state.analyses.get(p.id)?.cancel();
  scene.removeAnalysisBuildings(p.id);
  const a = new PointAnalysis(p, dem, settings);
  state.analyses.set(p.id, a);
  renderAll();
  a.run((an) => {
    if (state.analyses.get(p.id) !== an) return;
    if (an.model && scene.buildingMode !== 'photorealistic') scene.setAnalysisBuildings(p.id, an.model);
    if (p.id === state.activeId) { computeProfile(); drawTimeline(); updateDialDay(); }
    updateTime();
  });
}

function setAddMode(on) {
  state.addMode = on;
  $('#btnAddPoint').classList.toggle('active', on);
  $('#modeHint').classList.toggle('hidden', !on);
}

function syncMarkers() {
  scene.syncPoints(state.points.map((p) => ({
    id: p.id, lon: p.lon, lat: p.lat, height: p.height, active: p.id === state.activeId,
    name: state.points.length > 1 ? `${state.points.indexOf(p) + 1}` : (p.name || ''),
    lit: state.lightStates.get(p.id)?.state,
  })));
}

// ------------------------------------------------------------------ day / time
function recomputeDay() {
  const { y, m, d } = state.date;
  const [t0, t1] = dayBounds(state.tz, y, m, d);
  state.day = { t0, t1 };
  const p = activePoint();
  if (p) {
    state.events = sunEvents(t0, t1, p.lat, p.lon);
    state.path = sunPath(t0, t1, p.lat, p.lon, 600000);
    state.hours = [];
    for (let h = 0; h < 24; h += 1) {
      const t = zonedToUtc(state.tz, y, m, d, h, 0);
      const s = sunPosition(t, p.lat, p.lon);
      state.hours.push({ label: pad2(h), alt: s.altitude, az: s.azimuth, t });
    }
    state.daySamples = [];
    for (let t = t0; t < t1; t += 120000) {
      const s = sunPosition(t, p.lat, p.lon);
      state.daySamples.push({ t, alt: s.altitude, az: s.azimuth, hour: (t - t0) % 3600000 === 0 });
    }
    computeProfile();
    updateDialDay();
    scene.drawSunPath(state.path, state.hours, null);
    loadWeather();
  } else {
    state.events = null; state.path = []; state.hours = []; state.profile = null; state.wx = null; state.daySamples = [];
    updateDialDay();
  }
  drawTimeline();
  updateTime();
  persistSession();
}

function computeProfile() {
  const a = state.analyses.get(state.activeId || '');
  state.profile = a && (a.horizon || a.model) ? a.dayProfile(state.day.t0, state.day.t1, 120000) : null;
}

let wxSeq = 0;
async function loadWeather() {
  const p = activePoint();
  if (!p) return;
  const seq = ++wxSeq;
  state.wxLoading = true; state.wxError = '';
  try {
    const wx = await getWeather(p.lat, p.lon, state.date);
    if (seq !== wxSeq) return;
    state.wx = wx;
    if (wx.timezone && isValidZone(wx.timezone) && wx.timezone !== state.tz && state.tzSource !== 'location') {
      state.tz = wx.timezone; state.tzSource = 'location'; recomputeDay(); return;
    }
  } catch (e) {
    if (seq !== wxSeq) return;
    state.wx = null; state.wxError = String(e?.message || e);
  }
  state.wxLoading = false;
  drawTimeline();
  updateTime();
}

function currentMarker() {
  if (!state.sun) return null;
  return { alt: state.sun.altitude, az: state.sun.azimuth, state: state.lightStates.get(state.activeId || '')?.state || 'sun' };
}

let lastRender = 0, renderQueued = false;
function updateTime() {
  const utc = currentUtc();
  state.utc = utc;
  const p = activePoint();
  const w = weatherAt(state.wx, utc);
  state.w = w;
  if (p) {
    const a = state.analyses.get(p.id);
    const sun = sunPosition(utc, p.lat, p.lon, { elevation: a?.ground ?? 0, pressure: w?.surface_pressure ?? 1010, temperature: w?.temperature_2m ?? 10 });
    state.sun = sun;
    for (const q of state.points) {
      const qa = state.analyses.get(q.id);
      const s = q === p ? sun : sunPosition(utc, q.lat, q.lon, { elevation: qa?.ground ?? 0 });
      state.lightStates.set(q.id, qa ? qa.stateFor(s) : { state: s.altitude < 0 ? STATE.NIGHT : 'unknown' });
    }
    scene.updateSun(utc, sun, { cloud: effectiveCloud(w) });
    scene.updateSunMarker(currentMarker());
    dial?.setCurrent({ alt: sun.altitude, az: sun.azimuth, state: state.lightStates.get(p.id)?.state || 'sun', label: `${pad2(Math.floor(state.secs / 3600))}:${pad2(Math.floor((state.secs % 3600) / 60))}`, sub: `${deg(sun.altitude)} · ${compass(sun.azimuth)}` });
    scene.setClouds(w, state.secs);
    const camLow = scene.cameraHeight < 25000;
    fx.set({
      rain: settings.showRain && camLow && w ? Math.max(0, (w.rain ?? w.precipitation ?? 0) - (w.snowfall ?? 0) * 0.7) : 0,
      snow: settings.showRain && camLow && w ? (w.snowfall ?? 0) : 0,
      fog: camLow && w && w.visibility != null && w.visibility < 3000 ? Math.min(1, (3000 - w.visibility) / 2600) : (camLow && w && (w.weather_code === 45 || w.weather_code === 48) ? 0.6 : 0),
      windX: w ? Math.sin(((w.wind_direction_10m ?? 0) + 180) * Math.PI / 180) * (w.wind_speed_10m ?? 0) / 10 : 0,
      dark: 0,
    });
    syncMarkers();
  } else {
    state.sun = null;
    scene.updateSun(utc, { altitude: 45, azimuth: 180 }, null);
    fx.set({ rain: 0, snow: 0, fog: 0, windX: 0, dark: 0 });
  }
  // timeline
  const range = /** @type {HTMLInputElement} */ ($('#tlRange'));
  if (document.activeElement !== range || state.playing) range.value = String(Math.floor(state.secs / 60) * 60);
  $('#timeLabel').textContent = `${pad2(Math.floor(state.secs / 3600))}:${pad2(Math.floor((state.secs % 3600) / 60))}`;
  $('#tzLabel').textContent = `${tzAbbrev(state.tz, utc)} · ${fmtOffset(offsetMinutes(state.tz, utc))}${state.tzSource === 'device' && p ? ' · device zone' : ''}`;
  scheduleRender();
  scheduleHash();
}

function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  const wait = state.playing ? Math.max(0, 140 - (performance.now() - lastRender)) : 0;
  setTimeout(() => requestAnimationFrame(() => { renderQueued = false; lastRender = performance.now(); renderAll(); }), wait);
}

// ------------------------------------------------------------------ playback
let lastFrame = 0;
function play(on) {
  state.playing = on;
  $('#playIco').innerHTML = `<use href="#i-${on ? 'pause' : 'play'}"/>`;
  $('#btnPlay').setAttribute('aria-label', on ? 'Pause' : 'Play');
  if (on) { lastFrame = performance.now(); requestAnimationFrame(tick); }
}
function tick(t) {
  if (!state.playing) return;
  const dt = Math.min(0.25, (t - lastFrame) / 1000); lastFrame = t;
  state.secs += state.speed * 60 * dt;
  if (state.secs >= 86400) state.secs -= 86400;
  updateTime();
  requestAnimationFrame(tick);
}
function setSecs(s) { state.secs = Math.max(0, Math.min(86399, s)); updateTime(); }

// ------------------------------------------------------------------ timeline canvas
const SKY_STOPS = [
  [-90, [7, 11, 22]], [-18, [9, 14, 30]], [-12, [16, 26, 58]], [-6, [36, 62, 140]], [-4, [70, 82, 160]],
  [-1, [214, 110, 60]], [3, [240, 160, 70]], [6, [246, 196, 110]], [12, [96, 150, 210]], [35, [110, 170, 230]], [90, [140, 195, 245]],
];
function skyColor(alt) {
  for (let i = 1; i < SKY_STOPS.length; i++) {
    const [a1, c1] = SKY_STOPS[i];
    if (alt <= a1) {
      const [a0, c0] = SKY_STOPS[i - 1];
      const f = (alt - a0) / (a1 - a0);
      return c0.map((v, k) => Math.round(v + (c1[k] - v) * f));
    }
  }
  return SKY_STOPS[SKY_STOPS.length - 1][1];
}

function drawTimeline() {
  const cv = /** @type {HTMLCanvasElement} */ ($('#tlCanvas'));
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const W = Math.max(50, cv.clientWidth), H = cv.clientHeight || 24;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const ctx = /** @type {CanvasRenderingContext2D} */ (cv.getContext('2d'));
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  const p = activePoint();
  const rowSky = [0, 13], rowSun = [15, 19], rowCloud = [21, 24];
  const N = Math.min(480, Math.round(W));
  const lat = p?.lat ?? 0, lon = p?.lon ?? 0;
  for (let i = 0; i < N; i++) {
    const t = utcForSecs((i / N) * 86400);
    const x0 = (i / N) * W, x1 = ((i + 1) / N) * W + 0.6;
    if (p) {
      const s = sunPosition(t, lat, lon);
      const c = skyColor(s.altitudeGeom);
      ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`;
    } else ctx.fillStyle = 'rgba(255,255,255,.08)';
    ctx.fillRect(x0, rowSky[0], x1 - x0, rowSky[1] - rowSky[0]);
  }
  // direct-sun access row
  ctx.fillStyle = 'rgba(255,255,255,.06)';
  ctx.fillRect(0, rowSun[0], W, rowSun[1] - rowSun[0]);
  if (state.profile) {
    const total = state.day.t1 - state.day.t0;
    for (const smp of state.profile.samples) {
      const col = smp.state === STATE.SUN ? '#ffc24a' : smp.state === STATE.TERRAIN ? '#ff7a6b' : smp.state === STATE.BUILDING ? '#ff9f6b' : null;
      if (!col) continue;
      const x = (secsOfUtc(smp.t) / 86400) * W;
      ctx.fillStyle = col;
      ctx.globalAlpha = smp.state === STATE.SUN ? 1 : 0.55;
      ctx.fillRect(x, rowSun[0], Math.max(1, (120000 / total) * W + 0.5), rowSun[1] - rowSun[0]);
    }
    ctx.globalAlpha = 1;
  }
  // cloud row
  if (state.wx?.times) {
    for (const r of hoursOfDay(state.wx, state.day.t0, state.day.t1)) {
      const x = (secsOfUtc(r.time) / 86400) * W;
      const cc = r.cloud_cover;
      if (cc == null) continue;
      ctx.fillStyle = `rgba(225,232,245,${0.08 + 0.75 * cc / 100})`;
      ctx.fillRect(x, rowCloud[0], W / 24 + 0.5, rowCloud[1] - rowCloud[0]);
      if ((r.precipitation ?? 0) > 0.1) { ctx.fillStyle = 'rgba(122,162,255,.95)'; ctx.fillRect(x, rowCloud[1] - 1.5, W / 24 + 0.5, 1.5); }
    }
  }
  // hour grid
  ctx.fillStyle = 'rgba(0,0,0,.25)';
  for (let h = 3; h < 24; h += 3) ctx.fillRect((h / 24) * W, 0, 1, rowSky[1]);
}

// ------------------------------------------------------------------ rendering
function renderAll() {
  renderSummary();
  const tab = state.tab;
  if (tab === 'light') renderLight();
  else if (tab === 'sun') renderSun();
  else if (tab === 'weather') renderWeather();
  else renderPlace();
  $('#dateLabel').textContent = new Date(utcMs(state.date.y, state.date.m, state.date.d)).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function lightPill(ls, sun) {
  if (!ls || !sun) return '';
  const s = ls.state;
  if (s === STATE.SUN) return `<span class="pill sun"><svg class="ico"><use href="#i-sun"/></svg>Direct sun</span>`;
  if (s === STATE.TERRAIN) return `<span class="pill terrain"><svg class="ico"><use href="#i-mountain"/></svg>Terrain shadow</span>`;
  if (s === STATE.BUILDING) return `<span class="pill building"><svg class="ico"><use href="#i-building"/></svg>Building shadow</span>`;
  if (s === STATE.NIGHT) return `<span class="pill night"><svg class="ico"><use href="#i-moon"/></svg>${twilightName(sun.altitudeGeom)}</span>`;
  return `<span class="pill muted">Analysing…</span>`;
}

function twilightName(alt) {
  if (alt >= THRESHOLDS.sunrise) return 'Sun at horizon';
  if (alt >= -6) return 'Civil twilight';
  if (alt >= -12) return 'Nautical twilight';
  if (alt >= -18) return 'Astronomical twilight';
  return 'Night';
}

function renderSummary() {
  const el = $('#summary');
  const p = activePoint();
  if (!p || !state.sun) { el.innerHTML = `<span class="pill muted">Tap the map or search to choose a location</span>`; return; }
  const s = state.sun, w = state.w;
  const ls = state.lightStates.get(p.id);
  const wxPill = w ? `<span class="pill"><svg class="ico"><use href="#i-${(w.precipitation ?? 0) > 0.1 ? 'rain' : 'cloud'}"/></svg>${Math.round(w.cloud_cover ?? 0)}% · ${F.temp(w.temperature_2m)}</span>` : (state.wxLoading ? '<span class="pill muted">Weather…</span>' : '<span class="pill muted">No weather data</span>');
  el.innerHTML = `${lightPill(ls, s)}<span class="pill">${s.altitude >= -0.5 ? '☀︎' : '☾'} ${deg(s.altitude)} · ${azText(s.azimuth)}</span>${wxPill}${state.points.length > 1 ? `<span class="pill muted">${state.points.length} points</span>` : ''}`;
}

function statusCard() {
  const p = activePoint();
  const a = p && state.analyses.get(p.id);
  const s = state.sun, w = state.w;
  if (!p || !s) return '';
  const ls = state.lightStates.get(p.id) || { state: 'unknown' };
  const cloud = effectiveCloud(w);
  const dsl = directSunLikely(w, s.altitude);
  let cls = 'sun', ico = 'sun', title = '', text = '';
  if (ls.state === STATE.SUN) {
    title = 'Direct sunlight';
    text = `The Sun is ${deg(s.altitude)} above the horizon toward ${azText(s.azimuth)} with a clear line of sight over terrain${a?.model ? ' and buildings' : ''}.`;
    if (a?.status.terrain !== 'ok' || (settings.buildingAnalysis && a?.status.buildings !== 'ok')) text += ' <em>(analysis incomplete)</em>';
  } else if (ls.state === STATE.TERRAIN) {
    cls = 'terrain'; ico = 'mountain'; title = 'In terrain shadow';
    text = `The Sun (${deg(s.altitude)}) is below the terrain horizon (${deg(ls.angle)}) toward ${azText(s.azimuth)}; the blocking ridge is about ${F.dist(ls.distance)} away.`;
  } else if (ls.state === STATE.BUILDING) {
    cls = 'building'; ico = 'building'; title = 'Shaded by a building';
    const b = ls.building;
    text = `${esc(b.name || 'A building')} (${F.len(b.height, 0)} tall${b.heightSource === 'estimated' ? ', height estimated' : b.heightSource === 'levels' ? ', from floor count' : ''}) blocks the Sun ${F.dist(ls.distance)} away toward ${compass(s.azimuth)}.`;
  } else if (ls.state === STATE.NIGHT) {
    cls = 'night'; ico = 'moon'; title = twilightName(s.altitudeGeom);
    text = `The Sun is ${deg(Math.abs(s.altitudeGeom))} below the horizon.`;
  } else {
    cls = 'night'; ico = 'target'; title = 'Analysing location…'; text = 'Loading terrain elevation and building footprints.';
  }
  let cloudNote = '';
  if (ls.state === STATE.SUN && w) {
    if (cloud != null && cloud >= 0.75) cloudNote = `<div class="note warn"><b>Geometrically sunlit, but clouds likely block the Sun.</b> Model cloud cover ${Math.round(w.cloud_cover ?? cloud * 100)}% (${skyCondition(w.cloud_cover)})${w.direct_normal_irradiance != null ? `, direct normal irradiance ${Math.round(w.direct_normal_irradiance)} W/m²` : ''}.</div>`;
    else if (dsl === true) cloudNote = `<div class="note">Weather model also indicates direct sunshine this hour (DNI ${Math.round(w.direct_normal_irradiance ?? 0)} W/m² ≥ 120 W/m² WMO threshold).</div>`;
    else if (dsl === false) cloudNote = `<div class="note warn">Geometrically sunlit, but the model's direct irradiance is low (${Math.round(w.direct_normal_irradiance ?? 0)} W/m²) — sun probably dimmed or hidden by cloud/haze.</div>`;
  }
  return `<div class="status-card ${cls}"><div class="s-ico"><svg class="ico"><use href="#i-${ico}"/></svg></div><div><h3>${title}</h3><p>${text}</p></div></div>${cloudNote}`;
}

function renderLight() {
  const el = $('#panel-light');
  const p = activePoint();
  if (!p) { el.innerHTML = `<div class="empty">Select a location to analyse its sunlight.<br>Tap the map, search, or use your GPS location.</div>`; return; }
  const a = state.analyses.get(p.id);
  const ev = state.events;
  const prof = state.profile;
  const s = state.sun;
  let html = statusCard();

  // Day summary
  html += `<div class="section-title"><span>Direct sun on this day</span><span class="badge sim">Simulated</span></div>`;
  if (prof) {
    const terrainShift = ev?.sunrise && prof.first ? Math.round((prof.first - ev.sunrise) / 60000) : null;
    html += `<div class="grid three">
      <div class="stat"><div class="k">Direct sun</div><div class="v">${duration(prof.sunMinutes * 60000)}</div></div>
      <div class="stat"><div class="k">First direct sun</div><div class="v">${prof.first ? tfmt(prof.first) : '—'}</div></div>
      <div class="stat"><div class="k">Last direct sun</div><div class="v">${prof.last ? tfmt(prof.last) : '—'}</div></div></div>`;
    html += `<div class="section-title"><span>Sunlit windows</span><span style="text-transform:none;letter-spacing:0">${ev?.polar === 'night' ? 'polar night' : `astronomical day ${duration(ev?.dayLength)}`}</span></div>`;
    html += prof.intervals.length ? `<div class="windows">${prof.intervals.map((iv) => `<span class="window">${ivText(iv)}</span>`).join('')}</div>` : `<div class="note">No direct sunlight reaches this point on this day.</div>`;
    if (terrainShift != null && terrainShift > 3) html += `<div class="note">Obstacles delay the first direct sun by <b>${terrainShift} min</b> after astronomical sunrise (${tfmt(ev.sunrise)}).</div>`;
  } else html += `<div class="note">${a ? 'Computing horizon and building obstruction…' : 'Waiting for analysis…'}</div>`;

  // Horizon chart
  html += `<div class="section-title"><span>Horizon &amp; sun path</span><span class="badge calc">Calculated</span></div>`;
  html += `<div class="horizon-wrap">${horizonChart({
    terrain: a?.horizon?.angles || null, skyline: a?.skyline || null, path: state.path, hours: state.hours.filter((h) => h.alt > 0),
    current: s ? { alt: s.altitude, az: s.azimuth, state: state.lightStates.get(p.id)?.state || 'sun' } : null,
    events: ev?.sunrise ? [sunPosition(ev.sunrise, p.lat, p.lon), sunPosition(ev.sunset ?? ev.sunrise, p.lat, p.lon)].map((x) => ({ alt: 0, az: x.azimuth, label: '' })) : [],
  })}</div>`;
  html += `<div class="legend"><span><i style="background:#ffc24a"></i>Sun path</span><span><i style="background:rgba(120,96,86,1);border:1px solid #ff8c78"></i>Terrain</span><span><i style="background:rgba(255,159,107,.7)"></i>Buildings</span><span><i style="background:#ff9f43"></i>Rise/set</span></div>`;

  // Points
  if (state.points.length > 1) {
    html += `<div class="section-title"><span>Analysis points</span></div><div class="points-list">`;
    for (const q of state.points) {
      const ls = state.lightStates.get(q.id);
      const lbl = ls?.state === STATE.SUN ? 'Direct sun' : ls?.state === STATE.TERRAIN ? 'Terrain shadow' : ls?.state === STATE.BUILDING ? 'Building shadow' : ls?.state === STATE.NIGHT ? 'Sun down' : '…';
      html += `<div class="point-row ${q.id === state.activeId ? 'active' : ''}"><span class="dot" style="background:${pointColor(q)}"></span><button class="pn" data-act="activate" data-id="${q.id}">${state.points.indexOf(q) + 1}. ${esc(q.name || q.placeName || coordText(q.lat, q.lon))}</button><span class="ps">${lbl}</span><button class="ghost-btn" data-act="remove-point" data-id="${q.id}" aria-label="Remove point"><svg class="ico"><use href="#i-close"/></svg></button></div>`;
    }
    html += `</div>`;
  }

  // Data provenance
  html += `<div class="section-title"><span>How this is computed</span></div><div class="rows">`;
  html += `<div class="row"><span class="k">Sun position</span><span class="v">Meeus/NREL algorithm, ±0.01°</span></div>`;
  const ts = a?.status.terrain;
  html += `<div class="row"><span class="k">Terrain horizon</span><span class="v">${ts === 'ok' ? `${F.dist(a.horizon.maxDistance)} radius, 1° steps` : ts === 'error' ? 'unavailable' : 'loading…'}</span></div>`;
  const bs = a?.status.buildings;
  if (a?.model) {
    const known = a.model.buildings.filter((b) => b.heightSource !== 'estimated').length;
    html += `<div class="row"><span class="k">Buildings (OSM)</span><span class="v">${a.model.buildings.length} within ${F.dist(settings.buildingRadius)} · ${known} with real height</span></div>`;
  } else html += `<div class="row"><span class="k">Buildings (OSM)</span><span class="v">${bs === 'off' ? 'analysis off' : bs === 'error' ? 'unavailable' : 'loading…'}</span></div>`;
  html += `<div class="row"><span class="k">Observer eye height</span><span class="v">${F.len(a?.observerHeight ?? settings.observerHeight)} above ${p.onBuilding ? 'ground (on roof)' : 'ground'}</span></div>`;
  html += `<div class="row"><span class="k">3D shadows</span><span class="v">GPU shadow map, ${esc(scene.status.terrain.split('(')[0])}</span></div></div>`;
  if (a?.errors.buildings) html += `<div class="note warn">Building data could not be loaded (${esc(a.errors.buildings)}). Results consider terrain only.</div>`;
  if (a?.errors.terrain) html += `<div class="note warn">Terrain elevation could not be loaded (${esc(a.errors.terrain)}).</div>`;
  if (a?.model && a.model.buildings.some((b) => b.heightSource === 'estimated')) html += `<div class="note">Buildings without a mapped height use an estimate (3 m sheds/garages, 6 m houses, ${F.len(settings.defaultBuildingHeight, 0)} others). They are tinted blue-grey in the 3D view.</div>`;
  el.innerHTML = html;
}

function renderSun() {
  const el = $('#panel-sun');
  const p = activePoint();
  const s = state.sun, ev = state.events;
  if (!p || !s || !ev) { el.innerHTML = `<div class="empty">Select a location to see the Sun's position.</div>`; return; }
  const shadowRatio = s.altitude > 0.2 ? 1 / Math.tan(s.altitude * Math.PI / 180) : null;
  const shadowDir = (s.azimuth + 180) % 360;
  const eq = sunEquatorial(state.utc);
  const xc = scene.crossCheck(state.utc, p.lon, p.lat);
  let html = `<div class="section-title"><span>Now · ${tfmt(state.utc)}</span><span class="badge calc">Calculated</span></div>`;
  html += `<div class="grid">
    <div class="stat"><div class="k">Altitude (elevation)</div><div class="v">${deg(s.altitude, 2)}</div></div>
    <div class="stat"><div class="k">Azimuth</div><div class="v">${s.azimuth.toFixed(2)}°<small>${compass(s.azimuth)}</small></div></div>
    <div class="stat"><div class="k">Shadow length (per 1 ${F.unitLen()})</div><div class="v">${shadowRatio != null ? (shadowRatio > 99 ? '>99' : shadowRatio.toFixed(2)) : '—'}<small>× height</small></div></div>
    <div class="stat"><div class="k">Shadows point toward</div><div class="v">${s.altitude > 0 ? `${Math.round(shadowDir)}°<small>${compass(shadowDir)}</small>` : '—'}</div></div></div>`;
  if (shadowRatio != null) html += `<div class="note">A ${F.len(F.fromDisplayLen(10), 0)} tall object casts a ${F.len(F.fromDisplayLen(10) * shadowRatio)} shadow on level ground toward ${compass(shadowDir)}. Sunlight arrives from ${azText(s.azimuth)}.</div>`;

  html += `<div class="section-title"><span>Sun times</span><span>${esc(tzAbbrev(state.tz, state.utc))}</span></div><div class="rows">`;
  if (ev.polar === 'day') html += `<div class="row"><span class="k">Midnight sun</span><span class="v gold">Sun stays up all day</span></div>`;
  if (ev.polar === 'night') html += `<div class="row"><span class="k">Polar night</span><span class="v blue">Sun does not rise</span></div>`;
  html += `<div class="row"><span class="k">Sunrise</span><span class="v">${tfmt(ev.sunrise)}</span></div>
    <div class="row"><span class="k">Solar noon</span><span class="v">${tfmt(ev.noon)} · ${deg(ev.noonAlt)}</span></div>
    <div class="row"><span class="k">Sunset</span><span class="v">${tfmt(ev.sunset)}</span></div>
    <div class="row"><span class="k">Day length</span><span class="v">${duration(ev.dayLength)}</span></div>
    <div class="row"><span class="k">Golden hour (morning)</span><span class="v gold">${ivText(ev.goldenMorning)}</span></div>
    <div class="row"><span class="k">Golden hour (evening)</span><span class="v gold">${ivText(ev.goldenEvening)}</span></div>
    <div class="row"><span class="k">Blue hour (morning)</span><span class="v blue">${ivText(ev.blueMorning)}</span></div>
    <div class="row"><span class="k">Blue hour (evening)</span><span class="v blue">${ivText(ev.blueEvening)}</span></div>
    <div class="row"><span class="k">Civil dawn / dusk</span><span class="v">${tfmt(ev.civilDawn)} / ${tfmt(ev.civilDusk)}</span></div>
    <div class="row"><span class="k">Nautical dawn / dusk</span><span class="v">${tfmt(ev.nauticalDawn)} / ${tfmt(ev.nauticalDusk)}</span></div>
    <div class="row"><span class="k">Astronomical dawn / dusk</span><span class="v">${tfmt(ev.astroDawn)} / ${tfmt(ev.astroDusk)}</span></div></div>`;
  html += `<div class="note">Sunrise/sunset: upper limb on a flat sea-level horizon (centre at −0.833°). Golden hour: Sun between +6° and −4°; blue hour: −4° to −6°. The <b>Light</b> tab gives obstacle-aware first/last direct sun.</div>`;

  html += `<div class="section-title"><span>Astronomy</span></div><div class="rows">
    <div class="row"><span class="k">Declination</span><span class="v">${deg(s.declination, 3)}</span></div>
    <div class="row"><span class="k">Hour angle</span><span class="v">${deg(s.hourAngle, 2)}</span></div>
    <div class="row"><span class="k">Equation of time</span><span class="v">${eq.eot >= 0 ? '+' : ''}${eq.eot.toFixed(2)} min</span></div>
    <div class="row"><span class="k">Earth–Sun distance</span><span class="v">${s.distanceAU.toFixed(5)} AU</span></div>
    <div class="row"><span class="k">Refraction applied</span><span class="v">${(s.refraction * 60).toFixed(1)}′${state.w?.surface_pressure ? ` (${Math.round(state.w.surface_pressure)} hPa, ${F.temp(state.w.temperature_2m)})` : ''}</span></div>
    <div class="row"><span class="k">UTC instant</span><span class="v">${new Date(state.utc).toISOString().slice(0, 16).replace('T', ' ')}Z</span></div>`;
  if (xc) html += `<div class="row"><span class="k">Independent check (Cesium ephemeris)</span><span class="v">Δalt ${Math.abs(xc.alt - s.altitudeGeom).toFixed(3)}° · Δaz ${Math.abs(((xc.az - s.azimuth + 540) % 360) - 180).toFixed(3)}°</span></div>`;
  html += `</div>`;
  el.innerHTML = html;
}

function renderWeather() {
  const el = $('#panel-weather');
  const p = activePoint();
  if (!p) { el.innerHTML = `<div class="empty">Select a location to load weather.</div>`; return; }
  const sel = sourceForDate(state.date);
  if (!sel.source) { el.innerHTML = `<div class="status-card night"><div class="s-ico"><svg class="ico"><use href="#i-cloud"/></svg></div><div><h3>No weather data for this date</h3><p>${esc(sel.reason)} The sun and shadow simulation is still exact; weather is not invented.</p></div></div>`; return; }
  if (state.wxError && !state.wx) { el.innerHTML = `<div class="note warn">Weather could not be loaded: ${esc(state.wxError)}</div>`; return; }
  if (!state.wx) { el.innerHTML = `<div class="empty">Loading weather…</div>`; return; }
  const w = state.w;
  const src = SOURCES[state.wx.source];
  let html = `<div class="section-title"><span>${esc(src.label)} · ${tfmt(state.utc)}</span><span class="badge model">${src.badge}</span></div>`;
  if (!w) html += `<div class="note">No hourly value covers this time.</div>`;
  else {
    const code = WMO[Math.round(w.weather_code)] || '—';
    html += `<div class="status-card ${(w.precipitation ?? 0) > 0.1 ? 'night' : 'sun'}"><div class="s-ico"><svg class="ico"><use href="#i-${(w.precipitation ?? 0) > 0.1 ? 'rain' : (w.cloud_cover ?? 0) > 60 ? 'cloud' : 'sun'}"/></svg></div><div><h3>${esc(code)}</h3><p>${skyCondition(w.cloud_cover)} · ${F.temp(w.temperature_2m)}${w.apparent_temperature != null ? ` (feels ${F.temp(w.apparent_temperature)})` : ''}</p></div></div>`;
    html += `<div class="grid">
      <div class="stat"><div class="k">Cloud cover</div><div class="v">${Math.round(w.cloud_cover ?? 0)}%</div></div>
      <div class="stat"><div class="k">Low · Mid · High</div><div class="v">${[w.cloud_cover_low, w.cloud_cover_mid, w.cloud_cover_high].map((v) => (v == null ? '—' : Math.round(v))).join(' · ')}<small>%</small></div></div>
      <div class="stat"><div class="k">Rain probability</div><div class="v">${w.precipitation_probability != null ? `${Math.round(w.precipitation_probability)}%` : 'n/a'}</div></div>
      <div class="stat"><div class="k">Precipitation (hour)</div><div class="v">${F.precip(w.precipitation)}<small>${rainIntensityLabel(w.precipitation)}</small></div></div>
      <div class="stat"><div class="k">Wind</div><div class="v">${F.speed(w.wind_speed_10m)}<small>from ${w.wind_direction_10m != null ? compass(w.wind_direction_10m) : '—'}</small></div></div>
      <div class="stat"><div class="k">Gusts</div><div class="v">${F.speed(w.wind_gusts_10m)}</div></div>
      <div class="stat"><div class="k">Visibility</div><div class="v">${w.visibility != null ? F.vis(w.visibility) : 'n/a'}</div></div>
      <div class="stat"><div class="k">Humidity</div><div class="v">${w.relative_humidity_2m != null ? `${Math.round(w.relative_humidity_2m)}%` : '—'}</div></div>
      <div class="stat"><div class="k">Direct normal irradiance</div><div class="v">${w.direct_normal_irradiance != null ? Math.round(w.direct_normal_irradiance) : '—'}<small>W/m²</small></div></div>
      <div class="stat"><div class="k">Sunshine in hour</div><div class="v">${w.sunshine_duration != null ? Math.round(w.sunshine_duration / 60) : '—'}<small>min</small></div></div></div>`;
    if ((w.snowfall ?? 0) > 0) html += `<div class="note">Snowfall ${(w.snowfall).toFixed(1)} cm in this hour.</div>`;
  }
  // hourly strip
  const rows = hoursOfDay(state.wx, state.day.t0, state.day.t1);
  html += `<div class="section-title"><span>Hourly</span><span>tap to jump</span></div><div class="hourly">`;
  const curHour = Math.floor(state.secs / 3600);
  for (const r of rows) {
    const lp = partsInZone(state.tz, r.time);
    const cc = r.cloud_cover ?? 0;
    html += `<button class="hour ${lp.h === curHour ? 'current' : ''}" data-act="jump-hour" data-h="${lp.h}"><div class="h">${pad2(lp.h)}</div><div class="t">${F.temp(r.temperature_2m)}</div><div class="cbar"><span style="height:${cc}%"></span></div><div class="h">${Math.round(cc)}%</div><div class="p">${(r.precipitation ?? 0) > 0 ? F.precip(r.precipitation) : (r.precipitation_probability ? `${r.precipitation_probability}%` : '')}</div></button>`;
  }
  html += `</div>`;
  html += `<div class="note">${esc(src.note)} Grid cell ${state.wx.grid ? `${state.wx.grid.lat.toFixed(2)}, ${state.wx.grid.lon.toFixed(2)}` : ''}${state.wx.elevation != null ? ` · model elevation ${F.elev(state.wx.elevation)}` : ''}. Precipitation, radiation and sunshine are totals/means for the hour ending at the next full hour. Clouds in the 3D view are illustrative: their <b>amount and height layer</b> follow the model, their exact positions do not.${state.wx.stale ? ' <b>Showing cached data (offline).</b>' : ''}</div>`;
  el.innerHTML = html;
}

function renderPlace() {
  const el = $('#panel-place');
  const p = activePoint();
  if (!p) { el.innerHTML = `<div class="empty">No location selected.</div>`; return; }
  const a = state.analyses.get(p.id);
  const off = offsetMinutes(state.tz, state.utc);
  const janOff = offsetMinutes(state.tz, utcMs(state.date.y, 1, 15)), julOff = offsetMinutes(state.tz, utcMs(state.date.y, 7, 15));
  const dst = janOff !== julOff ? (off === Math.max(janOff, julOff) ? 'Daylight saving time in effect' : 'Standard time (DST used part of the year)') : 'No daylight saving time';
  let html = `<div class="section-title"><span>Location</span>${p.savedId ? '<span class="badge calc">Saved</span>' : ''}</div>`;
  html += `<div class="rows">
    <div class="row"><span class="k">Name</span><span class="v">${esc(p.name || p.placeName || 'Unnamed point')}</span></div>
    <div class="row"><span class="k">Coordinates</span><span class="v">${coordText(p.lat, p.lon)}</span></div>
    <div class="row"><span class="k">DMS</span><span class="v">${toDMS(p.lat, p.lon)}</span></div>
    <div class="row"><span class="k">Ground elevation</span><span class="v">${Number.isFinite(a?.ground) ? `${F.elev(a.ground)} <small style="color:var(--faint)">MSL · DEM</small>` : 'loading…'}</span></div>
    ${p.onBuilding ? `<div class="row"><span class="k">Picked on building roof</span><span class="v">${F.len(p.agl, 1)} above ground</span></div>` : ''}
    <div class="row"><span class="k">Time zone</span><span class="v">${esc(state.tz)} (${fmtOffset(off)})</span></div>
    <div class="row"><span class="k">Daylight saving</span><span class="v">${dst}</span></div></div>`;
  html += `<div class="field" style="margin-top:12px"><label for="eyeInput">Observer height above ground (${F.unitLen()})</label><div class="inline"><input id="eyeInput" type="number" step="0.1" min="0" value="${F.toDisplayLen(a?.observerHeight ?? settings.observerHeight).toFixed(1)}"><button class="btn" data-act="apply-eye">Apply</button></div><div class="hint">Use ~0.1 for ground-level light (plants, street), 1.6 for eye level, or a floor height for a window/balcony.</div></div>`;
  html += `<div class="actions">
    <button class="btn primary" data-act="save-point"><svg class="ico"><use href="#i-bookmark"/></svg>${p.savedId ? 'Edit saved' : 'Save location'}</button>
    <button class="btn" data-act="share"><svg class="ico"><use href="#i-share"/></svg>Share</button>
    <button class="btn" data-act="copy"><svg class="ico"><use href="#i-copy"/></svg>Copy coords</button>
    <button class="btn" data-act="fly"><svg class="ico"><use href="#i-target"/></svg>Fly to</button>
    <a class="btn" target="_blank" rel="noopener" href="https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=17/${p.lat}/${p.lon}">OSM ↗</a>
    <button class="btn danger" data-act="remove-point" data-id="${p.id}"><svg class="ico"><use href="#i-trash"/></svg>Remove</button></div>`;
  html += `<div class="section-title"><span>Data sources</span></div><div class="rows">
    <div class="row"><span class="k">3D terrain</span><span class="v">${esc(scene.status.terrain)}</span></div>
    <div class="row"><span class="k">3D buildings</span><span class="v">${esc(scene.status.buildings)}</span></div>
    <div class="row"><span class="k">Analysis DEM</span><span class="v">AWS Terrain Tiles z11–15</span></div>
    <div class="row"><span class="k">Building analysis</span><span class="v">OpenStreetMap via Overpass</span></div>
    <div class="row"><span class="k">Weather</span><span class="v">Open-Meteo (forecast / ERA5)</span></div></div>`;
  if (!settings.ionToken) html += `<div class="note">Running on open data. Add a free Cesium ion token in Settings for Cesium World Terrain and worldwide 3D OSM buildings.</div>`;
  el.innerHTML = html;
}

// ------------------------------------------------------------------ modals
function openModal(html, onMount) {
  const root = $('#modalRoot'), m = $('#modal');
  m.onclick = null; m.onchange = null; m.oninput = null;
  m.innerHTML = html;
  root.classList.remove('hidden');
  onMount?.(m);
}
function closeModal() { $('#modalRoot').classList.add('hidden'); $('#modal').innerHTML = ''; }

// Calendar ---------------------------------------------------------
function exactSeasonDate(y, month, kind) {
  // kind: 'max'|'min' declination (solstice) or 'zero' crossing (equinox) – search days 17..25
  let best = null, bestV = kind === 'max' ? -99 : 99;
  for (let d = 17; d <= 25; d++) {
    const dec = sunEquatorial(utcMs(y, month, d, 12)).dec;
    if (kind === 'max' && dec > bestV) { bestV = dec; best = d; }
    if (kind === 'min' && dec < bestV) { bestV = dec; best = d; }
    if (kind === 'zero' && Math.abs(dec) < Math.abs(bestV)) { bestV = dec; best = d; }
  }
  return { y, m: month, d: best };
}

function openCalendar() {
  const sel = { ...state.date };
  let view = { y: sel.y, m: sel.m };
  const todayP = partsInZone(state.tz, Date.now());
  const render = (m) => {
    const months = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2000, i, 1)).toLocaleString(undefined, { month: 'long', timeZone: 'UTC' }));
    const first = weekday(view.y, view.m, 1), n = daysInMonth(view.y, view.m);
    let grid = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => `<div class="dow">${d}</div>`).join('');
    for (let i = 0; i < first; i++) grid += '<div></div>';
    for (let d = 1; d <= n; d++) {
      const isSel = sel.y === view.y && sel.m === view.m && sel.d === d;
      const isToday = todayP.y === view.y && todayP.m === view.m && todayP.d === d;
      const wd = (first + d - 1) % 7;
      grid += `<button data-day="${d}" class="${isSel ? 'sel' : ''} ${isToday ? 'today' : ''} ${wd >= 5 ? 'weekend' : ''}">${d}</button>`;
    }
    $('.cal-grid', m).innerHTML = grid;
    /** @type {HTMLSelectElement} */ ($('#calMonth', m)).innerHTML = months.map((mn, i) => `<option value="${i + 1}" ${i + 1 === view.m ? 'selected' : ''}>${mn}</option>`).join('');
    /** @type {HTMLInputElement} */ ($('#calYear', m)).value = String(view.y);
    const sk = sourceForDate(sel);
    $('#calWx', m).textContent = sk.source ? (sk.source === 'archive' ? 'Weather: ERA5 historical reanalysis available' : 'Weather: forecast model data available') : `Weather: ${sk.reason}`;
  };
  openModal(`
    <div class="modal-head"><h2>Date &amp; time</h2><button class="ghost-btn" data-close aria-label="Close"><svg class="ico"><use href="#i-close"/></svg></button></div>
    <div class="modal-body">
      <div class="cal-head">
        <button class="icon-btn small glass" id="calPrev" aria-label="Previous month"><svg class="ico"><use href="#i-prev"/></svg></button>
        <div class="title"><select id="calMonth" aria-label="Month"></select><input id="calYear" type="number" min="1600" max="2400" aria-label="Year"></div>
        <button class="icon-btn small glass" id="calNext" aria-label="Next month"><svg class="ico"><use href="#i-next"/></svg></button>
      </div>
      <div class="cal-grid"></div>
      <div class="cal-presets">
        <button class="chip" data-preset="today">Today</button>
        <button class="chip" data-preset="mar">March equinox</button>
        <button class="chip gold" data-preset="jun">June solstice</button>
        <button class="chip" data-preset="sep">September equinox</button>
        <button class="chip" data-preset="dec">December solstice</button>
      </div>
      <div class="field"><label for="calTime">Local time at the location (${esc(state.tz)})</label>
        <div class="time-inputs"><input id="calTime" type="time" step="60" value="${pad2(Math.floor(state.secs / 3600))}:${pad2(Math.floor(state.secs % 3600 / 60))}"></div></div>
      <div class="hint" id="calWx" style="font-size:12px;color:var(--muted)"></div>
    </div>
    <div class="modal-foot"><button class="btn" data-close>Cancel</button><button class="btn primary" id="calApply">Apply</button></div>`, (m) => {
    render(m);
    $('#calPrev', m).onclick = () => { view = view.m === 1 ? { y: view.y - 1, m: 12 } : { y: view.y, m: view.m - 1 }; render(m); };
    $('#calNext', m).onclick = () => { view = view.m === 12 ? { y: view.y + 1, m: 1 } : { y: view.y, m: view.m + 1 }; render(m); };
    $('#calMonth', m).onchange = (e) => { view.m = +(/** @type {HTMLSelectElement} */ (e.target)).value; render(m); };
    $('#calYear', m).onchange = (e) => { const y = Math.round(+(/** @type {HTMLInputElement} */ (e.target)).value); if (y >= 1600 && y <= 2400) { view.y = y; sel.y = y; sel.d = Math.min(sel.d, daysInMonth(y, sel.m)); render(m); } };
    $('.cal-grid', m).onclick = (e) => { const b = /** @type {HTMLElement} */ (e.target).closest('[data-day]'); if (!b) return; Object.assign(sel, { y: view.y, m: view.m, d: +(/** @type {HTMLElement} */ (b)).dataset.day }); render(m); };
    $('.cal-presets', m).onclick = (e) => {
      const b = /** @type {HTMLElement} */ (e.target).closest('[data-preset]'); if (!b) return;
      const k = /** @type {HTMLElement} */ (b).dataset.preset, y = view.y;
      let d;
      if (k === 'today') { d = { y: todayP.y, m: todayP.m, d: todayP.d }; /** @type {HTMLInputElement} */ ($('#calTime', m)).value = `${pad2(todayP.h)}:${pad2(todayP.mi)}`; }
      else if (k === 'mar') d = exactSeasonDate(y, 3, 'zero');
      else if (k === 'jun') d = exactSeasonDate(y, 6, 'max');
      else if (k === 'sep') d = exactSeasonDate(y, 9, 'zero');
      else d = exactSeasonDate(y, 12, 'min');
      Object.assign(sel, d); view = { y: d.y, m: d.m }; render(m);
    };
    $('#calApply', m).onclick = () => {
      const tv = /** @type {HTMLInputElement} */ ($('#calTime', m)).value || '12:00';
      const [hh, mm] = tv.split(':').map(Number);
      state.date = { ...sel };
      state.secs = (hh || 0) * 3600 + (mm || 0) * 60;
      closeModal();
      recomputeDay();
    };
  });
}

// Saved locations ---------------------------------------------------
let savedFilter = { q: '', folder: 'all' };
async function openSaved() {
  const folders = await Store.folders();
  const locs = await Store.locations();
  const fmap = new Map(folders.map((f) => [f.id, f]));
  const render = (m) => {
    const q = savedFilter.q.toLowerCase();
    const list = locs.filter((l) => (savedFilter.folder === 'all' || (savedFilter.folder === 'none' ? !l.folderId : l.folderId === savedFilter.folder))
      && (!q || `${l.name} ${l.notes || ''} ${l.placeName || ''}`.toLowerCase().includes(q)));
    $('.folder-chips', m).innerHTML = [`<button class="chip ${savedFilter.folder === 'all' ? 'active' : ''}" data-folder="all">All (${locs.length})</button>`,
      ...folders.map((f) => `<button class="chip ${savedFilter.folder === f.id ? 'active' : ''}" data-folder="${f.id}"><i style="background:${f.color || '#8ab4ff'}"></i>${esc(f.name)} (${locs.filter((l) => l.folderId === f.id).length})</button>`),
      `<button class="chip ${savedFilter.folder === 'none' ? 'active' : ''}" data-folder="none">Unfiled</button>`,
      `<button class="chip" data-folder="__new">+ Collection</button>`].join('');
    $('.saved-list', m).innerHTML = list.length ? list.map((l) => `
      <div class="saved-item"><span class="si-color" style="background:${fmap.get(l.folderId)?.color || 'rgba(255,255,255,.15)'}"></span>
        <button class="si-main" data-open="${l.id}"><div class="si-name">${esc(l.name)}</div><div class="si-sub">${esc([fmap.get(l.folderId)?.name, l.notes || l.placeName || coordText(l.lat, l.lon)].filter(Boolean).join(' · '))}</div></button>
        <button class="ghost-btn" data-edit="${l.id}" aria-label="Edit"><svg class="ico"><use href="#i-edit"/></svg></button>
        <button class="ghost-btn" data-del="${l.id}" aria-label="Delete"><svg class="ico"><use href="#i-trash"/></svg></button></div>`).join('')
      : `<div class="empty">${locs.length ? 'No saved locations match.' : 'No saved locations yet.<br>Select a point and tap <b>Save location</b> in the Place tab.'}</div>`;
  };
  openModal(`
    <div class="modal-head"><h2>Saved locations</h2><button class="ghost-btn" data-close aria-label="Close"><svg class="ico"><use href="#i-close"/></svg></button></div>
    <div class="modal-body">
      <div class="field"><input id="savedSearch" type="search" placeholder="Search saved locations and notes" value="${esc(savedFilter.q)}"></div>
      <div class="folder-chips"></div>
      <div class="saved-list"></div>
      <div class="actions" style="margin-top:16px">
        ${activePoint() ? '<button class="btn primary" data-act-saved="save-current"><svg class="ico"><use href="#i-bookmark"/></svg>Save current point</button>' : ''}
        <button class="btn" data-act-saved="export">Export</button>
        <label class="btn" style="cursor:pointer">Import<input type="file" accept="application/json,.json" id="importFile" hidden></label>
        ${savedFilter.folder !== 'all' && savedFilter.folder !== 'none' ? '<button class="btn danger" data-act-saved="del-folder">Delete collection</button>' : ''}
      </div>
    </div>`, (m) => {
    render(m);
    $('#savedSearch', m).oninput = (e) => { savedFilter.q = /** @type {HTMLInputElement} */ (e.target).value; render(m); };
    m.onclick = async (e) => {
      const t = /** @type {HTMLElement} */ (e.target);
      const fb = /** @type {HTMLElement|null} */ (t.closest('[data-folder]'));
      if (fb) {
        if (fb.dataset.folder === '__new') { const name = prompt('Name of the new collection'); if (name?.trim()) { await Store.saveFolder({ name: name.trim(), color: POINT_COLORS[Math.floor(Math.random() * POINT_COLORS.length)] }); openSaved(); } return; }
        savedFilter.folder = /** @type {string} */ (fb.dataset.folder); openSaved(); return;
      }
      const open = /** @type {HTMLElement|null} */ (t.closest('[data-open]'));
      if (open) { const l = locs.find((x) => x.id === open.dataset.open); if (l) { closeModal(); openSavedLocation(l); } return; }
      const ed = /** @type {HTMLElement|null} */ (t.closest('[data-edit]'));
      if (ed) { const l = locs.find((x) => x.id === ed.dataset.edit); if (l) openSaveForm(l); return; }
      const del = /** @type {HTMLElement|null} */ (t.closest('[data-del]'));
      if (del) { const l = locs.find((x) => x.id === del.dataset.del); if (l && confirm(`Delete “${l.name}”? This cannot be undone.`)) { await Store.deleteLocation(l.id); state.points.forEach((p) => { if (p.savedId === l.id) p.savedId = null; }); openSaved(); } return; }
      const act = /** @type {HTMLElement|null} */ (t.closest('[data-act-saved]'));
      if (act?.dataset.actSaved === 'save-current') { const p = activePoint(); if (p) openSaveForm(null, p); }
      if (act?.dataset.actSaved === 'export') {
        const blob = new Blob([await Store.exportJSON()], { type: 'application/json' });
        const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `heliograph-locations-${dateKey(state.date)}.json` });
        a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      }
      if (act?.dataset.actSaved === 'del-folder') {
        const f = fmap.get(savedFilter.folder);
        if (f && confirm(`Delete collection “${f.name}”? Its locations are kept as unfiled.`)) { await Store.deleteFolder(f.id); savedFilter.folder = 'all'; openSaved(); }
      }
    };
    $('#importFile', m).onchange = async (e) => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0]; if (!file) return;
      try { const n = await Store.importJSON(await file.text()); toast(`Imported ${n} locations`); openSaved(); } catch (err) { toast(`Import failed: ${err.message}`); }
    };
  });
}

function openSavedLocation(l) {
  const p = addPointAt({ lon: l.lon, lat: l.lat, height: null, agl: l.agl || 0, eye: l.eye ?? null, name: l.name, placeName: l.placeName, onBuilding: !!l.onBuilding }, { range: l.range || 1500 });
  p.savedId = l.id;
  renderAll();
}

async function openSaveForm(loc, point = null) {
  const folders = await Store.folders();
  const p = point || null;
  const v = loc || { name: p?.name || p?.placeName?.split(',')[0] || '', notes: '', folderId: savedFilter.folder !== 'all' && savedFilter.folder !== 'none' ? savedFilter.folder : (folders[0]?.id ?? null) };
  openModal(`
    <div class="modal-head"><h2>${loc ? 'Edit location' : 'Save location'}</h2><button class="ghost-btn" data-close aria-label="Close"><svg class="ico"><use href="#i-close"/></svg></button></div>
    <div class="modal-body">
      <div class="field"><label for="slName">Name</label><input id="slName" maxlength="120" value="${esc(v.name)}" placeholder="e.g. Sunset spot above the lake"></div>
      <div class="field"><label for="slFolder">Collection</label><select id="slFolder"><option value="">Unfiled</option>${folders.map((f) => `<option value="${f.id}" ${f.id === v.folderId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}<option value="__new">+ New collection…</option></select></div>
      <div class="field"><label for="slNotes">Description &amp; notes</label><textarea id="slNotes" maxlength="4000" placeholder="Best light, access, tripod spot, what to shoot…">${esc(v.notes || '')}</textarea></div>
      <div class="hint" style="font-size:12px;color:var(--muted)">${coordText((loc || p).lat, (loc || p).lon)}${(loc || p).placeName ? ` · ${esc((loc || p).placeName)}` : ''}</div>
    </div>
    <div class="modal-foot">${loc ? '<button class="btn danger" id="slDelete">Delete</button>' : '<button class="btn" data-close>Cancel</button>'}<button class="btn primary" id="slSave">Save</button></div>`, (m) => {
    $('#slFolder', m).onchange = async (e) => {
      const sel = /** @type {HTMLSelectElement} */ (e.target);
      if (sel.value !== '__new') return;
      const name = prompt('Name of the new collection');
      if (name?.trim()) {
        const f = await Store.saveFolder({ name: name.trim(), color: POINT_COLORS[folders.length % POINT_COLORS.length] });
        sel.insertBefore(new Option(f.name, f.id, true, true), sel.lastElementChild);
      } else sel.value = '';
    };
    $('#slSave', m).onclick = async () => {
      const name = /** @type {HTMLInputElement} */ ($('#slName', m)).value.trim();
      if (!name) { toast('Please enter a name'); return; }
      const folderId = /** @type {HTMLSelectElement} */ ($('#slFolder', m)).value || null;
      const notes = /** @type {HTMLTextAreaElement} */ ($('#slNotes', m)).value;
      const base = loc || { lat: p.lat, lon: p.lon, agl: p.agl, eye: p.eye, onBuilding: p.onBuilding, placeName: p.placeName, elevation: state.analyses.get(p.id)?.ground ?? null };
      const saved = await Store.saveLocation({ ...base, name, notes, folderId: folderId === '__new' ? null : folderId });
      if (p) { p.savedId = saved.id; p.name = name; }
      state.points.forEach((q) => { if (q.savedId === saved.id) q.name = name; });
      toast(`Saved “${name}”`);
      closeModal(); renderAll(); syncMarkers(); persistSession();
    };
    const d = $('#slDelete', m);
    if (d) d.onclick = async () => { if (confirm(`Delete “${loc.name}”? This cannot be undone.`)) { await Store.deleteLocation(loc.id); closeModal(); openSaved(); } };
  });
}

// Settings & layers ---------------------------------------------------
function seg(name, options, value) {
  return `<div class="seg" data-seg="${name}">${options.map(([v, l]) => `<button type="button" data-v="${v}" class="${String(v) === String(value) ? 'on' : ''}">${l}</button>`).join('')}</div>`;
}
function bindSegs(m, onChange) {
  $$('[data-seg]', m).forEach((s) => s.addEventListener('click', (e) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('button')); if (!b) return;
    $$('button', s).forEach((x) => x.classList.toggle('on', x === b));
    onChange(/** @type {string} */ (s.dataset.seg), /** @type {string} */ (b.dataset.v));
  }));
}
function sw(id, label, checked, sub = '') { return `<label class="switch"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" id="${id}" ${checked ? 'checked' : ''}></label>`; }

function openLayers() {
  openModal(`
    <div class="modal-head"><h2>Map &amp; 3D layers</h2><button class="ghost-btn" data-close aria-label="Close"><svg class="ico"><use href="#i-close"/></svg></button></div>
    <div class="modal-body">
      <div class="field"><label>Base map</label>${seg('basemap', [['satellite', 'Satellite'], ['dark', 'Dark'], ['light', 'Light'], ['osm', 'OSM']], settings.basemap)}</div>
      <div class="field"><label>Terrain</label>${seg('terrain', [['auto', 'Auto'], ['ion', 'Cesium'], ['open', 'Open (AWS)'], ['none', 'Off']], settings.terrain)}<div class="hint">Auto uses Cesium World Terrain when an ion token is set, otherwise the open AWS terrain tiles.</div></div>
      <div class="field"><label>Buildings</label>${seg('buildings', [['auto', 'Auto'], ['osm3d', 'OSM 3D tiles'], ['analysis', 'Footprints'], ['none', 'Off']], settings.buildings)}<div class="hint">OSM 3D tiles (global) need a Cesium ion token. Footprints are loaded from OpenStreetMap around each analysed point.</div></div>
      ${sw('lyPhoto', 'Photorealistic 3D (Google)', settings.photorealistic, settings.googleKey || settings.ionToken ? 'Real building, tree and terrain meshes' : 'Needs a Google Map Tiles key or Cesium ion token (Settings)')}
      ${sw('lySunPath', 'Sun path dome', settings.showSunPath)}
      ${sw('lyDial', 'Sun dial', settings.showDial, 'Drag the sun around the dial to change the time')}
      ${sw('lyClouds', 'Clouds', settings.showClouds, 'Amount per layer from the weather model')}
      ${sw('lyRain', 'Rain & snow', settings.showRain)}
      ${sw('lyWxLight', 'Clouds soften sunlight & shadows', settings.weatherLighting)}
      <div class="field" style="margin-top:10px"><label>Shadow quality</label>${seg('shadowQuality', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']], settings.shadowQuality)}<div class="hint">High = 4096 px soft shadow map to 25 km; use Low on older phones.</div></div>
    </div>`, (m) => {
    bindSegs(m, async (k, v) => {
      settings[k] = v; saveSettings(settings);
      if (k === 'basemap') scene.setBasemap(v);
      else if (k === 'shadowQuality') scene.applyShadowQuality();
      else { await scene.configureData(); reRenderBuildings(); }
      updateTime();
    });
    const bindSw = (id, key, fn) => { $(`#${id}`, m).onchange = (e) => { settings[key] = /** @type {HTMLInputElement} */ (e.target).checked; saveSettings(settings); fn?.(); updateTime(); }; };
    bindSw('lyPhoto', 'photorealistic', async () => { await scene.configureData(); reRenderBuildings(); if (settings.photorealistic && scene.terrainMode !== 'photorealistic') toast('Photorealistic tiles unavailable – check your key in Settings'); });
    bindSw('lySunPath', 'showSunPath', () => scene.drawSunPath(state.path, state.hours, currentMarker()));
    bindSw('lyDial', 'showDial', updateDialDay);
    bindSw('lyClouds', 'showClouds');
    bindSw('lyRain', 'showRain');
    bindSw('lyWxLight', 'weatherLighting');
  });
}

function reRenderBuildings() {
  for (const p of state.points) {
    const a = state.analyses.get(p.id);
    if (a?.model) scene.setAnalysisBuildings(p.id, a.model);
  }
  // heights of markers depend on terrain source
  for (const p of state.points) if (!p.onBuilding) p.height = null;
  if (activePoint()) setActive(state.activeId, { force: true });
}

function openSettings() {
  openModal(`
    <div class="modal-head"><h2>Settings</h2><button class="ghost-btn" data-close aria-label="Close"><svg class="ico"><use href="#i-close"/></svg></button></div>
    <div class="modal-body">
      <div class="section-title" style="margin-top:4px"><span>Data access (optional)</span></div>
      <div class="field"><label for="stIon">Cesium ion access token</label><input id="stIon" type="password" autocomplete="off" value="${esc(settings.ionToken)}" placeholder="eyJhbGciOi…"><div class="hint">Free at <a href="https://ion.cesium.com/signup" target="_blank" rel="noopener">ion.cesium.com</a> → Access Tokens. Enables Cesium World Terrain and global 3D OSM buildings. Stored only on this device.</div></div>
      <div class="field"><label for="stGoogle">Google Map Tiles API key</label><input id="stGoogle" type="password" autocomplete="off" value="${esc(settings.googleKey)}" placeholder="AIza…"><div class="hint">Optional, for Photorealistic 3D Tiles (Google Cloud → enable “Map Tiles API”).</div></div>
      <div class="section-title"><span>Sunlight analysis</span></div>
      <div class="field"><label for="stEye">Default observer height (${F.unitLen()})</label><input id="stEye" type="number" step="0.1" min="0" value="${F.toDisplayLen(settings.observerHeight).toFixed(1)}"></div>
      ${sw('stBld', 'Building obstruction analysis', settings.buildingAnalysis, 'Ray-casts toward the Sun through OSM building volumes')}
      <div class="field" style="margin-top:8px"><label>Building search radius</label>${seg('buildingRadius', [[200, '200 m'], [400, '400 m'], [800, '800 m']], settings.buildingRadius)}<div class="hint">Larger radii catch long shadows of tall buildings at low sun, but load more data.</div></div>
      <div class="field"><label>Default height for buildings without data</label>${seg('defaultBuildingHeight', [[6, '6 m'], [9, '9 m'], [12, '12 m'], [15, '15 m']], settings.defaultBuildingHeight)}</div>
      <div class="field"><label>Terrain horizon distance</label>${seg('horizonDistance', [[15000, '15 km'], [30000, '30 km'], [60000, '60 km']], settings.horizonDistance)}<div class="hint">60 km is useful in high mountains (e.g. distant peaks at sunrise).</div></div>
      <div class="section-title"><span>Display</span></div>
      <div class="field"><label>Units</label>${seg('units', [['metric', 'Metric'], ['imperial', 'Imperial']], settings.units)}</div>
      <div class="section-title"><span>Storage</span></div>
      <div class="actions" style="margin-top:0"><button class="btn" id="stClear">Clear cached weather &amp; tiles</button></div>
      <div class="section-title"><span>About &amp; accuracy</span></div>
      <div class="note">Sun position: Meeus “Astronomical Algorithms” with NREL SPA parallax &amp; refraction (verified against the NREL reference case to &lt;0.01°). Time zones and DST from your browser's IANA database. Terrain horizon from AWS Terrain Tiles with Earth curvature and refraction. Building shadows from OpenStreetMap footprints/heights — missing or outdated OSM data, trees and roof shapes are not modelled unless you use Google Photorealistic 3D Tiles. Weather is model data (Open-Meteo), never invented.</div>
    </div>
    <div class="modal-foot"><button class="btn" data-close>Close</button><button class="btn primary" id="stSave">Save</button></div>`, (m) => {
    const pending = {};
    bindSegs(m, (k, v) => { pending[k] = k === 'units' ? v : +v; });
    $('#stClear', m).onclick = async () => {
      Object.keys(localStorage).filter((k) => k.startsWith('hg.wx.') || k.startsWith('hg.tz.')).forEach((k) => localStorage.removeItem(k));
      if ('caches' in window) for (const k of await caches.keys()) if (k.includes('tiles') || k.includes('data')) await caches.delete(k);
      toast('Caches cleared');
    };
    $('#stSave', m).onclick = async () => {
      const ion = /** @type {HTMLInputElement} */ ($('#stIon', m)).value.trim();
      const g = /** @type {HTMLInputElement} */ ($('#stGoogle', m)).value.trim();
      const eye = parseFloat(/** @type {HTMLInputElement} */ ($('#stEye', m)).value);
      const bld = /** @type {HTMLInputElement} */ ($('#stBld', m)).checked;
      const dataChanged = ion !== settings.ionToken || g !== settings.googleKey;
      const units = pending.units ?? settings.units;
      const analysisChanged = bld !== settings.buildingAnalysis || (Number.isFinite(eye) && Math.abs(F.fromDisplayLen(eye) - settings.observerHeight) > 1e-6) || ['buildingRadius', 'defaultBuildingHeight', 'horizonDistance'].some((k) => pending[k] != null && pending[k] !== settings[k]);
      settings.ionToken = ion; settings.googleKey = g; settings.buildingAnalysis = bld;
      if (Number.isFinite(eye)) settings.observerHeight = Math.max(0, F.fromDisplayLen(eye));
      Object.assign(settings, pending, { units });
      saveSettings(settings);
      closeModal();
      if (dataChanged) { toast('Reloading 3D data sources…'); await scene.configureData(); reRenderBuildings(); }
      if (analysisChanged) state.points.forEach((p) => runAnalysis(p));
      recomputeDay();
    };
  });
}

// ------------------------------------------------------------------ search
let searchAbort = null, searchTimer = 0;
function renderResults(sections) {
  const box = $('#searchResults');
  const html = sections.filter((s) => s.items.length || s.empty).map((s) => `${s.title ? `<div class="r-section">${esc(s.title)}</div>` : ''}${s.items.length ? s.items.map((r, i) => `
    <button class="result" data-sec="${s.key}" data-i="${i}"><span class="r-ico"><svg class="ico"><use href="#i-${/peak|volcano|ridge|mountain|pass|cliff|glacier/i.test(r.type) ? 'mountain' : /building|address|house/i.test(r.type) ? 'building' : 'target'}"/></svg></span>
    <span class="r-main"><div class="r-name">${esc(r.name)}</div><div class="r-detail">${esc(r.detail || coordText(r.lat, r.lon))}${r.elevation ? ` · ${F.elev(r.elevation)}` : ''}</div></span><span class="r-type">${esc(r.type)}</span></button>`).join('') : `<div class="r-empty">${esc(s.empty)}</div>`}`).join('');
  box.innerHTML = html;
  box.classList.toggle('hidden', !html);
  /** @type {any} */ (box).sections = sections;
}

async function doSearch(q, full = false) {
  searchAbort?.abort();
  const ctrl = new AbortController(); searchAbort = ctrl;
  const coords = parseCoordinates(q);
  if (coords) { renderResults([{ key: 'c', items: [{ name: coordText(coords.lat, coords.lon), detail: toDMS(coords.lat, coords.lon), lat: coords.lat, lon: coords.lon, type: 'Coordinates' }] }]); return; }
  if (q.trim().length < 2) { renderResults([]); return; }
  const p = activePoint();
  try {
    const photon = await photonSearch(q, p ? { lat: p.lat, lon: p.lon } : null, ctrl.signal).catch(() => []);
    if (ctrl.signal.aborted) return;
    const sections = [{ key: 'p', title: full ? 'Suggestions' : '', items: photon, empty: full ? '' : (photon.length ? '' : 'Press Enter for a full search') }];
    renderResults(sections);
    if (full) {
      const nomi = await nominatimSearch(q, ctrl.signal).catch(() => []);
      if (ctrl.signal.aborted) return;
      const seen = new Set(photon.map((r) => `${r.lat.toFixed(3)},${r.lon.toFixed(3)}`));
      sections.push({ key: 'n', title: 'OpenStreetMap search', items: nomi.filter((r) => !seen.has(`${r.lat.toFixed(3)},${r.lon.toFixed(3)}`)), empty: '' });
      if (!photon.length && !nomi.length) sections.push({ key: 'x', title: '', items: [], empty: 'No places found. Try another spelling or enter coordinates.' });
      renderResults(sections);
    }
  } catch { /* aborted */ }
}

function chooseResult(r) {
  $('#searchResults').classList.add('hidden');
  const input = /** @type {HTMLInputElement} */ ($('#searchInput'));
  input.value = r.name; input.blur();
  let range = 1600;
  if (/peak|volcano|ridge|pass|glacier|cliff/i.test(r.type)) range = 6500;
  else if (/city|region|county|country/i.test(r.type)) range = 14000;
  else if (/town|district|village/i.test(r.type)) range = 5000;
  else if (/lake|water|bay|park|forest/i.test(r.type)) range = 4000;
  else if (/address|building|house|street/i.test(r.type)) range = 700;
  if (r.extent) {
    const [w, n, e, s] = r.extent;
    const diag = Math.hypot((e - w) * 111320 * Math.cos(r.lat * Math.PI / 180), (n - s) * 110574);
    if (Number.isFinite(diag) && diag > 0) range = Math.max(500, Math.min(60000, diag * 1.2));
  }
  addPointAt({ lon: r.lon, lat: r.lat, placeName: [r.name, r.detail].filter(Boolean).join(', ') }, { range });
}

// ------------------------------------------------------------------ session / URL
let hashTimer = 0;
function scheduleHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const p = activePoint();
    const parts = [];
    if (p) parts.push(`p=${p.lat.toFixed(6)},${p.lon.toFixed(6)}`);
    parts.push(`d=${dateKey(state.date)}`, `t=${pad2(Math.floor(state.secs / 3600))}:${pad2(Math.floor(state.secs % 3600 / 60))}`);
    const extra = state.points.filter((q) => q !== p).map((q) => `${q.lat.toFixed(6)},${q.lon.toFixed(6)}`);
    if (extra.length) parts.push(`pts=${extra.join(';')}`);
    history.replaceState(null, '', `#${parts.join('&')}`);
  }, state.playing ? 1500 : 400);
}

function persistSession() {
  try {
    localStorage.setItem('hg.session', JSON.stringify({ points: state.points.map(({ id, lon, lat, agl, eye, name, placeName, onBuilding, savedId }) => ({ id, lon, lat, agl, eye, name, placeName, onBuilding, savedId })), activeId: state.activeId }));
  } catch { /* ignore */ }
}

async function restoreSession() {
  const h = new URLSearchParams(location.hash.slice(1));
  let pts = [];
  let activeIdx = 0;
  if (h.get('p')) {
    const [lat, lon] = h.get('p').split(',').map(Number);
    if (Number.isFinite(lat) && Number.isFinite(lon)) pts.push({ lat, lon });
    for (const s of (h.get('pts') || '').split(';').filter(Boolean)) { const [a, b] = s.split(',').map(Number); if (Number.isFinite(a) && Number.isFinite(b)) pts.push({ lat: a, lon: b }); }
    const d = (h.get('d') || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (d) state.date = { y: +d[1], m: +d[2], d: +d[3] };
    const t = (h.get('t') || '').match(/^(\d{1,2}):(\d{2})$/);
    if (t) state.secs = +t[1] * 3600 + +t[2] * 60;
  } else {
    try {
      const s = JSON.parse(localStorage.getItem('hg.session') || 'null');
      if (s?.points?.length) { pts = s.points; activeIdx = Math.max(0, s.points.findIndex((p) => p.id === s.activeId)); }
    } catch { /* ignore */ }
  }
  if (!pts.length) { recomputeDay(); showWelcome(); return; }
  for (const o of pts.slice(0, MAX_POINTS)) {
    const p = makePoint(o);
    if (o.savedId) p.savedId = o.savedId;
    state.points.push(p);
  }
  const act = state.points[activeIdx] || state.points[0];
  await setActive(act.id, { force: true });
  state.points.forEach((p) => runAnalysis(p));
  scene.flyTo(act.lon, act.lat, 1600, { duration: 0 });
}

function showWelcome() { $('#welcome').classList.remove('hidden'); }
function hideWelcome() { $('#welcome').classList.add('hidden'); }

// ------------------------------------------------------------------ geolocation
function locate() {
  if (!navigator.geolocation) { toast('Geolocation is not available on this device'); return; }
  toast('Locating…', 8000);
  navigator.geolocation.getCurrentPosition((pos) => {
    toast(`Location accuracy ±${Math.round(pos.coords.accuracy)} m`);
    addPointAt({ lat: pos.coords.latitude, lon: pos.coords.longitude, placeName: null, name: 'My location' }, { range: 900, replace: !!activePoint() });
  }, (err) => {
    toast(err.code === 1 ? 'Location permission denied. Enable it in your browser/app settings.' : 'Could not get your location');
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
}

// ------------------------------------------------------------------ UI wiring
function onCamera() {
  $('#compassIco').style.transform = `rotate(${-scene.heading}deg)`;
  dial?.setHeading(scene.heading);
}

function updateDialDay() {
  const el = $('#dial');
  const show = !!activePoint() && settings.showDial;
  el.classList.toggle('hidden', !show);
  if (!dial || !show) return;
  const a = state.analyses.get(state.activeId || '');
  dial.setDay(state.daySamples, a?.horizon?.angles || null);
}

/** Dragging the sun on the dial: pick the time of day whose sun azimuth matches. */
function scrubDial(az, outside) {
  const S = state.daySamples;
  if (!S.length) return;
  const pref = S.filter((x) => (x.alt < 0) === outside);
  const pool = pref.length ? pref : S;
  let best = pool[0], bd = 999;
  for (const x of pool) { const d = Math.abs(((x.az - az + 540) % 360) - 180); if (d < bd) { bd = d; best = x; } }
  if (state.playing) play(false);
  setSecs(Math.round(secsOfUtc(best.t) / 60) * 60);
}

function initUI() {
  /** @type {any} */ (window).__hgPick = handlePick; // used by automated tests
  // timeline height → CSS variable
  const tl = $('#timeline');
  const ro = new ResizeObserver(() => { document.documentElement.style.setProperty('--tl-h', `${tl.offsetHeight}px`); drawTimeline(); });
  ro.observe(tl);

  const range = /** @type {HTMLInputElement} */ ($('#tlRange'));
  range.addEventListener('input', () => { if (state.playing) play(false); setSecs(+range.value); });
  $('#btnPlay').onclick = () => play(!state.playing);
  $('#btnPrevHour').onclick = () => setSecs(Math.max(0, Math.ceil(state.secs / 3600) * 3600 - 3600));
  $('#btnNextHour').onclick = () => setSecs(Math.min(86340, Math.floor(state.secs / 3600) * 3600 + 3600));
  const speedBtn = $('#btnSpeed');
  const showSpeed = () => { speedBtn.textContent = `${state.speed}×`; speedBtn.title = `${state.speed} simulated minute${state.speed > 1 ? 's' : ''} per second`; };
  showSpeed();
  speedBtn.onclick = () => { state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length]; settings.playbackSpeed = state.speed; saveSettings(settings); showSpeed(); toast(`Playback ${state.speed}× · ${state.speed} min per second`); };
  $('#jumps').onclick = (e) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-jump]')); if (!b) return;
    const ev = state.events; if (!ev) { toast('Select a location first'); return; }
    const k = b.dataset.jump;
    const t = k === 'sunrise' ? ev.sunrise : k === 'sunset' ? ev.sunset : k === 'noon' ? ev.noon : k === 'goldenAM' ? ev.goldenMorning?.[0] : ev.goldenEvening?.[0];
    const s = secsFromUtc(t);
    if (s == null) { toast(ev.polar === 'night' ? 'The Sun does not rise on this day (polar night)' : ev.polar === 'day' ? 'The Sun does not set on this day (midnight sun)' : 'This event does not occur on this day'); return; }
    if (state.playing) play(false);
    setSecs(s);
  };
  $('#btnNow').onclick = () => {
    const n = partsInZone(state.tz, Date.now());
    state.date = { y: n.y, m: n.m, d: n.d }; state.secs = n.h * 3600 + n.mi * 60 + n.s;
    recomputeDay();
  };
  $('#btnDate').onclick = openCalendar;

  // sheet
  const sheet = $('#sheet');
  const syncSheet = () => $('#app').classList.toggle('sheet-open', sheet.dataset.state === 'expanded');
  new MutationObserver(syncSheet).observe(sheet, { attributes: true, attributeFilter: ['data-state'] });
  const toggleSheet = () => { sheet.dataset.state = sheet.dataset.state === 'expanded' ? 'collapsed' : 'expanded'; };
  $('#sheetHandle').onclick = toggleSheet;
  $('#summary').onclick = () => { if (innerWidth < 900) toggleSheet(); };
  let touchY = 0;
  sheet.addEventListener('touchstart', (e) => { touchY = e.touches[0].clientY; }, { passive: true });
  sheet.addEventListener('touchend', (e) => {
    const dy = e.changedTouches[0].clientY - touchY;
    const inPanels = /** @type {HTMLElement} */ (e.target).closest('.panels');
    if (inPanels && $('.panels').scrollTop > 0) return;
    if (dy < -40) sheet.dataset.state = 'expanded';
    if (dy > 40) sheet.dataset.state = 'collapsed';
  }, { passive: true });
  $$('.tab').forEach((t) => t.addEventListener('click', () => {
    state.tab = /** @type {string} */ (t.dataset.tab);
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${state.tab}`));
    sheet.dataset.state = 'expanded';
    renderAll();
  }));
  $('.panels').addEventListener('click', (e) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-act]')); if (!b) return;
    const act = b.dataset.act, p = activePoint();
    if (act === 'activate') setActive(/** @type {string} */ (b.dataset.id));
    if (act === 'remove-point') removePoint(/** @type {string} */ (b.dataset.id));
    if (act === 'jump-hour') { if (state.playing) play(false); setSecs(+(b.dataset.h || 0) * 3600); }
    if (!p) return;
    if (act === 'save-point') { if (p.savedId) Store.locations().then((l) => { const x = l.find((y) => y.id === p.savedId); x ? openSaveForm(x) : openSaveForm(null, p); }); else openSaveForm(null, p); }
    if (act === 'fly') scene.flyTo(p.lon, p.lat, 1200, { height: p.height ?? 0 });
    if (act === 'copy') navigator.clipboard?.writeText(coordText(p.lat, p.lon)).then(() => toast('Coordinates copied'), () => toast(coordText(p.lat, p.lon)));
    if (act === 'share') {
      const url = location.href;
      if (navigator.share) navigator.share({ title: `Heliograph · ${p.name || p.placeName || 'Location'}`, text: `Sun & shadow at ${coordText(p.lat, p.lon)} on ${dateKey(state.date)}`, url }).catch(() => {});
      else navigator.clipboard?.writeText(url).then(() => toast('Link copied'));
    }
    if (act === 'apply-eye') {
      const v = parseFloat(/** @type {HTMLInputElement} */ ($('#eyeInput')).value);
      if (Number.isFinite(v) && v >= 0) { p.eye = F.fromDisplayLen(v); runAnalysis(p); persistSession(); toast(`Observer height ${F.len(p.eye)}`); }
    }
  });

  // sun dial
  dial = new SunDial($('#dial'), { onScrub: scrubDial });
  dial.setHeading(scene.heading || 0);

  // floating controls
  $('#btnSunView').onclick = () => {
    const p = activePoint();
    if (!p || !state.sun) { toast('Select a location first'); return; }
    const a = state.analyses.get(p.id);
    const on = scene.toggleSunView(state.sun, a?.observerHeight ?? settings.observerHeight);
    $('#btnSunView').classList.toggle('active', on);
    if (on) toast(state.sun.altitude > 0 ? 'Looking toward the sun from the point · tap again to return' : 'The sun is below the horizon · looking toward where it is');
  };
  $('#btnLocate').onclick = locate;
  $('#btnCompass').onclick = () => scene.resetNorth();
  $('#btnTilt').onclick = () => scene.toggleTopDown();
  $('#btnAddPoint').onclick = () => setAddMode(!state.addMode);
  $('#modeCancel').onclick = () => setAddMode(false);
  $('#btnLayers').onclick = openLayers;
  $('#btnSettings').onclick = openSettings;
  $('#btnSaved').onclick = () => { savedFilter.q = ''; openSaved(); };
  $('#welcome').onclick = (e) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-welcome]')); if (!b) return;
    hideWelcome();
    const k = b.dataset.welcome;
    if (k === 'locate') locate();
    if (k === 'matterhorn') addPointAt({ lat: 46.0207, lon: 7.7491, name: 'Zermatt', placeName: 'Zermatt, Switzerland' }, { range: 9000 });
    if (k === 'manhattan') addPointAt({ lat: 40.7536, lon: -73.9832, name: 'Bryant Park', placeName: 'Bryant Park, Manhattan, New York' }, { range: 900 });
  };

  // modal
  $('#modalRoot').addEventListener('click', (e) => { if (/** @type {HTMLElement} */ (e.target).closest('[data-close]')) closeModal(); });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModal(); $('#searchResults').classList.add('hidden'); setAddMode(false); }
    const tag = /** @type {HTMLElement} */ (e.target).tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === ' ') { e.preventDefault(); play(!state.playing); }
    if (e.key === 'ArrowRight') setSecs(state.secs + (e.shiftKey ? 3600 : 600));
    if (e.key === 'ArrowLeft') setSecs(state.secs - (e.shiftKey ? 3600 : 600));
  });

  // search
  const input = /** @type {HTMLInputElement} */ ($('#searchInput'));
  input.addEventListener('input', () => {
    $('#searchClear').classList.toggle('hidden', !input.value);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => doSearch(input.value, false), 320);
  });
  input.addEventListener('focus', () => { if (input.value) doSearch(input.value, false); });
  $('#searchForm').addEventListener('submit', (e) => {
    e.preventDefault(); clearTimeout(searchTimer);
    const c = parseCoordinates(input.value);
    if (c) { chooseResult({ name: coordText(c.lat, c.lon), detail: '', lat: c.lat, lon: c.lon, type: 'Coordinates' }); return; }
    doSearch(input.value, true);
  });
  $('#searchClear').onclick = () => { input.value = ''; $('#searchClear').classList.add('hidden'); renderResults([]); input.focus(); };
  $('#searchResults').addEventListener('click', (e) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('.result')); if (!b) return;
    const secs = /** @type {any} */ ($('#searchResults')).sections || [];
    const sec = secs.find((s) => s.key === b.dataset.sec);
    const r = sec?.items[+(b.dataset.i || 0)];
    if (r) chooseResult(r);
  });
  document.addEventListener('pointerdown', (e) => { if (!/** @type {HTMLElement} */ (e.target).closest('.topbar')) $('#searchResults').classList.add('hidden'); });

  addEventListener('resize', () => drawTimeline());
  document.addEventListener('visibilitychange', () => { if (document.hidden && state.playing) play(false); });
}

boot();

export { state, settings, DEFAULT_SETTINGS };
