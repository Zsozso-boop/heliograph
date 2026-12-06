// @ts-check
/**
 * Screen-space precipitation and haze overlay. Intensity comes from the weather
 * model (mm/h of rain, cm/h of snow, visibility); drop positions are animation only.
 */
export class WeatherFX {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    this.rain = 0; this.snow = 0; this.fog = 0; this.windX = 0; this.dark = 0;
    this.drops = [];
    this.running = false;
    this.last = 0;
    this.resize();
    addEventListener('resize', () => this.resize());
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(innerWidth * dpr);
    this.canvas.height = Math.round(innerHeight * dpr);
    this.dpr = dpr;
  }

  /** @param {{rain:number, snow:number, fog:number, windX:number, dark:number}} p */
  set(p) {
    this.rain = p.rain; this.snow = p.snow; this.fog = p.fog; this.windX = p.windX; this.dark = p.dark;
    const target = Math.round(Math.min(700, this.rain * 90 + (this.rain > 0 ? 60 : 0)) + Math.min(350, this.snow * 160 + (this.snow > 0 ? 50 : 0)));
    while (this.drops.length < target) this.drops.push(this.spawn(true));
    if (this.drops.length > target) this.drops.length = target;
    const active = target > 0 || this.fog > 0.02;
    if (active && !this.running) { this.running = true; this.last = performance.now(); requestAnimationFrame((t) => this.frame(t)); }
    if (!active) { this.running = false; this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); }
  }

  spawn(anywhere = false) {
    const W = this.canvas.width, H = this.canvas.height;
    const snowShare = this.snow / (this.snow + this.rain + 1e-9);
    const isSnow = Math.random() < snowShare;
    return {
      x: Math.random() * W * 1.2 - W * 0.1, y: anywhere ? Math.random() * H : -20,
      v: isSnow ? 40 + Math.random() * 50 : 900 + Math.random() * 600,
      len: isSnow ? 0 : 10 + Math.random() * 18,
      r: isSnow ? 1 + Math.random() * 2.2 : 0,
      snow: isSnow, ph: Math.random() * 6.28,
      a: 0.25 + Math.random() * 0.45,
    };
  }

  frame(t) {
    if (!this.running) return;
    const dt = Math.min(0.05, (t - this.last) / 1000); this.last = t;
    const { ctx, canvas } = this; const W = canvas.width, H = canvas.height, d = this.dpr;
    ctx.clearRect(0, 0, W, H);
    if (this.fog > 0.02) {
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, `rgba(190,198,212,${0.55 * this.fog})`);
      g.addColorStop(0.6, `rgba(170,178,192,${0.32 * this.fog})`);
      g.addColorStop(1, `rgba(150,158,172,${0.12 * this.fog})`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
    const slant = this.windX * 0.04;
    ctx.lineCap = 'round';
    for (const p of this.drops) {
      if (p.snow) {
        p.ph += dt * 1.6;
        p.y += p.v * dt * d; p.x += (Math.sin(p.ph) * 18 + this.windX * 6) * dt * d;
        ctx.fillStyle = `rgba(255,255,255,${p.a + 0.2})`;
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r * d, 0, 6.283); ctx.fill();
      } else {
        p.y += p.v * dt * d; p.x += p.v * slant * dt * d;
        ctx.strokeStyle = `rgba(200,215,235,${p.a})`; ctx.lineWidth = 1.1 * d;
        ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.len * slant * d, p.y - p.len * d); ctx.stroke();
      }
      if (p.y > H + 30 || p.x < -60 || p.x > W + 60) Object.assign(p, this.spawn());
    }
    requestAnimationFrame((tt) => this.frame(tt));
  }
}
