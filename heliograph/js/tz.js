// @ts-check
/**
 * Time-zone helpers built on the IANA database shipped with the browser (Intl).
 * Handles DST and historical offset changes for any date the browser knows.
 */

const fmtCache = new Map();
function fmt(tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', era: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Date.UTC that also works for years 0-99 and negative years. */
export function utcMs(y, m, d, h = 0, mi = 0, s = 0) {
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  dt.setUTCHours(h, mi, s, 0);
  return dt.getTime();
}

/** Wall-clock parts of an instant in a zone. */
export function partsInZone(tz, ms) {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(new Date(ms))) p[type] = value;
  let y = +p.year;
  if (p.era === 'BC' || p.era === 'B') y = 1 - y;
  let h = +p.hour; if (h === 24) h = 0;
  return { y, m: +p.month, d: +p.day, h, mi: +p.minute, s: +p.second };
}

/** UTC offset (minutes, east positive) of zone at an instant. */
export function offsetMinutes(tz, ms) {
  const base = Math.floor(ms / 1000) * 1000;
  const p = partsInZone(tz, base);
  return Math.round((utcMs(p.y, p.m, p.d, p.h, p.mi, p.s) - base) / 60000);
}

/** Convert a wall-clock time in a zone to a UTC instant (ms). */
export function zonedToUtc(tz, y, m, d, h = 0, mi = 0, s = 0) {
  const asUtc = utcMs(y, m, d, h, mi, s);
  const o1 = offsetMinutes(tz, asUtc);
  let t = asUtc - o1 * 60000;
  const o2 = offsetMinutes(tz, t);
  if (o2 !== o1) {
    const t2 = asUtc - o2 * 60000;
    // In a DST gap neither offset round-trips; keep the later instant.
    t = offsetMinutes(tz, t2) === o2 ? t2 : Math.max(t, t2);
  }
  return t;
}

/** [startUtc, endUtc) of the local calendar day in a zone. */
export function dayBounds(tz, y, m, d) {
  const start = zonedToUtc(tz, y, m, d, 0, 0, 0);
  const n = new Date(utcMs(y, m, d) + 86400000);
  const end = zonedToUtc(tz, n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), 0, 0, 0);
  return [start, end];
}

export function tzAbbrev(tz, ms) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ms));
    return p.find((x) => x.type === 'timeZoneName')?.value ?? tz;
  } catch { return tz; }
}

export function isValidZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export const pad2 = (n) => String(n).padStart(2, '0');

export function fmtOffset(min) {
  const s = min < 0 ? '−' : '+'; const a = Math.abs(min);
  return `UTC${s}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

/** HH:MM of an instant in zone. */
export function hhmm(tz, ms) {
  if (ms == null || !isFinite(ms)) return '—';
  const p = partsInZone(tz, ms);
  return `${pad2(p.h)}:${pad2(p.mi)}`;
}

/** Seconds since local midnight for instant ms on the local day starting at dayStart. */
export function localSecondsOfDay(tz, ms) {
  const p = partsInZone(tz, ms);
  return p.h * 3600 + p.mi * 60 + p.s;
}

export function daysInMonth(y, m) { return new Date(utcMs(y, m + 1, 1) - 86400000).getUTCDate(); }

/** ISO weekday 0=Mon..6=Sun of a civil date. */
export function weekday(y, m, d) { return (new Date(utcMs(y, m, d)).getUTCDay() + 6) % 7; }

export function addDays(date, n) {
  const t = new Date(utcMs(date.y, date.m, date.d) + n * 86400000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

export function dateKey(date) { return `${String(date.y).padStart(4, '0')}-${pad2(date.m)}-${pad2(date.d)}`; }
