// Small single-series time chart on canvas with a crosshair shared across all charts.

const charts = new Set();
let hoverT = null;

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export class LineChart {
  constructor(container, { title, unit, format = (v) => v.toFixed(1), min, max, zero = false, windowSec = 60 }) {
    Object.assign(this, { title, unit, format, min, max, zero, windowSec });
    this.points = [];
    this.el = document.createElement('figure');
    this.el.className = 'chart';
    this.el.innerHTML = `
      <figcaption><span class="chart-title"></span><span class="chart-value">–</span></figcaption>
      <div class="chart-plot"><canvas></canvas><div class="chart-tip" hidden></div></div>`;
    this.el.querySelector('.chart-title').textContent = `${title}${unit ? ` (${unit})` : ''}`;
    this.valueEl = this.el.querySelector('.chart-value');
    this.canvas = this.el.querySelector('canvas');
    this.tip = this.el.querySelector('.chart-tip');
    container.appendChild(this.el);
    this.canvas.addEventListener('pointermove', (e) => this._hover(e));
    this.canvas.addEventListener('pointerleave', () => { hoverT = null; LineChart.redrawAll(); });
    charts.add(this);
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(this.canvas);
  }

  static redrawAll() { for (const c of charts) c.draw(); }

  destroy() { this.ro.disconnect(); charts.delete(this); this.el.remove(); }

  push(t, v) {
    this.points.push([t, v]);
    const cutoff = t - this.windowSec;
    while (this.points.length && this.points[0][0] < cutoff) this.points.shift();
    this.valueEl.textContent = `${this.format(v)}${this.unit ? ` ${this.unit}` : ''}`;
  }

  clear() { this.points = []; this.valueEl.textContent = '–'; this.draw(); }

  _layout() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const pad = { l: 44, r: 8, t: 6, b: 18 };
    const tMax = this.points.length ? this.points[this.points.length - 1][0] : this.windowSec;
    const tMin = tMax - this.windowSec;
    let lo = this.min ?? Infinity;
    let hi = this.max ?? -Infinity;
    for (const [, v] of this.points) { if (this.min == null) lo = Math.min(lo, v); if (this.max == null) hi = Math.max(hi, v); }
    if (!isFinite(lo) || !isFinite(hi)) { lo = 0; hi = 1; }
    if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
    const span = hi - lo;
    if (this.min == null) lo -= span * 0.08;
    if (this.max == null) hi += span * 0.08;
    const x = (t) => pad.l + ((t - tMin) / this.windowSec) * (w - pad.l - pad.r);
    const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (h - pad.t - pad.b);
    return { w, h, pad, tMin, tMax, lo, hi, x, y };
  }

  _hover(e) {
    const r = this.canvas.getBoundingClientRect();
    const L = this._layout();
    const frac = (e.clientX - r.left - L.pad.l) / (L.w - L.pad.l - L.pad.r);
    hoverT = L.tMin + Math.max(0, Math.min(1, frac)) * this.windowSec;
    LineChart.redrawAll();
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return;
    if (this.canvas.width !== Math.round(w * dpr)) { this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr); }
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const L = this._layout();
    const grid = css('--grid');
    const muted = css('--text-secondary');

    // Recessive grid + y labels (3 ticks)
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 2; i++) {
      const v = L.lo + ((L.hi - L.lo) * i) / 2;
      const yy = Math.round(L.y(v)) + 0.5;
      ctx.strokeStyle = grid;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L.pad.l, yy); ctx.lineTo(w - L.pad.r, yy); ctx.stroke();
      ctx.fillText(this.format(v), L.pad.l - 6, yy);
    }
    if (this.zero && L.lo < 0 && L.hi > 0) {
      ctx.strokeStyle = muted;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(L.pad.l, L.y(0)); ctx.lineTo(w - L.pad.r, L.y(0)); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(`−${this.windowSec}s`, L.pad.l, h - 4);
    ctx.textAlign = 'right';
    ctx.fillText('now', w - L.pad.r, h - 4);

    // Series
    if (this.points.length > 1) {
      ctx.strokeStyle = css('--series-1');
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      this.points.forEach(([t, v], i) => (i ? ctx.lineTo(L.x(t), L.y(v)) : ctx.moveTo(L.x(t), L.y(v))));
      ctx.stroke();
    }

    // Crosshair + tooltip
    if (hoverT != null && this.points.length) {
      let best = this.points[0];
      for (const p of this.points) if (Math.abs(p[0] - hoverT) < Math.abs(best[0] - hoverT)) best = p;
      const px = L.x(best[0]);
      const py = L.y(best[1]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, L.pad.t); ctx.lineTo(px, h - L.pad.b); ctx.stroke();
      ctx.fillStyle = css('--series-1');
      ctx.strokeStyle = css('--surface-1');
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(px, py, 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      this.tip.hidden = false;
      this.tip.textContent = `${this.format(best[1])} ${this.unit} · ${(best[0] - L.tMax).toFixed(1)}s`;
      this.tip.style.left = `${Math.min(px + 8, w - 120)}px`;
      this.tip.style.top = '4px';
    } else {
      this.tip.hidden = true;
    }
  }
}
