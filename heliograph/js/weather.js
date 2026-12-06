// @ts-check
/**
 * Weather from Open-Meteo (https://open-meteo.com) — free, no key, CORS enabled.
 *  • Forecast API: numerical weather model forecast (≈16 days ahead) and the most
 *    recent ~3 months of model analysis.
 *  • Historical API: ERA5 / ERA5-Land reanalysis from 1940 (a model reconstruction of
 *    past weather, not station observations).
 * Data is never invented: outside these ranges the app reports "no weather data".
 */
import { dateKey, addDays, utcMs } from './tz.js';

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';

const VARS_FORECAST = ['temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'precipitation_probability', 'precipitation', 'rain', 'snowfall', 'weather_code', 'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'visibility', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'sunshine_duration', 'direct_normal_irradiance', 'shortwave_radiation', 'surface_pressure'];
const VARS_ARCHIVE = ['temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'precipitation', 'rain', 'snowfall', 'weather_code', 'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'sunshine_duration', 'direct_normal_irradiance', 'shortwave_radiation', 'surface_pressure'];

/** Variables that are sums/means over the preceding hour (value at hh:00 describes hh-1..hh). */
const PRECEDING = new Set(['precipitation_probability', 'precipitation', 'rain', 'snowfall', 'sunshine_duration', 'direct_normal_irradiance', 'shortwave_radiation', 'weather_code']);

export const SOURCES = {
  forecast: { label: 'Forecast model', badge: 'MODEL', note: 'Open-Meteo numerical weather prediction (best-match model blend). Values for past days are model analysis, not station observations.' },
  archive: { label: 'ERA5 reanalysis', badge: 'REANALYSIS', note: 'Copernicus ERA5 / ERA5-Land historical reanalysis via Open-Meteo: a physically consistent model reconstruction of past weather (≈9–25 km grid), not station observations.' },
};

const mem = new Map();
const LS_PREFIX = 'hg.wx.';

function lsGet(k) {
  try { const v = localStorage.getItem(LS_PREFIX + k); return v ? JSON.parse(v) : null; } catch { return null; }
}
function lsSet(k, v) {
  try {
    localStorage.setItem(LS_PREFIX + k, JSON.stringify(v));
  } catch {
    // quota: drop old weather entries
    try {
      const keys = Object.keys(localStorage).filter((x) => x.startsWith(LS_PREFIX));
      keys.slice(0, Math.ceil(keys.length / 2)).forEach((x) => localStorage.removeItem(x));
      localStorage.setItem(LS_PREFIX + k, JSON.stringify(v));
    } catch { /* give up */ }
  }
}

/** Decide which source (if any) can provide data for a civil date. */
export function sourceForDate(date, now = Date.now()) {
  const t = utcMs(date.y, date.m, date.d);
  const today = Math.floor(now / 86400000) * 86400000;
  const days = Math.round((t - today) / 86400000);
  if (days > 15) return { source: null, reason: `Beyond the forecast horizon (${days} days ahead; forecasts reach ≈16 days).` };
  if (days >= -88) return { source: 'forecast', days };
  if (date.y < 1940) return { source: null, reason: 'Historical reanalysis starts in 1940.' };
  return { source: 'archive', days };
}

async function fetchJSONWithVarRetry(base, params, vars) {
  let list = [...vars];
  for (let attempt = 0; attempt < 6; attempt++) {
    const url = `${base}?${new URLSearchParams({ ...params, hourly: list.join(',') })}`;
    const res = await fetch(url);
    if (res.ok) return { json: await res.json(), vars: list };
    let reason = '';
    try { reason = (await res.json()).reason || ''; } catch { /* ignore */ }
    const m = reason.match(/value\s+([a-z0-9_]+)/i);
    if (res.status === 400 && m && list.includes(m[1])) { list = list.filter((v) => v !== m[1]); continue; }
    throw new Error(reason || `Weather service error ${res.status}`);
  }
  throw new Error('Weather request failed');
}

/**
 * Hourly weather covering a local date (±1 day margin for interpolation).
 * @returns {Promise<{source:string|null, reason?:string, timezone?:string, times?:number[], hourly?:Record<string,(number|null)[]>, elevation?:number, fetchedAt?:number, grid?:{lat:number,lon:number}}>}
 */
export async function getWeather(lat, lon, date) {
  const sel = sourceForDate(date);
  if (!sel.source) return { source: null, reason: sel.reason };
  const key = `${sel.source}:${lat.toFixed(2)},${lon.toFixed(2)}:${dateKey(date)}`;
  const ttl = sel.source === 'archive' ? 30 * 86400000 : (sel.days < -2 ? 6 * 3600000 : 30 * 60000);
  const cached = mem.get(key) || lsGet(key);
  if (cached && Date.now() - cached.fetchedAt < ttl) { mem.set(key, cached); return cached; }

  let start = addDays(date, -1), end = addDays(date, 1);
  if (sel.source === 'forecast') {
    const now = new Date();
    const maxEnd = addDays({ y: now.getUTCFullYear(), m: now.getUTCMonth() + 1, d: now.getUTCDate() }, 15);
    if (dateKey(end) > dateKey(maxEnd)) end = maxEnd;
  }
  const params = {
    latitude: lat.toFixed(4), longitude: lon.toFixed(4), timezone: 'auto', timeformat: 'unixtime',
    start_date: dateKey(start), end_date: dateKey(end), wind_speed_unit: 'kmh',
  };
  try {
    const { json } = await fetchJSONWithVarRetry(sel.source === 'archive' ? ARCHIVE : FORECAST, params, sel.source === 'archive' ? VARS_ARCHIVE : VARS_FORECAST);
    const times = (json.hourly?.time || []).map((s) => s * 1000);
    const hourly = { ...json.hourly }; delete hourly.time;
    const out = { source: sel.source, timezone: json.timezone, times, hourly, elevation: json.elevation, fetchedAt: Date.now(), grid: { lat: json.latitude, lon: json.longitude } };
    mem.set(key, out); lsSet(key, out);
    return out;
  } catch (e) {
    if (cached) return { ...cached, stale: true };
    throw e;
  }
}

/** Weather values at an instant (interpolated / bucketed correctly per variable). */
export function weatherAt(wx, t) {
  if (!wx?.times?.length) return null;
  const T = wx.times;
  if (t < T[0] || t > T[T.length - 1] + 3600000) return null;
  let i = 0;
  while (i < T.length - 1 && T[i + 1] <= t) i++;
  const f = Math.min(1, Math.max(0, (t - T[i]) / 3600000));
  const j = Math.min(T.length - 1, t === T[i] ? i : i + 1); // hour ending after t
  const out = { time: t };
  for (const [k, arr] of Object.entries(wx.hourly)) {
    if (!Array.isArray(arr)) continue;
    if (PRECEDING.has(k)) out[k] = arr[j] ?? null;
    else {
      const a = arr[i], b = arr[Math.min(i + 1, arr.length - 1)];
      if (a == null || b == null) out[k] = a ?? b ?? null;
      else if (k === 'wind_direction_10m') { const d = ((b - a + 540) % 360) - 180; out[k] = (a + d * f + 360) % 360; }
      else out[k] = a + (b - a) * f;
    }
  }
  return out;
}

/** Hourly rows for a local day [t0,t1). */
export function hoursOfDay(wx, t0, t1) {
  if (!wx?.times) return [];
  const rows = [];
  wx.times.forEach((t, i) => {
    if (t < t0 || t >= t1) return;
    const r = { time: t };
    for (const [k, arr] of Object.entries(wx.hourly)) if (Array.isArray(arr)) r[k] = arr[i];
    rows.push(r);
  });
  return rows;
}

export function skyCondition(cc) {
  if (cc == null) return 'Unknown';
  if (cc < 12.5) return 'Clear';
  if (cc < 37.5) return 'Mostly clear';
  if (cc < 62.5) return 'Partly cloudy';
  if (cc < 87.5) return 'Mostly cloudy';
  return 'Overcast';
}

/**
 * Whether the model indicates direct sunshine (WMO definition: DNI ≥ 120 W/m²).
 * Returns null if the variable is missing or the Sun is too low for a meaningful value.
 */
export function directSunLikely(w, sunAlt) {
  if (!w || sunAlt < 3) return null;
  if (w.direct_normal_irradiance != null) return w.direct_normal_irradiance >= 120;
  if (w.sunshine_duration != null) return w.sunshine_duration >= 1800;
  return null;
}

export const WMO = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Depositing rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Dense drizzle', 56: 'Light freezing drizzle', 57: 'Freezing drizzle',
  61: 'Slight rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Light freezing rain', 67: 'Freezing rain',
  71: 'Slight snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Light showers', 81: 'Showers', 82: 'Violent showers',
  85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm, hail', 99: 'Thunderstorm, heavy hail',
};

export function rainIntensityLabel(mm) {
  if (mm == null) return '—';
  if (mm <= 0) return 'None';
  if (mm < 0.5) return 'Very light';
  if (mm < 2.5) return 'Light';
  if (mm < 7.6) return 'Moderate';
  if (mm < 50) return 'Heavy';
  return 'Violent';
}

// ---------------- Time zone lookup ----------------
const TZ_PREFIX = 'hg.tz.';
/** IANA time zone for coordinates (Open-Meteo resolves it from a time-zone boundary database). */
export async function resolveTimezone(lat, lon) {
  const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  try { const c = localStorage.getItem(TZ_PREFIX + key); if (c) return c; } catch { /* ignore */ }
  const url = `${FORECAST}?${new URLSearchParams({ latitude: lat.toFixed(4), longitude: lon.toFixed(4), timezone: 'auto', forecast_days: '1', daily: 'sunrise' })}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Time-zone lookup failed');
  const j = await res.json();
  if (!j.timezone) throw new Error('No time zone');
  try { localStorage.setItem(TZ_PREFIX + key, j.timezone); } catch { /* ignore */ }
  return j.timezone;
}
