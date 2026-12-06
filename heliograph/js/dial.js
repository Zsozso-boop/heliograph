// @ts-check
/**
 * Sun dial: a compass rose showing the day's sun path (zenith in the centre, horizon on
 * the ring, night portion just outside it). It rotates with the map so directions match
 * the screen. Drag the sun around the dial to move through the day.
 */
const SIZE = 140, C = SIZE / 2, R = 50;

const rOf = (alt) => (alt >= 0 ? R * (90 - Math.min(90, alt)) / 90 : R + Math.min(13, -alt * 0.75));
const f1 = (n) => n.toFixed(1);

export class SunDial {
  /**
   * @param {HTMLElement} el
   * @param {{onScrub:(az:number, outside:boolean)=>void, onEnd?:()=>void}} cb
   */
  constructor(el, cb) {
    this.el = el;
    this.cb = cb;
    this.heading = 0;
    this.samples = [];
    this.terrain = null;
    this.current = null;
    this.dragging = false;
    el.innerHTML = `<svg viewBox="0 0 ${SIZE} ${SIZE}" aria-label="Sun dial – drag the sun to change the time"></svg><div class="dial-label"></div>`;
    this.svg = /** @type {SVGSVGElement} */ (el.querySelector('svg'));
    this.label = /** @type {HTMLElement} */ (el.querySelector('.dial-label'));
    const move = (e) => {
      if (!this.dragging) return;
      e.preventDefault();
      const rect = this.svg.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width * SIZE - C;
      const y = (e.clientY - rect.top) / rect.height * SIZE - C;
      const screenAz = Math.atan2(x, -y) * 180 / Math.PI;
      const az = (screenAz + this.heading + 720) % 360;
      this.cb.onScrub(az, Math.hypot(x, y) > R + 2);
    };
    this.svg.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      this.svg.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      move(e);
    });
    this.svg.addEventListener('pointermove', move);
    const end = () => { if (!this.dragging) return; this.dragging = false; el.classList.remove('dragging'); this.cb.onEnd?.(); };
    this.svg.addEventListener('pointerup', end);
    this.svg.addEventListener('pointercancel', end);
  }

  /** Map azimuth (true) to dial coordinates, accounting for map heading. */
  xy(alt, az) {
    const a = (az - this.heading) * Math.PI / 180, r = rOf(alt);
    return [C + r * Math.sin(a), C - r * Math.cos(a)];
  }

  setDay(samples, terrain) { this.samples = samples; this.terrain = terrain; this.render(); }
  setHeading(h) { if (Math.abs(h - this.heading) < 0.5) return; this.heading = h; this.render(); }
  setCurrent(cur) { this.current = cur; this.render(); }

  render() {
    const p = [];
    p.push(`<defs><radialGradient id="dialSky" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#29508f"/><stop offset="1" stop-color="#14264a"/></radialGradient>
      <filter id="sunGlow" x="-1" y="-1" width="3" height="3"><feGaussianBlur stdDeviation="3"/></filter></defs>`);
    const day = this.current && this.current.alt > 0;
    p.push(`<circle cx="${C}" cy="${C}" r="${R}" fill="${day ? 'url(#dialSky)' : '#0e1830'}" stroke="rgba(255,255,255,.35)" stroke-width="1"/>`);
    // terrain horizon (blocked band)
    if (this.terrain) {
      let d = '';
      for (let az = 0; az <= 360; az += 3) { const [x, y] = this.xy(Math.max(0, this.terrain[az % 360]), az); d += `${az ? 'L' : 'M'}${f1(x)} ${f1(y)}`; }
      d += `ZM${C} ${C - R}A${R} ${R} 0 1 0 ${C} ${C + R}A${R} ${R} 0 1 0 ${C} ${C - R}Z`;
      p.push(`<path d="${d}" fill="rgba(140,105,90,.7)" fill-rule="evenodd"/>`);
    }
    // ticks every 30°, cardinal letters upright
    for (let az = 0; az < 360; az += 30) {
      const [x1, y1] = this.xy(0, az); const a = (az - this.heading) * Math.PI / 180;
      const x2 = C + (R + (az % 90 ? 4 : 7)) * Math.sin(a), y2 = C - (R + (az % 90 ? 4 : 7)) * Math.cos(a);
      p.push(`<line x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}" stroke="rgba(255,255,255,.45)" stroke-width="1.2"/>`);
    }
    for (const [l, az] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
      const a = (az - this.heading) * Math.PI / 180, r = R + 16;
      p.push(`<text x="${f1(C + r * Math.sin(a))}" y="${f1(C - r * Math.cos(a) + 4)}" text-anchor="middle" font-size="11" font-weight="700" fill="${l === 'N' ? '#ff7a6b' : 'rgba(255,255,255,.8)'}">${l}</text>`);
    }
    // day path: daylight solid, night dashed just outside the ring
    const seg = (pts, night) => {
      if (pts.length < 2) return;
      const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${f1(x)} ${f1(y)}`).join('');
      p.push(`<path d="${d}" fill="none" stroke="${night ? 'rgba(150,170,210,.45)' : '#ffc24a'}" stroke-width="${night ? 1.2 : 2.4}"${night ? ' stroke-dasharray="2 3"' : ''} stroke-linecap="round"/>`);
    };
    let pts = [], curNight = null;
    for (const s of this.samples) {
      const n = s.alt < 0, pt = this.xy(s.alt, s.az);
      if (curNight === null) curNight = n;
      if (n !== curNight) { pts.push(pt); seg(pts, curNight); pts = [pt]; curNight = n; } else pts.push(pt);
    }
    seg(pts, curNight);
    // hour dots
    for (const s of this.samples) {
      if (!s.hour || s.alt < 0) continue;
      const [x, y] = this.xy(s.alt, s.az);
      p.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="1.6" fill="#ffe2a8"/>`);
    }
    // sun handle
    if (this.current) {
      const [x, y] = this.xy(this.current.alt, this.current.az);
      const st = this.current.state;
      const col = this.current.alt < 0 ? '#8ea3c8' : st === 'sun' ? '#ffcf4a' : st === 'terrain' ? '#ff7a6b' : st === 'building' ? '#ff9f6b' : '#ffcf4a';
      p.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="11" fill="${col}" opacity=".45" filter="url(#sunGlow)"/>`);
      p.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="7.5" fill="${col}" stroke="#fff" stroke-width="2"/>`);
      p.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="20" fill="transparent"/>`);
      this.label.innerHTML = `<b>${this.current.label}</b><span>${this.current.sub}</span>`;
    }
    this.svg.innerHTML = p.join('');
  }
}
