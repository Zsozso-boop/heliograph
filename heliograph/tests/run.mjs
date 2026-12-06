// Node test-suite for the calculation engines: `node tests/run.mjs`
import { sunPosition, sunEquatorial, sunEvents } from '../js/solar.js';
import { zonedToUtc, dayBounds, offsetMinutes, hhmm, partsInZone } from '../js/tz.js';
import { Dem, lonLatToPixel, destination } from '../js/dem.js';
import { computeHorizon, horizonAt } from '../js/horizon.js';
import { buildModel, prepareForObserver, castToSun, parseLength, buildingHeight, pointInEdges } from '../js/buildings.js';
import { PointAnalysis, STATE } from '../js/analysis.js';
import { decodeTerrarium } from '../js/png.js';
import { deflateSync, crc32 } from 'node:zlib';

let pass = 0, fail = 0;
const ok = (cond, msg, extra = '') => { if (cond) { pass++; console.log('  ✓', msg, extra); } else { fail++; console.log('  ✗', msg, extra); } };
const near = (a, b, tol, msg) => ok(Math.abs(a - b) <= tol, msg, `(got ${a.toFixed ? a.toFixed(5) : a}, want ${b}, tol ${tol})`);

console.log('Solar position');
{
  // NREL SPA reference case (Reda & Andreas 2004, Table A5.1)
  const t = Date.UTC(2003, 9, 17, 19, 30, 30);
  const p = sunPosition(t, 39.742476, -105.1786, { elevation: 1830.14, pressure: 820, temperature: 11, deltaT: 67 });
  near(90 - p.altitude, 50.11162, 0.01, 'SPA topocentric zenith');
  near(p.azimuth, 194.34024, 0.01, 'SPA topocentric azimuth');
  // Meeus example 25.b (high-accuracy values) 1992 Oct 13.0 TD
  const e = sunEquatorial(Date.UTC(1992, 9, 13, 0, 0, 0), 0);
  near(e.ra, 198.378178, 0.003, 'Meeus 25.b apparent RA');
  near(e.dec, -7.783871, 0.003, 'Meeus 25.b apparent declination');
  near(e.R, 0.99766, 0.00002, 'Meeus 25.a distance (AU)');
}

console.log('Time zones');
{
  const t = zonedToUtc('Europe/Budapest', 2026, 3, 29, 12, 0);
  ok(t === Date.UTC(2026, 2, 29, 10, 0), 'Budapest DST day noon → 10:00Z');
  const [a, b] = dayBounds('Europe/Budapest', 2026, 3, 29);
  ok(b - a === 23 * 3600000, 'spring-forward day is 23 h');
  const [c, d] = dayBounds('America/New_York', 2026, 11, 1);
  ok(d - c === 25 * 3600000, 'fall-back day is 25 h');
  ok(offsetMinutes('Asia/Kolkata', Date.UTC(2026, 0, 1)) === 330, 'Kolkata +05:30');
  ok(offsetMinutes('Australia/Lord_Howe', Date.UTC(2026, 0, 1)) === 660, 'Lord Howe summer +11:00');
  const w = zonedToUtc('Europe/Budapest', 1950, 7, 1, 12, 0);
  const pp = partsInZone('Europe/Budapest', w);
  ok(pp.h === 12 && pp.d === 1, 'historical date round-trips');
  ok(zonedToUtc('UTC', 1, 1, 1, 0, 0) < -62000000000000, 'year 1 supported');
}

console.log('Sun events');
{
  // Greenwich, 2024-06-21: sunrise 04:43 BST, sunset 21:21 BST (HM Nautical Almanac Office)
  const tz = 'Europe/London';
  const [t0, t1] = dayBounds(tz, 2024, 6, 21);
  const ev = sunEvents(t0, t1, 51.4769, 0.0005);
  ok(Math.abs(toMin(hhmm(tz, ev.sunrise)) - toMin('04:43')) <= 1, 'London sunrise', hhmm(tz, ev.sunrise));
  ok(Math.abs(toMin(hhmm(tz, ev.sunset)) - toMin('21:21')) <= 1, 'London sunset', hhmm(tz, ev.sunset));
  ok(Math.abs(toMin(hhmm(tz, ev.noon)) - toMin('13:02')) <= 1, 'London solar noon', hhmm(tz, ev.noon));
  near(ev.noonAlt, 90 - 51.4769 + 23.44, 0.1, 'noon altitude ≈ 90−φ+δ');
  ok(ev.goldenMorning && ev.goldenEvening, 'golden hour intervals found', `${hhmm(tz, ev.goldenEvening[0])}–${hhmm(tz, ev.goldenEvening[1])}`);
  ok(ev.blueEvening && ev.blueEvening[0] >= ev.goldenEvening[1] - 60000, 'blue hour follows golden hour', `${hhmm(tz, ev.blueEvening[0])}–${hhmm(tz, ev.blueEvening[1])}`);
  // Tromsø polar night / midnight sun
  const tzT = 'Europe/Oslo';
  const [p0, p1] = dayBounds(tzT, 2026, 12, 21);
  ok(sunEvents(p0, p1, 69.6492, 18.9553).polar === 'night', 'Tromsø polar night in December');
  const [m0, m1] = dayBounds(tzT, 2026, 6, 21);
  ok(sunEvents(m0, m1, 69.6492, 18.9553).polar === 'day', 'Tromsø midnight sun in June');
}

console.log('Buildings');
{
  ok(parseLength('12 m') === 12 && Math.abs(parseLength("40'") - 12.192) < 1e-6 && parseLength('12;15') === 12, 'parse OSM lengths');
  ok(buildingHeight({ 'building:levels': '5' }).height === 15, 'levels → height');
  ok(buildingHeight({ building: 'garage' }).source === 'estimated', 'missing height flagged as estimated');
  // A 30 m tall, 20×20 m building centred 50 m south of the observer
  const lon0 = 19.04, lat0 = 47.5;
  const ky = 6371008.8 * Math.PI / 180, kx = ky * Math.cos(lat0 * Math.PI / 180);
  const sq = (cx, cy, s) => [[cx - s, cy - s], [cx + s, cy - s], [cx + s, cy + s], [cx - s, cy + s], [cx - s, cy - s]].map(([x, y]) => ({ lon: lon0 + x / kx, lat: lat0 + y / ky }));
  const json = { elements: [{ type: 'way', id: 1, tags: { building: 'yes', height: '30' }, geometry: sq(0, -50, 10) }] };
  const model = prepareForObserver(buildModel(json, lon0, lat0), () => 100);
  // ray south at alt atan(28.4/40) ≈ 35.4°: blocked below, clear above
  const h0 = 101.6;
  ok(!!castToSun(model, 180, 30, h0), 'sun at 30° south is blocked');
  ok(!castToSun(model, 180, 40, h0), 'sun at 40° south clears the roof');
  ok(!castToSun(model, 90, 10, h0), 'sun to the east is not blocked');
  const hit = castToSun(model, 180, 20, h0);
  near(hit?.distance ?? -1, 40, 0.01, 'hit distance = façade distance');
  ok(pointInEdges(model.buildings[0].edges, 0, -50) && !pointInEdges(model.buildings[0].edges, 0, 0), 'point-in-polygon');
  const model2 = prepareForObserver(buildModel(json, lon0, lat0 - 50 / ky), () => 100);
  ok(model2.buildings[0].containsObserver && !castToSun(model2, 180, 5, h0), 'building containing the observer is ignored');
}

console.log('Terrain horizon (synthetic DEM)');
{
  // A synthetic DEM: flat at 100 m with a 1100 m ridge 5 km east of the origin.
  const lon0 = 10, lat0 = 46;
  const loader = async (z, x, y) => {
    const a = new Float32Array(256 * 256);
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const gx = x * 256 + i + 0.5, gy = y * 256 + j + 0.5;
      const lon = gx / (2 ** z * 256) * 360 - 180;
      const n = Math.PI - 2 * Math.PI * gy / (2 ** z * 256);
      const lat = Math.atan(Math.sinh(n)) * 180 / Math.PI;
      const dx = (lon - lon0) * 111320 * Math.cos(lat0 * Math.PI / 180);
      const dy = (lat - lat0) * 110574;
      a[j * 256 + i] = 100 + (dx > 4800 && dx < 5200 && Math.abs(dy) < 9000 ? 1000 : 0);
    }
    return a;
  };
  const dem = new Dem(loader);
  const h = await computeHorizon(dem, lon0, lat0, { observerHeight: 0, maxDistance: 15000 });
  const want = Math.atan2(1000 - 4850 ** 2 / (2 * 6371008.8) * 0.87, 4850) * 180 / Math.PI;
  near(horizonAt(h, 90), want, 0.8, 'ridge horizon angle to the east');
  ok(horizonAt(h, 270) < 0.1, 'open horizon to the west', horizonAt(h, 270).toFixed(3));
  const pa = new PointAnalysis({ id: 'p', lon: lon0, lat: lat0 }, dem, { observerHeight: 0, buildingAnalysis: false, horizonDistance: 15000 });
  await pa.run();
  ok(pa.stateFor({ altitude: 5, azimuth: 90 }).state === STATE.TERRAIN, 'low eastern sun blocked by ridge');
  ok(pa.stateFor({ altitude: 15, azimuth: 90 }).state === STATE.SUN, 'higher sun clears ridge');
  ok(pa.stateFor({ altitude: -1, azimuth: 90 }).state === STATE.NIGHT, 'sun below horizon = night');
  const [t0, t1] = dayBounds('Europe/Rome', 2026, 6, 21);
  const prof = pa.dayProfile(t0, t1);
  const ev = sunEvents(t0, t1, lat0, lon0);
  ok(prof.first > ev.sunrise + 30 * 60000, 'terrain delays first direct sun', `${hhmm('Europe/Rome', ev.sunrise)} → ${hhmm('Europe/Rome', prof.first)}`);
  near(destination(0, 0, 90, 111195)[0], 1, 0.01, 'great-circle destination');
  ok(lonLatToPixel(0, 0, 0).x === 128, 'mercator pixel');
}

console.log('Terrarium PNG decoding (no canvas)');
{
  // Build a 256×256 Terrarium PNG with Paeth filtering and known heights, then decode it.
  const W = 256, heights = new Float64Array(W * W);
  const raw = Buffer.alloc(W * (W * 3 + 1));
  const rows = [];
  for (let y = 0; y < W; y++) {
    const row = Buffer.alloc(W * 3);
    for (let x = 0; x < W; x++) {
      const h = 1500 + 900 * Math.sin(x / 19) * Math.cos(y / 27) + x * 0.1, v = h + 32768;
      const r = Math.floor(v / 256), g = Math.floor(v % 256), b = Math.floor((v - Math.floor(v)) * 256);
      heights[y * W + x] = r * 256 + g + b / 256 - 32768;
      row[x * 3] = r; row[x * 3 + 1] = g; row[x * 3 + 2] = b;
    }
    rows.push(row);
  }
  for (let y = 0; y < W; y++) {
    const o = y * (W * 3 + 1); raw[o] = 4; // Paeth
    for (let i = 0; i < W * 3; i++) {
      const a = i >= 3 ? rows[y][i - 3] : 0, b = y ? rows[y - 1][i] : 0, c = i >= 3 && y ? rows[y - 1][i - 3] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      raw[o + 1 + i] = (rows[y][i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
    }
  }
  const chunk = (t, d) => { const len = Buffer.alloc(4); len.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(W, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  const t = await decodeTerrarium(png.buffer.slice(png.byteOffset, png.byteOffset + png.length));
  let maxErr = 0; for (let i = 0; i < W * W; i++) maxErr = Math.max(maxErr, Math.abs(t.heights[i] - heights[i]));
  ok(maxErr < 1e-3, 'exact Terrarium heights decoded from PNG bytes', `(max error ${maxErr.toExponential(1)} m)`);
}

function toMin(s) { const [h, m] = s.split(':').map(Number); return h * 60 + m; }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
