// @ts-check
/**
 * Digital elevation model sampler built on the public AWS "Terrain Tiles"
 * (Mapzen/Tilezen Terrarium encoding; SRTM/NED/EU-DEM/ETOPO blend; z0–15).
 * Heights are metres above mean sea level. https://registry.opendata.aws/terrain-tiles/
 */

import { decodeTerrarium, canDecodePNG } from './png.js';

export const TERRARIUM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const TILE = 256;
const MAX_LAT = 85.05112878;

/** Fractional global pixel coordinates in Web Mercator. */
export function lonLatToPixel(lon, lat, z) {
  const n = 2 ** z * TILE;
  const la = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI / 180;
  const x = ((lon + 180) / 360) * n;
  const y = (1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n;
  return { x, y };
}

/** Approximate ground size of one pixel at latitude (m). */
export function pixelSizeMeters(lat, z) {
  return (40075016.686 * Math.cos(lat * Math.PI / 180)) / (2 ** z * TILE);
}

/** Default browser loader: fetch the PNG and decode Terrarium RGB to Float32 heights. */
export async function terrariumLoader(z, x, y, signal) {
  const url = TERRARIUM_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { res = await fetch(url, { mode: 'cors', signal }); if (res.ok) break; } catch (e) { if (signal?.aborted || attempt) throw e; }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!res || !res.ok) return null;
  const buf = await res.arrayBuffer();
  if (canDecodePNG()) {
    // Exact byte-level decode (immune to canvas anti-fingerprinting noise).
    const t = await decodeTerrarium(buf);
    if (t.width !== TILE || t.height !== TILE) throw new Error('Unexpected tile size');
    return t.heights;
  }
  return canvasDecode(buf);
}

/** Fallback for very old browsers without DecompressionStream. */
async function canvasDecode(buf) {
  const blob = new Blob([buf], { type: 'image/png' });
  let source;
  try {
    source = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  } catch {
    source = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(blob);
    });
  }
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(TILE, TILE) : Object.assign(document.createElement('canvas'), { width: TILE, height: TILE });
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d', { willReadFrequently: true }));
  ctx.drawImage(source, 0, 0);
  const px = ctx.getImageData(0, 0, TILE, TILE).data;
  const out = new Float32Array(TILE * TILE);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) out[i] = px[j] * 256 + px[j + 1] + px[j + 2] / 256 - 32768;
  return out;
}

const RETRY_FAILED_MS = 15000;

export class Dem {
  /** @param {(z:number,x:number,y:number,signal?:AbortSignal)=>Promise<Float32Array|null>} [loader] */
  constructor(loader = terrariumLoader, maxTiles = 160) {
    this.loader = loader;
    this.maxTiles = maxTiles;
    /** @type {Map<string, {data: Float32Array|null, promise?: Promise<any>, used:number, failedAt?:number}>} */
    this.tiles = new Map();
    /** @type {Map<string, number>} tiles in use by an ongoing read; never evicted */
    this.pins = new Map();
    this.clock = 0;
  }

  key(z, x, y) { const n = 2 ** z; return `${z}/${((x % n) + n) % n}/${y}`; }

  pin(keys) { for (const k of keys) this.pins.set(k, (this.pins.get(k) || 0) + 1); }
  unpin(keys) { for (const k of keys) { const c = (this.pins.get(k) || 1) - 1; if (c <= 0) this.pins.delete(k); else this.pins.set(k, c); } }

  /** Ensure a set of tiles is loaded. @param {[number,number,number][]} list */
  async ensure(list) {
    const jobs = [];
    const now = Date.now();
    for (const [z, x, y] of list) {
      const n = 2 ** z;
      if (y < 0 || y >= n) continue;
      const xx = ((x % n) + n) % n;
      const k = this.key(z, xx, y);
      let t = this.tiles.get(k);
      if (t && !t.promise && !t.data && t.failedAt && now - t.failedAt > RETRY_FAILED_MS) { this.tiles.delete(k); t = undefined; }
      if (t && !t.promise) { t.used = ++this.clock; continue; }
      if (!t) {
        t = { data: null, used: ++this.clock };
        const entry = t;
        t.promise = this.loader(z, xx, y)
          .then((d) => { entry.data = d; if (!d) entry.failedAt = Date.now(); })
          .catch(() => { entry.data = null; entry.failedAt = Date.now(); })
          .finally(() => { entry.promise = undefined; });
        this.tiles.set(k, t);
      }
      if (t.promise) jobs.push(t.promise);
    }
    await Promise.all(jobs);
    this.evict();
  }

  evict() {
    if (this.tiles.size <= this.maxTiles) return;
    const arr = [...this.tiles.entries()].filter(([k, v]) => !v.promise && !this.pins.has(k)).sort((a, b) => a[1].used - b[1].used);
    for (let i = 0; i < arr.length && this.tiles.size > this.maxTiles; i++) this.tiles.delete(arr[i][0]);
  }

  /** Tiles covering a lon/lat bbox at zoom z. */
  tilesForBBox(west, south, east, north, z) {
    const a = lonLatToPixel(west, north, z), b = lonLatToPixel(east, south, z);
    const out = [];
    // one-pixel margin so bilinear sampling at tile edges has its neighbours
    for (let x = Math.floor((a.x - 1) / TILE); x <= Math.floor((b.x + 1) / TILE); x++)
      for (let y = Math.floor((a.y - 1) / TILE); y <= Math.floor((b.y + 1) / TILE); y++) out.push([z, x, y]);
    return out;
  }

  /** Tiles covering a circle (metres) around a point. */
  tilesForRadius(lon, lat, radius, z) {
    const dLat = radius / 111320;
    const dLon = radius / (111320 * Math.max(0.05, Math.cos(lat * Math.PI / 180)));
    return this.tilesForBBox(lon - dLon, lat - dLat, lon + dLon, lat + dLat, z);
  }

  pixel(z, gx, gy) {
    const n = 2 ** z;
    const tx = Math.floor(gx / TILE), ty = Math.floor(gy / TILE);
    if (ty < 0 || ty >= n) return NaN;
    const t = this.tiles.get(`${z}/${((tx % n) + n) % n}/${ty}`);
    if (!t || !t.data) return NaN;
    return t.data[(gy - ty * TILE) * TILE + (gx - tx * TILE)];
  }

  /** Bilinear height (m) at lon/lat from loaded tiles at zoom z; NaN if not loaded. */
  heightAt(lon, lat, z) {
    const { x, y } = lonLatToPixel(lon, lat, z);
    const fx = x - 0.5, fy = y - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const dx = fx - x0, dy = fy - y0;
    const h00 = this.pixel(z, x0, y0), h10 = this.pixel(z, x0 + 1, y0);
    const h01 = this.pixel(z, x0, y0 + 1), h11 = this.pixel(z, x0 + 1, y0 + 1);
    return (h00 * (1 - dx) + h10 * dx) * (1 - dy) + (h01 * (1 - dx) + h11 * dx) * dy;
  }

  async heightAtAsync(lon, lat, z = 15) {
    const { x, y } = lonLatToPixel(lon, lat, z);
    const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE);
    const list = [];
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) list.push([z, tx + i, ty + j]);
    const keys = list.map(([a, b, c]) => this.key(a, b, c));
    this.pin(keys);
    try {
      await this.ensure(/** @type {any} */(list));
      return this.heightAt(lon, lat, z);
    } finally { this.unpin(keys); }
  }

  /**
   * Heights on a regular lon/lat grid (row 0 = north). Used for the open terrain provider.
   * Rejects if any needed tile is unavailable, so the 3D engine falls back to the parent
   * tile instead of drawing a hole at sea level.
   * @returns {Promise<Float32Array>}
   */
  async grid(west, south, east, north, w, h, z) {
    const list = this.tilesForBBox(west, south, east, north, z);
    const keys = list.map(([a, b, c]) => this.key(a, b, c));
    this.pin(keys);
    try {
      await this.ensure(/** @type {any} */(list));
      const out = new Float32Array(w * h);
      let missing = 0;
      for (let r = 0; r < h; r++) {
        const lat = north + (south - north) * (r / (h - 1));
        for (let c = 0; c < w; c++) {
          const lon = west + (east - west) * (c / (w - 1));
          const v = this.heightAt(lon, lat, z);
          if (Number.isFinite(v)) out[r * w + c] = v; else missing++;
        }
      }
      if (missing) throw new Error(`DEM data missing for ${missing} samples`);
      return out;
    } finally { this.unpin(keys); }
  }
}

/** Great-circle destination point. */
export function destination(lon, lat, azDeg, dist) {
  const R = 6371008.8, d = dist / R, th = azDeg * Math.PI / 180;
  const p1 = lat * Math.PI / 180, l1 = lon * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(th));
  const l2 = l1 + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [((l2 * 180 / Math.PI + 540) % 360) - 180, p2 * 180 / Math.PI];
}
