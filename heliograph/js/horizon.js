// @ts-check
/**
 * Terrain horizon profile: for every azimuth (1° steps) the elevation angle of the
 * highest terrain seen from the observer, accounting for Earth curvature and
 * standard terrestrial refraction (k = 0.13).
 */
import { destination, pixelSizeMeters } from './dem.js';

const R_EARTH = 6371008.8;
const K_REFR = 0.13;

export function zoomForDistance(d) {
  if (d < 1200) return 14;
  if (d < 5000) return 13;
  if (d < 12000) return 12;
  return 11;
}

export function sampleDistances(minD = 40, maxD = 30000) {
  const out = [];
  for (let d = minD; d <= maxD; d = d * 1.04 + 8) out.push(d);
  return out;
}

/**
 * @param {import('./dem.js').Dem} dem
 * @param {number} lon
 * @param {number} lat
 * @param {{observerHeight?:number, maxDistance?:number, minDistance?:number, groundElevation?:number}} [opts]
 */
export async function computeHorizon(dem, lon, lat, opts = {}) {
  const maxD = opts.maxDistance ?? 30000;
  const minD = opts.minDistance ?? 40;
  const dists = sampleDistances(minD, maxD);

  // Load the tiles needed for every zoom ring
  const rings = [[14, 1200], [13, 5000], [12, 12000], [11, maxD]];
  const needed = [];
  needed.push(...dem.tilesForRadius(lon, lat, 300, 15));
  for (const [z, r] of rings) needed.push(...dem.tilesForRadius(lon, lat, Math.min(r, maxD) + 200, z));
  await dem.ensure(/** @type {any} */(needed));

  let ground = opts.groundElevation;
  if (ground == null || !Number.isFinite(ground)) ground = dem.heightAt(lon, lat, 15);
  if (!Number.isFinite(ground)) ground = dem.heightAt(lon, lat, 14);
  const h0 = (Number.isFinite(ground) ? ground : 0) + (opts.observerHeight ?? 1.6);

  const angles = new Float32Array(360);
  const distAt = new Float32Array(360);
  let valid = 0;
  for (let az = 0; az < 360; az++) {
    let best = -90, bestD = 0;
    for (const d of dists) {
      const [plon, plat] = destination(lon, lat, az, d);
      const h = dem.heightAt(plon, plat, zoomForDistance(d));
      if (!Number.isFinite(h)) continue;
      valid++;
      const drop = (d * d) / (2 * R_EARTH) * (1 - K_REFR);
      const a = Math.atan2(h - drop - h0, d) * 180 / Math.PI;
      if (a > best) { best = a; bestD = d; }
    }
    angles[az] = best;
    distAt[az] = bestD;
  }
  return {
    lon, lat, ground: Number.isFinite(ground) ? ground : null, observerAbs: h0,
    angles, distances: distAt, maxDistance: maxD, ok: valid > 0,
    resolution: pixelSizeMeters(lat, 14),
  };
}

/** Interpolated horizon angle at an azimuth. */
export function horizonAt(h, az) {
  const a = ((az % 360) + 360) % 360;
  const i = Math.floor(a), f = a - i;
  return h.angles[i] * (1 - f) + h.angles[(i + 1) % 360] * f;
}

export function horizonDistanceAt(h, az) {
  return h.distances[Math.round(((az % 360) + 360) % 360) % 360];
}
