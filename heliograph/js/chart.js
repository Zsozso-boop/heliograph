// @ts-check
/**
 * Polar horizon / sun-path diagram (SVG). Zenith at the centre, horizon on the outer
 * circle, north up, east right (as on a map). Altitude is plotted linearly.
 */
const S = 300, C = S / 2, R = 128;

const rOf = (alt) => R * (90 - Math.max(-6, Math.min(90, alt))) / 90;
const xy = (alt, az) => {
  const r = rOf(alt), a = az * Math.PI / 180;
  return [C + r * Math.sin(a), C - r * Math.cos(a)];
};
const f = (n) => n.toFixed(1);

/**
 * @param {{terrain?:Float32Array|null, skyline?:Float32Array|null, path?:{alt:number,az:number}[], hours?:{label:string,alt:number,az:number}[], current?:{alt:number,az:number,state:string}|null, events?:{alt:number,az:number,label:string}[]}} d
 */
export function horizonChart(d) {
  const parts = [];
  parts.push(`<svg viewBox="0 0 ${S} ${S}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Horizon and sun path diagram">`);
  parts.push(`<defs><radialGradient id="skyg" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#1d3b6e"/><stop offset="1" stop-color="#0d1730"/></radialGradient></defs>`);
  parts.push(`<circle cx="${C}" cy="${C}" r="${R}" fill="url(#skyg)" stroke="rgba(255,255,255,.25)"/>`);
  for (const a of [30, 60]) parts.push(`<circle cx="${C}" cy="${C}" r="${f(rOf(a))}" fill="none" stroke="rgba(255,255,255,.1)" stroke-dasharray="2 4"/>`);
  for (let az = 0; az < 360; az += 45) { const [x, y] = xy(0, az); parts.push(`<line x1="${C}" y1="${C}" x2="${f(x)}" y2="${f(y)}" stroke="rgba(255,255,255,.07)"/>`); }
  parts.push(`<text x="${C + 3}" y="${f(C - rOf(30) + 10)}" font-size="8" fill="rgba(255,255,255,.35)">30°</text>`);
  parts.push(`<text x="${C + 3}" y="${f(C - rOf(60) + 10)}" font-size="8" fill="rgba(255,255,255,.35)">60°</text>`);

  const ring = (arr, fill, stroke) => {
    if (!arr) return;
    let p = '';
    for (let az = 0; az <= 360; az++) { const v = arr[az % 360]; const [x, y] = xy(Math.max(0, v), az); p += `${az ? 'L' : 'M'}${f(x)} ${f(y)}`; }
    p += 'Z';
    // outer circle (counter-clockwise) to create the blocked band between horizon line and circle
    p += `M${C} ${C - R}A${R} ${R} 0 1 0 ${C} ${C + R}A${R} ${R} 0 1 0 ${C} ${C - R}Z`;
    parts.push(`<path d="${p}" fill="${fill}" fill-rule="evenodd" stroke="${stroke}" stroke-width="1"/>`);
  };
  ring(d.terrain, 'rgba(120,96,86,.75)', 'rgba(255,140,120,.8)');
  ring(d.skyline, 'rgba(255,159,107,.45)', 'rgba(255,159,107,.9)');

  // Sun path
  if (d.path?.length) {
    let seg = '', segs = [];
    for (const p of d.path) {
      if (p.alt > -0.5) { const [x, y] = xy(p.alt, p.az); seg += `${seg ? 'L' : 'M'}${f(x)} ${f(y)}`; }
      else if (seg) { segs.push(seg); seg = ''; }
    }
    if (seg) segs.push(seg);
    for (const s of segs) parts.push(`<path d="${s}" fill="none" stroke="#ffc24a" stroke-width="2.2" stroke-linecap="round"/>`);
  }
  for (const h of d.hours || []) {
    if (h.alt < 0) continue;
    const [x, y] = xy(h.alt, h.az);
    parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="2.2" fill="#ffe2a8"/><text x="${f(x)}" y="${f(y - 5)}" font-size="8" text-anchor="middle" fill="#ffe2a8">${h.label}</text>`);
  }
  for (const e of d.events || []) {
    const [x, y] = xy(0, e.az);
    parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="3.5" fill="#ff9f43" stroke="#0b1020"/>`);
  }
  if (d.current && d.current.alt > -0.5) {
    const [x, y] = xy(d.current.alt, d.current.az);
    const col = d.current.state === 'sun' ? '#ffd35a' : '#8a96ad';
    parts.push(`<circle cx="${f(x)}" cy="${f(y)}" r="9" fill="${col}" opacity=".25"/><circle cx="${f(x)}" cy="${f(y)}" r="5.5" fill="${col}" stroke="#fff" stroke-width="1.5"/>`);
  }
  for (const [l, az] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
    const r = R + 11, a = az * Math.PI / 180;
    parts.push(`<text x="${f(C + r * Math.sin(a))}" y="${f(C - r * Math.cos(a) + 4)}" font-size="11" font-weight="700" text-anchor="middle" fill="${l === 'N' ? '#ff7a6b' : 'rgba(255,255,255,.75)'}">${l}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
