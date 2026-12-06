// @ts-check
/**
 * OpenStreetMap building geometry (via the Overpass API) and exact 3D ray casting
 * from an observer toward the Sun against extruded building footprints.
 */

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const LEVEL_HEIGHT = 3.0;

/** Parse an OSM length value ("12", "12 m", "40'", "40 ft", "12;15") to metres. */
export function parseLength(v) {
  if (v == null) return null;
  const s = String(v).split(';')[0].trim().replace(',', '.');
  let m = s.match(/^(-?\d+(?:\.\d+)?)\s*(m|meters?|metres?)?$/i);
  if (m) return parseFloat(m[1]);
  m = s.match(/^(-?\d+(?:\.\d+)?)\s*(ft|feet|')$/i);
  if (m) return parseFloat(m[1]) * 0.3048;
  m = s.match(/^(\d+)'\s*(\d+(?:\.\d+)?)"?$/);
  if (m) return parseInt(m[1], 10) * 0.3048 + parseFloat(m[2]) * 0.0254;
  return null;
}

const SMALL_TYPES = new Set(['garage', 'garages', 'shed', 'carport', 'hut', 'kiosk', 'roof', 'cabin', 'toilets', 'container', 'greenhouse', 'bunker', 'transformer_tower', 'service']);
const HOUSE_TYPES = new Set(['house', 'detached', 'semidetached_house', 'bungalow', 'farm', 'terrace', 'static_caravan', 'barn', 'farm_auxiliary', 'stable', 'cowshed']);

/**
 * Height model for an OSM element.
 * @returns {{height:number, minHeight:number, source:'height'|'levels'|'estimated'}}
 */
export function buildingHeight(tags, defaultHeight = 9) {
  const h = parseLength(tags.height ?? tags['building:height']);
  let minH = parseLength(tags.min_height) ?? 0;
  if (!minH && tags['building:min_level']) minH = parseFloat(tags['building:min_level']) * LEVEL_HEIGHT || 0;
  if (h != null && h > 0) return { height: h, minHeight: Math.min(minH, h), source: 'height' };
  const lv = parseFloat(tags['building:levels']);
  if (Number.isFinite(lv) && lv > 0) {
    const roof = parseFloat(tags['roof:levels']);
    const hh = lv * LEVEL_HEIGHT + (Number.isFinite(roof) ? roof * LEVEL_HEIGHT * 0.5 : 0);
    return { height: hh, minHeight: Math.min(minH, hh), source: 'levels' };
  }
  const type = tags.building || tags['building:part'] || 'yes';
  let est = defaultHeight;
  if (SMALL_TYPES.has(type)) est = 3;
  else if (HOUSE_TYPES.has(type)) est = 6;
  return { height: est, minHeight: Math.min(minH, est), source: 'estimated' };
}

export function overpassQuery(lat, lon, radius) {
  const r = Math.round(radius);
  return `[out:json][timeout:25];(way["building"](around:${r},${lat},${lon});way["building:part"](around:${r},${lat},${lon});relation["building"](around:${r},${lat},${lon});relation["building:part"](around:${r},${lat},${lon}););out geom tags qt;`;
}

/** Fetch raw Overpass JSON, trying several public endpoints. */
export async function fetchOverpass(lat, lon, radius, signal) {
  const body = 'data=' + encodeURIComponent(overpassQuery(lat, lon, radius));
  let lastErr;
  for (const url of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(url, { method: 'POST', body, signal, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!res.ok) { lastErr = new Error(`Overpass ${res.status}`); continue; }
      return await res.json();
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('Overpass unavailable');
}

/**
 * Convert Overpass JSON into a local building model centred on (lon0, lat0).
 * Each building is a set of edges (outer + inner rings) in local metres (x east, y north).
 */
export function buildModel(json, lon0, lat0, defaultHeight = 9) {
  const R = 6371008.8, D2R = Math.PI / 180;
  const kx = R * Math.cos(lat0 * D2R) * D2R, ky = R * D2R;
  const toXY = (p) => [(p.lon - lon0) * kx, (p.lat - lat0) * ky];
  /** @type {any[]} */
  const buildings = [];
  for (const el of json.elements || []) {
    const tags = el.tags || {};
    const rings = [];
    if (el.type === 'way' && el.geometry) rings.push(el.geometry.map(toXY));
    else if (el.type === 'relation' && el.members) {
      for (const m of el.members) if (m.type === 'way' && m.geometry && (m.role === 'outer' || m.role === 'inner' || m.role === '')) rings.push(m.geometry.map(toXY));
    }
    if (!rings.length) continue;
    const edges = [];
    let cx = 0, cy = 0, n = 0;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ring of rings) {
      for (let i = 0; i < ring.length - 1; i++) {
        const [x1, y1] = ring[i], [x2, y2] = ring[i + 1];
        if (x1 === x2 && y1 === y2) continue;
        edges.push(x1, y1, x2, y2);
      }
      // close ring if not closed (relation member ways may be pieces – OK for even-odd)
      for (const [x, y] of ring) {
        cx += x; cy += y; n++;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    if (!edges.length) continue;
    const hm = buildingHeight(tags, defaultHeight);
    const ccx = (minX + maxX) / 2, ccy = (minY + maxY) / 2;
    buildings.push({
      id: `${el.type}/${el.id}`,
      name: tags.name || tags['addr:housename'] || (tags['addr:street'] ? `${tags['addr:street']} ${tags['addr:housenumber'] || ''}`.trim() : null),
      isPart: !!tags['building:part'] && !tags.building,
      type: tags.building || tags['building:part'],
      edges: new Float64Array(edges),
      cx: ccx, cy: ccy,
      radius: Math.hypot(maxX - minX, maxY - minY) / 2,
      centroidLonLat: [lon0 + (cx / n) / kx, lat0 + (cy / n) / ky],
      rings: rings.map((r) => r.map(([x, y]) => [lon0 + x / kx, lat0 + y / ky])),
      height: hm.height, minHeight: hm.minHeight, heightSource: hm.source,
      base: 0,
      hasParts: false,
    });
  }
  // Outlines that contain building:part pieces are represented by their parts
  const parts = buildings.filter((b) => b.isPart);
  if (parts.length) {
    for (const b of buildings) {
      if (b.isPart) continue;
      for (const p of parts) {
        if (Math.hypot(p.cx - b.cx, p.cy - b.cy) > b.radius) continue;
        if (pointInEdges(b.edges, p.cx, p.cy)) { b.hasParts = true; break; }
      }
    }
  }
  return { lon0, lat0, kx, ky, buildings: buildings.filter((b) => !b.hasParts) };
}

/** Even-odd point in polygon over an edge list. */
export function pointInEdges(edges, px, py) {
  let inside = false;
  for (let i = 0; i < edges.length; i += 4) {
    const x1 = edges[i], y1 = edges[i + 1], x2 = edges[i + 2], y2 = edges[i + 3];
    if ((y1 > py) !== (y2 > py) && px < ((x2 - x1) * (py - y1)) / (y2 - y1) + x1) inside = !inside;
  }
  return inside;
}

/** Ray (from origin along unit u) intersection parameters with edges, sorted. */
function rayHits(edges, ox, oy, ux, uy) {
  const out = [];
  for (let i = 0; i < edges.length; i += 4) {
    const p1x = edges[i] - ox, p1y = edges[i + 1] - oy;
    const ex = edges[i + 2] - edges[i], ey = edges[i + 3] - edges[i + 1];
    const den = ux * ey - uy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const s = (p1x * ey - p1y * ex) / den;
    const r = (p1x * uy - p1y * ux) / den;
    if (s > 0 && r >= 0 && r < 1) out.push(s);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Prepare a model for an observer: sets base elevations and excludes the building
 * that contains the observer (you are on / in it).
 * @param {any} model
 * @param {(lon:number,lat:number)=>number} groundAt  terrain height function (m)
 * @param {number} ox observer local x (m)
 * @param {number} oy observer local y (m)
 */
export function prepareForObserver(model, groundAt, ox = 0, oy = 0) {
  for (const b of model.buildings) {
    const g = groundAt(b.centroidLonLat[0], b.centroidLonLat[1]);
    b.base = Number.isFinite(g) ? g : NaN;
    b.containsObserver = Math.hypot(b.cx - ox, b.cy - oy) <= b.radius + 1 && pointInEdges(b.edges, ox, oy);
  }
  return model;
}

/**
 * Test whether the straight line toward the Sun is blocked by a building.
 * @param {any} model prepared model
 * @param {number} azDeg
 * @param {number} altDeg apparent altitude
 * @param {number} h0 observer absolute height (m)
 * @param {number} [fallbackBase] base height for buildings with unknown base
 */
export function castToSun(model, azDeg, altDeg, h0, fallbackBase = h0, ox = 0, oy = 0) {
  if (!model || altDeg <= -1) return null;
  const az = azDeg * Math.PI / 180;
  const ux = Math.sin(az), uy = Math.cos(az);
  const tanA = Math.tan(Math.max(altDeg, -0.99) * Math.PI / 180);
  let best = null;
  for (const b of model.buildings) {
    if (b.containsObserver) continue;
    const dx = b.cx - ox, dy = b.cy - oy;
    const along = dx * ux + dy * uy;
    if (along < -b.radius) continue;
    const perp = Math.abs(dx * uy - dy * ux);
    if (perp > b.radius) continue;
    const base = Number.isFinite(b.base) ? b.base : fallbackBase;
    const top = base + b.height, bottom = base + b.minHeight;
    // quick reject: even at the nearest possible point the ray is above the top
    const nearest = Math.max(0, along - b.radius);
    if (h0 + nearest * tanA > top) continue;
    if (best && nearest > best.distance) continue;
    const hits = rayHits(b.edges, ox, oy, ux, uy);
    for (let i = 0; i + 1 < hits.length; i += 2) {
      const sIn = hits[i], sOut = hits[i + 1];
      const zIn = h0 + sIn * tanA, zOut = h0 + sOut * tanA;
      if (Math.min(zIn, zOut) < top && Math.max(zIn, zOut) > bottom) {
        if (!best || sIn < best.distance) best = { building: b, distance: sIn, top, angle: Math.atan2(top - h0, sIn) * 180 / Math.PI };
        break;
      }
    }
  }
  return best;
}

/** Building skyline: for each azimuth, the elevation angle of the highest building edge. */
export function buildingSkyline(model, h0, fallbackBase = h0, ox = 0, oy = 0) {
  const out = new Float32Array(360).fill(-90);
  if (!model) return out;
  for (let az = 0; az < 360; az++) {
    const r = az * Math.PI / 180, ux = Math.sin(r), uy = Math.cos(r);
    let best = -90;
    for (const b of model.buildings) {
      if (b.containsObserver) continue;
      const dx = b.cx - ox, dy = b.cy - oy;
      const along = dx * ux + dy * uy;
      if (along < -b.radius) continue;
      if (Math.abs(dx * uy - dy * ux) > b.radius) continue;
      const hits = rayHits(b.edges, ox, oy, ux, uy);
      if (hits.length < 2) continue;
      const base = Number.isFinite(b.base) ? b.base : fallbackBase;
      const a = Math.atan2(base + b.height - h0, hits[0]) * 180 / Math.PI;
      if (a > best) best = a;
    }
    out[az] = best;
  }
  return out;
}
