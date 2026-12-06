// @ts-check
import { compass } from './solar.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function makeFormat(getUnits) {
  const imp = () => getUnits() === 'imperial';
  return {
    dist(m) {
      if (m == null || !Number.isFinite(m)) return '—';
      if (imp()) { const ft = m / 0.3048; return ft < 2000 ? `${Math.round(ft)} ft` : `${(m / 1609.344).toFixed(1)} mi`; }
      return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
    },
    len(m, digits = 1) {
      if (m == null || !Number.isFinite(m)) return '—';
      return imp() ? `${(m / 0.3048).toFixed(digits)} ft` : `${m.toFixed(digits)} m`;
    },
    elev(m) {
      if (m == null || !Number.isFinite(m)) return '—';
      return imp() ? `${Math.round(m / 0.3048).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`;
    },
    temp(c) { if (c == null) return '—'; return imp() ? `${Math.round(c * 9 / 5 + 32)}°F` : `${Math.round(c)}°C`; },
    speed(kmh) { if (kmh == null) return '—'; return imp() ? `${Math.round(kmh / 1.609344)} mph` : `${Math.round(kmh)} km/h`; },
    precip(mm) { if (mm == null) return '—'; return imp() ? `${(mm / 25.4).toFixed(2)} in` : `${mm.toFixed(1)} mm`; },
    vis(m) { if (m == null) return '—'; return imp() ? `${(m / 1609.344).toFixed(m > 16000 ? 0 : 1)} mi` : (m >= 1000 ? `${(m / 1000).toFixed(m > 10000 ? 0 : 1)} km` : `${Math.round(m)} m`); },
    unitLen() { return imp() ? 'ft' : 'm'; },
    toDisplayLen(m) { return imp() ? m / 0.3048 : m; },
    fromDisplayLen(v) { return imp() ? v * 0.3048 : v; },
  };
}

export function deg(v, d = 1) {
  if (v == null || !Number.isFinite(v)) return '—';
  const t = v.toFixed(d);
  return `${/^-0\.?0*$/.test(t) ? t.slice(1) : t}°`;
}
export function azText(az) { return `${Math.round(az)}° ${compass(az)}`; }

export function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const min = Math.round(ms / 60000);
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

export function toDMS(lat, lon) {
  const f = (v, pos, neg) => {
    const a = Math.abs(v), d = Math.floor(a), mf = (a - d) * 60, m = Math.floor(mf), s = (mf - m) * 60;
    return `${d}°${String(m).padStart(2, '0')}′${s.toFixed(1).padStart(4, '0')}″${v >= 0 ? pos : neg}`;
  };
  return `${f(lat, 'N', 'S')} ${f(lon, 'E', 'W')}`;
}

export function coordText(lat, lon) { return `${lat.toFixed(5)}, ${lon.toFixed(5)}`; }
