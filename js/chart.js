// Small time chart on canvas (1–2 series) with a crosshair shared across all charts.

const charts = new Set();
let hoverT = null;

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const SERIES_VARS = ['--series-1', '--series-2'];

export class LineChart {
  /**
   * @param container element to append to
   * @param opts.series names of series (1 or 2). With 2 a legend is shown.
   * @param opts.windowSec visible time span; points older than this are dropped
   * @param opts.labels [left, right] x-axis labels (default: −Ns / now)
   * @param opts.keepAll keep every point (review mode) instead of trimming to the window
   */
  constructor(container, {
    title, unit, format = (v) => v.toFixed(1), min, max, zero = false, windowSec = 60,
    series = [''], labels = null, keepAll = false,
  }) {
    Object.assign(this, { title, unit, format, min, max, zero, windowSec, labels, keepAll });
    this.markers = []; // [{ t, label }] symptom markers
    this.series = series.map((name, i) => ({ name, color: SERIES_VARS[i] ?? SERIES_VARS[0], points: [] }));
    this.el = document.createElement('figure');
    this.el.className = 'chart';
    this.el.innerHTML = `
      <figcaption><span class="chart-title"></span><span class="chart-value">–</span></figcaption>
      <div class="chart-legend" hidden></div>
      <div class="chart-plot"><canvas></canvas><div class="chart-tip" hidden></div></div>`;
    this.el.querySelector('.chart-title').textContent = `${title}${unit ? ` (${unit})` : ''}`;
    if (this.series.length > 1) {
      const legend = this.el.querySelector('.chart-legend');
      legend.hidden = false;
      for (const s of this.series) {
        const item = document.createElement('span');
        item.innerHTML = '<i></i>';
        item.querySelector('i').style.background = `var(${s.color})`;
        item.append(s.name);
        legend.appendChild(item);
      }
    }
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

  /** Add a symptom marker (time in the chart's own seconds) to every live (non-review) chart. */
  static markAll(t, label = '') { for (const c of charts) if (!c.keepAll) c.markers.push({ t, label }); LineChart.redrawAll(); }

  /** Back-compat: single-series charts read/write points directly. */
  get points() { return this.series[0].points; }

  destroy() { this.ro.disconnect(); charts.delete(this); this.el.remove(); }

  push(t, v, i = 0) {
    const s = this.series[i];
    if (!s || !Number.isFinite(v)) return;
    s.points.push([t, v]);
    if (!this.keepAll) {
      const cutoff = t - this.windowSec;
      while (s.points.length && s.points[0][0] < cutoff) s.points.shift();
    }
    const u = this.unit ? ` ${this.unit}` : '';
    this.valueEl.textContent = this.series
      .map((x) => (x.points.length ? this.format(x.points[x.points.length - 1][1]) : '–'))
      .join(' / ') + u;
  }

  clear() { for (const s of this.series) s.points = []; this.markers = []; this.valueEl.textContent = '–'; this.draw(); }

  _tMax() {
    let t = -Infinity;
    for (const s of this.series) if (s.points.length) t = Math.max(t, s.points[s.points.length - 1][0]);
    return Number.isFinite(t) ? t : this.windowSec;
  }

  _layout() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const pad = { l: 44, r: 8, t: 6, b: 18 };
    const tMax = this.keepAll ? this.windowSec : this._tMax();
    const tMin = tMax - this.windowSec;
    let lo = this.min ?? Infinity;
    let hi = this.max ?? -Infinity;
    for (const s of this.series) {
      for (const [, v] of s.points) { if (this.min == null) lo = Math.min(lo, v); if (this.max == null) hi = Math.max(hi, v); }
    }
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
    hoverT = { t: L.tMin + Math.max(0, Math.min(1, frac)) * this.windowSec, frac: Math.max(0, Math.min(1, frac)), keepAll: this.keepAll };
    LineChart.redrawAll();
  }

  _nearest(points, t) {
    // points are time-ordered: binary search
    let lo = 0; let hi = points.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid][0] < t) lo = mid; else hi = mid; }
    return Math.abs(points[lo][0] - t) <= Math.abs(points[hi][0] - t) ? points[lo] : points[hi];
  }

  draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(h * dpr);
    }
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
    const [left, right] = this.labels ?? [`−${this.windowSec}s`, 'now'];
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(left, L.pad.l, h - 4);
    ctx.textAlign = 'right';
    ctx.fillText(right, w - L.pad.r, h - 4);

    // Series (decimated to ~2 points per pixel for long files)
    for (const s of this.series) {
      if (s.points.length < 2) continue;
      const step = Math.max(1, Math.floor(s.points.length / (w * 2)));
      ctx.strokeStyle = css(s.color);
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < s.points.length; i += step) {
        const [t, v] = s.points[i];
        if (i === 0) ctx.moveTo(L.x(t), L.y(v)); else ctx.lineTo(L.x(t), L.y(v));
      }
      ctx.stroke();
    }

    // Symptom markers: dashed vertical line + small flag.
    if (this.markers.length) {
      ctx.save();
      ctx.strokeStyle = css('--warning');
      ctx.fillStyle = css('--warning');
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      for (const m of this.markers) {
        if (m.t < L.tMin || m.t > L.tMax + 0.5) continue;
        const mx = Math.round(L.x(m.t)) + 0.5;
        ctx.beginPath(); ctx.moveTo(mx, L.pad.t); ctx.lineTo(mx, h - L.pad.b); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(mx, L.pad.t); ctx.lineTo(mx + 7, L.pad.t + 4); ctx.lineTo(mx, L.pad.t + 8); ctx.fill();
      }
      ctx.restore();
    }

    // Crosshair + tooltip. Live charts share absolute time; review charts share the fraction across.
    const any = this.series.some((s) => s.points.length);
    if (hoverT != null && any && hoverT.keepAll === this.keepAll) {
      const t = this.keepAll ? L.tMin + hoverT.frac * this.windowSec : hoverT.t;
      const px = L.x(t);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, L.pad.t); ctx.lineTo(px, h - L.pad.b); ctx.stroke();
      const parts = [];
      for (const s of this.series) {
        if (!s.points.length) continue;
        const [pt, pv] = this._nearest(s.points, t);
        ctx.fillStyle = css(s.color);
        ctx.strokeStyle = css('--surface-1');
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(L.x(pt), L.y(pv), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        parts.push(`${s.name ? `${s.name} ` : ''}${this.format(pv)}`);
      }
      const when = this.keepAll ? `${t.toFixed(1)}s` : `${(t - L.tMax).toFixed(1)}s`;
      this.tip.hidden = false;
      this.tip.textContent = `${parts.join(' · ')} ${this.unit} · ${when}`;
      this.tip.style.left = `${Math.max(0, Math.min(px + 8, w - this.tip.offsetWidth - 2))}px`;
      this.tip.style.top = '4px';
    } else {
      this.tip.hidden = true;
    }
  }
}
