// @ts-check
/**
 * Solar position engine.
 *
 * Algorithm: Jean Meeus, "Astronomical Algorithms" (2nd ed.), ch. 22 (nutation),
 * ch. 25 (solar coordinates), ch. 12 (sidereal time), plus the topocentric
 * parallax and atmospheric-refraction steps of the NREL Solar Position Algorithm
 * (Reda & Andreas 2004). Typical error vs. the full NREL SPA: < 0.01°.
 *
 * Conventions: azimuth is measured clockwise from geographic north (0° = N, 90° = E).
 * "altitude" is apparent (refracted) altitude of the Sun's centre;
 * "altitudeGeom" is the topocentric altitude without refraction.
 */

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

const norm360 = (x) => ((x % 360) + 360) % 360;
const norm180 = (x) => { const y = norm360(x); return y > 180 ? y - 360 : y; };

/** ΔT = TT − UT in seconds (Espenak & Meeus polynomials, recent years pinned to IERS values). */
export function deltaT(year) {
  const y = year;
  if (y >= 2015 && y < 2035) return 69.2;            // IERS: ~69.2 s and nearly flat 2015-2026
  if (y >= 2005 && y < 2015) { const t = y - 2000; return 62.92 + 0.32217 * t + 0.005589 * t * t; }
  if (y >= 2035 && y < 2050) return 69.2 + (y - 2035) * 0.3;
  if (y >= 2050 && y < 2150) return -20 + 32 * ((y - 1820) / 100) ** 2 - 0.5628 * (2150 - y);
  if (y >= 1986 && y < 2005) { const t = y - 2000; return 63.86 + 0.3345 * t - 0.060374 * t ** 2 + 0.0017275 * t ** 3 + 0.000651814 * t ** 4 + 0.00002373599 * t ** 5; }
  if (y >= 1961 && y < 1986) { const t = y - 1975; return 45.45 + 1.067 * t - t * t / 260 - t ** 3 / 718; }
  if (y >= 1941 && y < 1961) { const t = y - 1950; return 29.07 + 0.407 * t - t * t / 233 + t ** 3 / 2547; }
  if (y >= 1920 && y < 1941) { const t = y - 1920; return 21.2 + 0.84493 * t - 0.0761 * t * t + 0.0020936 * t ** 3; }
  if (y >= 1900 && y < 1920) { const t = y - 1900; return -2.79 + 1.494119 * t - 0.0598939 * t * t + 0.0061966 * t ** 3 - 0.000197 * t ** 4; }
  if (y >= 1860 && y < 1900) { const t = y - 1860; return 7.62 + 0.5737 * t - 0.251754 * t * t + 0.01680668 * t ** 3 - 0.0004473624 * t ** 4 + t ** 5 / 233174; }
  if (y >= 1800 && y < 1860) { const t = y - 1800; return 13.72 - 0.332447 * t + 0.0068612 * t * t + 0.0041116 * t ** 3 - 0.00037436 * t ** 4 + 0.0000121272 * t ** 5 - 0.0000001699 * t ** 6 + 0.000000000875 * t ** 7; }
  const u = (y - 1820) / 100;
  return -20 + 32 * u * u;
}

/**
 * Geocentric apparent coordinates of the Sun (depend only on time).
 * @param {number} utcMs
 * @param {number} [dT] override ΔT seconds
 */
export function sunEquatorial(utcMs, dT) {
  const jd = utcMs / 86400000 + 2440587.5;
  const year = new Date(utcMs).getUTCFullYear();
  const jde = jd + (dT ?? deltaT(year)) / 86400;
  const T = (jde - 2451545) / 36525;

  const L0 = norm360(280.46646 + 36000.76983 * T + 0.0003032 * T * T);
  const M = norm360(357.52911 + 35999.05029 * T - 0.0001537 * T * T);
  const e = 0.016708634 - 0.000042037 * T - 0.0000001267 * T * T;
  const Mr = M * D2R;
  const C = (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(Mr)
    + (0.019993 - 0.000101 * T) * Math.sin(2 * Mr)
    + 0.000289 * Math.sin(3 * Mr);
  const trueLong = L0 + C;
  const nu = M + C;
  const R = (1.000001018 * (1 - e * e)) / (1 + e * Math.cos(nu * D2R)); // AU

  // Nutation (Meeus ch. 22, 0.5" accuracy)
  const om = (125.04452 - 1934.136261 * T + 0.0020708 * T * T) * D2R;
  const Ls = (280.4665 + 36000.7698 * T) * D2R;
  const Lm = (218.3165 + 481267.8813 * T) * D2R;
  const dpsi = (-17.2 * Math.sin(om) - 1.32 * Math.sin(2 * Ls) - 0.23 * Math.sin(2 * Lm) + 0.21 * Math.sin(2 * om)) / 3600;
  const deps = (9.2 * Math.cos(om) + 0.57 * Math.cos(2 * Ls) + 0.1 * Math.cos(2 * Lm) - 0.09 * Math.cos(2 * om)) / 3600;
  const eps0 = 23 + 26 / 60 + 21.448 / 3600 - (46.815 * T + 0.00059 * T * T - 0.001813 * T ** 3) / 3600;
  const eps = eps0 + deps;

  // Apparent longitude: nutation + aberration
  const lambda = trueLong + dpsi - 20.4898 / 3600 / R;
  const lr = lambda * D2R, er = eps * D2R;
  const ra = norm360(Math.atan2(Math.cos(er) * Math.sin(lr), Math.cos(lr)) * R2D);
  const dec = Math.asin(Math.sin(er) * Math.sin(lr)) * R2D;

  // Apparent Greenwich sidereal time (uses UT)
  const T0 = (jd - 2451545) / 36525;
  const gmst = norm360(280.46061837 + 360.98564736629 * (jd - 2451545) + 0.000387933 * T0 * T0 - T0 ** 3 / 38710000);
  const gast = norm360(gmst + dpsi * Math.cos(er));

  // Equation of time (minutes)
  const eot = norm180(L0 - 0.0057183 - ra + dpsi * Math.cos(er)) * 4;

  return { jd, T, ra, dec, R, gast, eot, eps };
}

/**
 * Atmospheric refraction (degrees) to add to a true altitude (SPA formula).
 * @param {number} alt true altitude in degrees
 */
export function refraction(alt, pressureHPa = 1010, tempC = 10) {
  if (alt < -0.8333) return 0;
  return (pressureHPa / 1010) * (283 / (273 + tempC)) * 1.02 / (60 * Math.tan((alt + 10.3 / (alt + 5.11)) * D2R));
}

/**
 * Topocentric position of the Sun.
 * @param {number} utcMs
 * @param {number} lat degrees
 * @param {number} lon degrees (east positive)
 * @param {{elevation?:number, pressure?:number, temperature?:number, deltaT?:number}} [o]
 */
export function sunPosition(utcMs, lat, lon, o = {}) {
  const eq = sunEquatorial(utcMs, o.deltaT);
  const elev = o.elevation ?? 0;
  const H = norm180(eq.gast + lon - eq.ra) * D2R; // local hour angle
  const phi = lat * D2R;
  const dec = eq.dec * D2R;

  // Topocentric parallax (SPA §3.12)
  const xi = (8.794 / 3600 / eq.R) * D2R;
  const u = Math.atan(0.99664719 * Math.tan(phi));
  const x = Math.cos(u) + (elev / 6378140) * Math.cos(phi);
  const y = 0.99664719 * Math.sin(u) + (elev / 6378140) * Math.sin(phi);
  const dAlpha = Math.atan2(-x * Math.sin(xi) * Math.sin(H), Math.cos(dec) - x * Math.sin(xi) * Math.cos(H));
  const decT = Math.atan2((Math.sin(dec) - y * Math.sin(xi)) * Math.cos(dAlpha), Math.cos(dec) - x * Math.sin(xi) * Math.cos(H));
  const Ht = H - dAlpha;

  const altGeom = Math.asin(Math.sin(phi) * Math.sin(decT) + Math.cos(phi) * Math.cos(decT) * Math.cos(Ht)) * R2D;
  const az = norm360(Math.atan2(Math.sin(Ht), Math.cos(Ht) * Math.sin(phi) - Math.tan(decT) * Math.cos(phi)) * R2D + 180);
  const refr = refraction(altGeom, o.pressure ?? 1010, o.temperature ?? 10);
  return {
    altitude: altGeom + refr,
    altitudeGeom: altGeom,
    refraction: refr,
    azimuth: az,
    hourAngle: Ht * R2D,
    declination: decT * R2D,
    rightAscension: eq.ra,
    distanceAU: eq.R,
    equationOfTime: eq.eot,
  };
}

/** Fast geometric altitude (no parallax/refraction) – used for event scanning. */
function altGeomFast(utcMs, lat, lon) {
  const eq = sunEquatorial(utcMs);
  const H = norm180(eq.gast + lon - eq.ra) * D2R;
  const phi = lat * D2R, dec = eq.dec * D2R;
  return { alt: Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H)) * R2D, H: H * R2D };
}

/** Unit vector toward the Sun in local East-North-Up coordinates. */
export function sunVectorENU(altDeg, azDeg) {
  const a = altDeg * D2R, z = azDeg * D2R;
  return { e: Math.cos(a) * Math.sin(z), n: Math.cos(a) * Math.cos(z), u: Math.sin(a) };
}

/**
 * Find all crossings of an altitude threshold between t0 and t1.
 * @returns {{t:number, rising:boolean}[]}
 */
function crossings(t0, t1, lat, lon, threshold, stepMs = 120000) {
  const out = [];
  let tPrev = t0;
  let aPrev = altGeomFast(t0, lat, lon).alt - threshold;
  for (let t = t0 + stepMs; t <= t1 + 1; t += stepMs) {
    const tt = Math.min(t, t1);
    const a = altGeomFast(tt, lat, lon).alt - threshold;
    if ((aPrev < 0) !== (a < 0)) {
      let lo = tPrev, hi = tt, flo = aPrev;
      for (let i = 0; i < 30 && hi - lo > 500; i++) {
        const mid = (lo + hi) / 2;
        const fm = altGeomFast(mid, lat, lon).alt - threshold;
        if ((fm < 0) === (flo < 0)) { lo = mid; flo = fm; } else hi = mid;
      }
      out.push({ t: (lo + hi) / 2, rising: a > aPrev });
    }
    tPrev = tt; aPrev = a;
    if (tt === t1) break;
  }
  return out;
}

/** Times where the hour angle passes 0 (upper transit) within [t0, t1]. */
function transits(t0, t1, lat, lon) {
  const out = [];
  const step = 600000;
  let tPrev = t0, hPrev = altGeomFast(t0, lat, lon).H;
  for (let t = t0 + step; t <= t1 + 1; t += step) {
    const tt = Math.min(t, t1);
    const h = altGeomFast(tt, lat, lon).H;
    if (hPrev < 0 && h >= 0 && h - hPrev < 90) {
      let lo = tPrev, hi = tt;
      for (let i = 0; i < 30 && hi - lo > 500; i++) {
        const mid = (lo + hi) / 2;
        if (altGeomFast(mid, lat, lon).H < 0) lo = mid; else hi = mid;
      }
      out.push((lo + hi) / 2);
    }
    tPrev = tt; hPrev = h;
    if (tt === t1) break;
  }
  return out;
}

/** Threshold altitudes (geometric, Sun centre) used for named events. */
export const THRESHOLDS = {
  sunrise: -0.8333, // standard refraction 34' + semidiameter 16'
  civil: -6,
  nautical: -12,
  astronomical: -18,
  goldenHigh: 6,   // golden hour: Sun between +6° and −4°
  goldenLow: -4,   // blue hour: Sun between −4° and −6°
};

/**
 * Sun events for the local day [dayStartUtc, dayEndUtc).
 */
export function sunEvents(dayStartUtc, dayEndUtc, lat, lon) {
  const t0 = dayStartUtc, t1 = dayEndUtc - 1000;
  const first = (arr, rising) => arr.find((c) => c.rising === rising)?.t ?? null;
  const last = (arr, rising) => { const f = arr.filter((c) => c.rising === rising); return f.length ? f[f.length - 1].t : null; };

  const cr = crossings(t0, t1, lat, lon, THRESHOLDS.sunrise);
  const cc = crossings(t0, t1, lat, lon, THRESHOLDS.civil);
  const cn = crossings(t0, t1, lat, lon, THRESHOLDS.nautical);
  const ca = crossings(t0, t1, lat, lon, THRESHOLDS.astronomical);
  const gh = crossings(t0, t1, lat, lon, THRESHOLDS.goldenHigh);
  const gl = crossings(t0, t1, lat, lon, THRESHOLDS.goldenLow);

  const tr = transits(t0, t1, lat, lon);
  const noon = tr.length ? tr[0] : null;
  const noonAlt = noon != null ? sunPosition(noon, lat, lon).altitude : null;

  const midAlt = altGeomFast((t0 + t1) / 2, lat, lon).alt;
  let polar = null;
  if (!cr.length) polar = (noonAlt ?? midAlt) > THRESHOLDS.sunrise ? 'day' : 'night';

  const sunrise = first(cr, true), sunset = last(cr, false);

  // Golden / blue hour intervals by band
  const goldenIntervals = bandIntervals(t0, t1, lat, lon, THRESHOLDS.goldenLow, THRESHOLDS.goldenHigh);
  const blueIntervals = bandIntervals(t0, t1, lat, lon, THRESHOLDS.civil, THRESHOLDS.goldenLow);

  let dayLength = 0;
  if (polar === 'day') dayLength = t1 - t0;
  else if (polar === null) {
    // sum of all above-horizon intervals
    dayLength = bandIntervals(t0, t1, lat, lon, THRESHOLDS.sunrise, 91).reduce((s, iv) => s + (iv[1] - iv[0]), 0);
  }

  return {
    sunrise, sunset, noon, noonAlt, polar, dayLength,
    civilDawn: first(cc, true), civilDusk: last(cc, false),
    nauticalDawn: first(cn, true), nauticalDusk: last(cn, false),
    astroDawn: first(ca, true), astroDusk: last(ca, false),
    goldenIntervals, blueIntervals,
    goldenMorning: goldenIntervals.find((iv) => noon == null || iv[0] < noon) || null,
    goldenEvening: [...goldenIntervals].reverse().find((iv) => noon == null || iv[1] > noon) || null,
    blueMorning: blueIntervals.find((iv) => noon == null || iv[0] < noon) || null,
    blueEvening: [...blueIntervals].reverse().find((iv) => noon == null || iv[1] > noon) || null,
    _raw: { gh, gl },
  };
}

/** Intervals within [t0,t1] where lo <= geometric altitude < hi. */
export function bandIntervals(t0, t1, lat, lon, lo, hi, stepMs = 120000) {
  const inBand = (t) => { const a = altGeomFast(t, lat, lon).alt; return a >= lo && a < hi; };
  const out = [];
  let prevT = t0, prevIn = inBand(t0);
  let start = prevIn ? t0 : null;
  for (let t = t0 + stepMs; ; t += stepMs) {
    const tt = Math.min(t, t1);
    const cur = inBand(tt);
    if (cur !== prevIn) {
      let a = prevT, b = tt;
      for (let i = 0; i < 30 && b - a > 500; i++) {
        const m = (a + b) / 2;
        if (inBand(m) === prevIn) a = m; else b = m;
      }
      const edge = (a + b) / 2;
      if (cur) start = edge; else { out.push([start ?? t0, edge]); start = null; }
    }
    prevT = tt; prevIn = cur;
    if (tt >= t1) break;
  }
  if (start != null) out.push([start, t1]);
  return out;
}

/** Sample the Sun path over a time range. */
export function sunPath(t0, t1, lat, lon, stepMs = 600000, elevation = 0) {
  const out = [];
  for (let t = t0; t <= t1; t += stepMs) {
    const p = sunPosition(t, lat, lon, { elevation });
    out.push({ t, alt: p.altitude, az: p.azimuth });
  }
  return out;
}

export const compass = (az) => ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(norm360(az) / 22.5) % 16];

export { norm360, norm180, D2R, R2D };
