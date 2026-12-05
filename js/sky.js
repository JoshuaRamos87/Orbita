/**
 * Interactive Sky-View Polar Radar Renderer (Azimuth / Elevation).
 * Oriented for looking up at the night sky: North top, East LEFT, South bottom, West RIGHT.
 */
import { DEG2RAD, formatMagnitude } from './orbit.js';

const COLORS = {
  bg: '#0B1220',
  radarFill: '#070B14',
  ring: '#1E293B',
  ringHorizon: '#334155',
  spoke: 'rgba(148, 163, 184, 0.12)',
  cardinal: '#94A3B8',
  degLabel: '#475569',
  visibleArc: '#F59E0B',
  daylightArc: '#38BDF8',
  eclipsedArc: '#64748B',
  liveDot: '#10B981',
  tcaMarker: '#F8FAFC',
  eclipseMarker: '#E2E8F0',
  tooltipBg: 'rgba(7, 11, 20, 0.92)',
};

export class PolarSkyRenderer {
  constructor(canvas, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.callbacks = callbacks;

    this.width = 320;
    this.height = 280;
    this.dpr = 1;

    this.state = {
      pass: null,
      liveLook: null,
      timeZone: 'UTC',
      tzAbbr: 'UTC',
      satName: '',
    };

    this._dtfCache = new Map();
    this.hoveredPoint = null;
    this.arcScreenPoints = []; // [{ x, y, pt }]

    this._initEvents();
    this._initResizeObserver();
  }

  update(nextState) {
    Object.assign(this.state, nextState);
    this.render();
  }

  _initResizeObserver() {
    const resize = () => {
      const rect = this.canvas.parentElement?.getBoundingClientRect() || this.canvas.getBoundingClientRect();
      const w = Math.max(220, Math.floor(rect.width));
      const h = Math.max(210, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (w === this.width && h === this.height && dpr === this.dpr) return;
      this.width = w;
      this.height = h;
      this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = `${w}px`;
      this.canvas.style.height = `${h}px`;
      this.render();
    };

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(resize);
      this._ro.observe(this.canvas.parentElement || this.canvas);
    }
    window.addEventListener('resize', resize);
    resize();
  }

  _initEvents() {
    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.arcScreenPoints.length) return;
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;

      let best = null;
      let bestDist = 18;
      for (const item of this.arcScreenPoints) {
        const d = Math.hypot(item.x - px, item.y - py);
        if (d < bestDist) {
          bestDist = d;
          best = item;
        }
      }
      if (best !== this.hoveredPoint) {
        this.hoveredPoint = best;
        this.canvas.style.cursor = best ? 'crosshair' : 'default';
        this.render();
      }
    });

    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoveredPoint) {
        this.hoveredPoint = null;
        this.render();
      }
    });

    this.canvas.addEventListener('click', () => {
      if (this.hoveredPoint?.pt?.timeMs) {
        this.callbacks.onPointSelect?.(this.hoveredPoint.pt.timeMs);
      }
    });
  }

  _project(azDeg, elDeg, cx, cy, R) {
    const elClamped = Math.max(0, Math.min(90, elDeg));
    const r = R * ((90 - elClamped) / 90);
    const azRad = azDeg * DEG2RAD;
    // Sky-view orientation: N top (0°), E LEFT (90°), S bottom (180°), W RIGHT (270°)
    return {
      x: cx - r * Math.sin(azRad),
      y: cy - r * Math.cos(azRad),
    };
  }

  _getTimeParts(ms) {
    const tz = this.state.timeZone || 'UTC';
    let fmt = this._dtfCache.get(tz);
    if (!fmt) {
      try {
        fmt = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        });
      } catch {
        fmt = new Intl.DateTimeFormat('en-US', {
          timeZone: 'UTC',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        });
      }
      this._dtfCache.set(tz, fmt);
    }
    const map = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    return map;
  }

  _formatTime(ms) {
    const map = this._getTimeParts(ms);
    return `${map.hour}:${map.minute}`;
  }

  _formatTimeSec(ms) {
    const map = this._getTimeParts(ms);
    const abbr = this.state.tzAbbr ? ` ${this.state.tzAbbr}` : '';
    return `${map.hour}:${map.minute}:${map.second}${abbr}`;
  }

  render() {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, this.width, this.height);

    const cx = this.width / 2;
    const cy = this.height / 2 + 4;
    const R = Math.max(64, Math.min(this.width, this.height) / 2 - 36);

    // Radar circle background
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.radarFill;
    ctx.fill();

    // 45° azimuth spokes
    ctx.strokeStyle = COLORS.spoke;
    ctx.lineWidth = 1;
    for (let az = 0; az < 360; az += 45) {
      const outer = this._project(az, 0, cx, cy, R);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(outer.x, outer.y);
      ctx.stroke();
    }

    // Concentric elevation rings (0°, 30°, 60°) + zenith crosshair (90°)
    for (const el of [0, 30, 60]) {
      const r = R * ((90 - el) / 90);
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.strokeStyle = el === 0 ? COLORS.ringHorizon : COLORS.ring;
      ctx.lineWidth = el === 0 ? 1.5 : 1;
      ctx.stroke();

      if (el > 0) {
        ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
        ctx.fillStyle = COLORS.degLabel;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${el}°`, cx + 4, cy - r + 9);
      }
    }

    // Zenith center cross
    ctx.strokeStyle = COLORS.ringHorizon;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 5, cy);
    ctx.lineTo(cx + 5, cy);
    ctx.moveTo(cx, cy - 5);
    ctx.lineTo(cx, cy + 5);
    ctx.stroke();

    // Cardinal labels (Sky View: N top, E LEFT, S bottom, W RIGHT)
    ctx.font = '700 11px "Inter", system-ui, sans-serif';
    ctx.fillStyle = COLORS.cardinal;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', cx, cy - R - 14);
    ctx.fillText('S', cx, cy + R + 14);
    ctx.fillText('E', cx - R - 14, cy);
    ctx.fillText('W', cx + R + 14, cy);

    // Subtle sky orientation cue
    ctx.font = '500 9px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.52)';
    ctx.textAlign = 'left';
    ctx.fillText('SKY VIEW · E← →W', 10, 14);

    // Draw selected pass trajectory
    this.arcScreenPoints = [];
    const pass = this.state.pass;
    if (pass?.arc?.length >= 2) {
      this._drawPassArc(ctx, pass, cx, cy, R);
    } else if (!this.state.liveLook || this.state.liveLook.elevationDeg < 0) {
      ctx.font = '500 11px "Inter", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.textAlign = 'center';
      ctx.fillText('Select an upcoming pass to plot trajectory', cx, cy + R * 0.45);
    }

    // Draw live / simulated tracking dot if above horizon
    const live = this.state.liveLook;
    if (live && Number.isFinite(live.elevationDeg) && live.elevationDeg >= 0) {
      const p = this._project(live.azimuthDeg, live.elevationDeg, cx, cy, R);

      // Subtle pulse halo
      ctx.beginPath();
      ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(16, 185, 129, 0.20)';
      ctx.fill();

      ctx.beginPath();
      ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.liveDot;
      ctx.fill();
      ctx.strokeStyle = '#070B14';
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
      ctx.fillStyle = COLORS.liveDot;
      ctx.textAlign = p.x > cx ? 'right' : 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(
        `${live.elevationDeg.toFixed(0)}°`,
        p.x + (p.x > cx ? -9 : 9),
        p.y - 6
      );
    }

    // Hover crosshair & readout
    if (this.hoveredPoint) {
      const hp = this.hoveredPoint;
      ctx.beginPath();
      ctx.arc(hp.x, hp.y, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#F8FAFC';
      ctx.fill();

      const status = hp.pt.visibleAtPoint
        ? 'Visible'
        : hp.pt.sunlit
        ? 'Daylight'
        : 'Eclipsed';
      const magText = Number.isFinite(hp.pt.apparentMag)
        ? ` · Mag ${formatMagnitude(hp.pt.apparentMag)}`
        : '';
      const label = `${this._formatTimeSec(hp.pt.timeMs)} · Az ${hp.pt.azDeg.toFixed(0)}° El ${hp.pt.elDeg.toFixed(0)}° · ${status}${magText}`;
      ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
      const w = ctx.measureText(label).width + 12;
      const bx = Math.max(8, Math.min(this.width - w - 8, hp.x - w / 2));
      const by = Math.max(8, hp.y - 26);

      ctx.fillStyle = COLORS.tooltipBg;
      ctx.beginPath();
      ctx.roundRect(bx, by, w, 19, 4);
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = '#F8FAFC';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 6, by + 10);
    }

    ctx.restore();
  }

  _overlapsAny(box, boxes, pad = 4) {
    for (const b of boxes) {
      if (
        box.x < b.x + b.w + pad &&
        box.x + box.w + pad > b.x &&
        box.y < b.y + b.h + pad &&
        box.y + box.h + pad > b.y
      ) {
        return true;
      }
    }
    return false;
  }

  _drawClampedText(ctx, text, anchorX, anchorY, align, baseline, color, boxes) {
    const w = ctx.measureText(text).width;
    const h = 12;
    let x = anchorX;
    if (align === 'right') x = anchorX - w;
    else if (align === 'center') x = anchorX - w / 2;

    let y = anchorY;
    if (baseline === 'bottom') y = anchorY - h;
    else if (baseline === 'middle') y = anchorY - h / 2;

    x = Math.max(6, Math.min(this.width - w - 6, x));
    y = Math.max(6, Math.min(this.height - h - 6, y));

    const box = { x, y, w, h };
    if (boxes && this._overlapsAny(box, boxes)) return false;

    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(text, x, y);
    if (boxes) boxes.push(box);
    return true;
  }

  _drawPassArc(ctx, pass, cx, cy, R) {
    const arc = pass.arc;
    const screenPts = arc.map((pt) => {
      const pos = this._project(pt.azDeg, pt.elDeg, cx, cy, R);
      return { x: pos.x, y: pos.y, pt };
    });
    this.arcScreenPoints = screenPts;

    // Draw segment-by-segment colored by illumination + observer darkness
    for (let i = 1; i < screenPts.length; i++) {
      const a = screenPts[i - 1];
      const b = screenPts[i];
      const pt = b.pt;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineCap = 'round';

      if (pt.visibleAtPoint) {
        ctx.strokeStyle = COLORS.visibleArc;
        ctx.lineWidth = 2.7;
      } else if (pt.sunlit) {
        ctx.strokeStyle = COLORS.daylightArc;
        ctx.lineWidth = 2.2;
      } else {
        ctx.strokeStyle = COLORS.eclipsedArc;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([4, 4]);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Reserve label bounding boxes so primary labels never collide with minute ticks
    const placedBoxes = [
      { x: 6, y: 4, w: 120, h: 16 }, // SKY VIEW header
    ];

    // Shadow Entry / Exit markers
    for (const evt of pass.eclipseEvents || []) {
      const p = this._project(evt.azDeg, evt.elDeg, cx, cy, R);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = evt.type === 'enter' ? COLORS.eclipsedArc : COLORS.visibleArc;
      ctx.strokeStyle = '#070B14';
      ctx.lineWidth = 1.2;
      ctx.fillRect(-4, -4, 8, 8);
      ctx.strokeRect(-4, -4, 8, 8);
      ctx.restore();
    }

    // TCA peak marker (highest priority label)
    const tcaPt = screenPts.reduce((best, p) => (p.pt.elDeg > best.pt.elDeg ? p : best), screenPts[0]);
    ctx.beginPath();
    ctx.arc(tcaPt.x, tcaPt.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = tcaPt.pt.visibleAtPoint ? COLORS.visibleArc : COLORS.tcaMarker;
    ctx.fill();
    ctx.strokeStyle = '#070B14';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.font = '700 10px "JetBrains Mono", ui-monospace, monospace';
    this._drawClampedText(
      ctx,
      `TCA ${tcaPt.pt.elDeg.toFixed(0)}°`,
      tcaPt.x + (tcaPt.x > cx ? -8 : 8),
      tcaPt.y - 6,
      tcaPt.x > cx ? 'right' : 'left',
      'bottom',
      tcaPt.pt.visibleAtPoint ? COLORS.visibleArc : COLORS.tcaMarker,
      placedBoxes
    );

    // AOS / LOS markers (always clamped inside canvas bounds)
    const aos = screenPts[0];
    const los = screenPts[screenPts.length - 1];
    this._drawEndpointLabel(ctx, aos.x, aos.y, `AOS ${this._formatTime(pass.aosMs)}`, cx, cy, '#38BDF8', placedBoxes);
    this._drawEndpointLabel(ctx, los.x, los.y, `LOS ${this._formatTime(pass.losMs)}`, cx, cy, '#94A3B8', placedBoxes);

    // Minute timestamp ticks along pass arc (only draw labels that do not overlap existing labels)
    let lastTickMs = -Infinity;
    const minSpacingMs = pass.durationSec > 900 ? 180_000 : 60_000;

    for (let i = 1; i < screenPts.length - 1; i++) {
      const sp = screenPts[i];
      if (sp.pt.timeMs - lastTickMs < minSpacingMs) continue;
      lastTickMs = sp.pt.timeMs;

      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 2, 0, Math.PI * 2);
      ctx.fillStyle = sp.pt.visibleAtPoint ? COLORS.visibleArc : '#CBD5E1';
      ctx.fill();

      ctx.font = '500 9px "JetBrains Mono", ui-monospace, monospace';
      this._drawClampedText(
        ctx,
        this._formatTime(sp.pt.timeMs),
        sp.x + (sp.x > cx ? -7 : 7),
        sp.y,
        sp.x > cx ? 'right' : 'left',
        'middle',
        'rgba(226, 232, 240, 0.78)',
        placedBoxes
      );
    }
  }

  _drawEndpointLabel(ctx, x, y, text, cx, cy, color, placedBoxes) {
    ctx.beginPath();
    ctx.arc(x, y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    const dx = x - cx;
    const dy = y - cy;
    // Anchor labels inward toward radar center so they stay inside the circle and clear N/E/S/W
    const align = dx > 20 ? 'right' : dx < -20 ? 'left' : 'center';
    const anchorX = dx > 20 ? x - 7 : dx < -20 ? x + 7 : x;
    const baseline = dy > 20 ? 'bottom' : dy < -20 ? 'top' : 'middle';
    const anchorY = dy > 20 ? y - 7 : dy < -20 ? y + 7 : y;

    ctx.font = '600 9px "JetBrains Mono", ui-monospace, monospace';
    const w = ctx.measureText(text).width;
    const h = 12;
    const lx = Math.max(
      6,
      Math.min(
        this.width - w - 6,
        align === 'right' ? anchorX - w : align === 'center' ? anchorX - w / 2 : anchorX
      )
    );
    const baseLy = Math.max(
      6,
      Math.min(
        this.height - h - 6,
        baseline === 'bottom' ? anchorY - h : baseline === 'middle' ? anchorY - h / 2 : anchorY
      )
    );

    let ly = baseLy;
    if (this._overlapsAny({ x: lx, y: baseLy, w, h }, placedBoxes, 2)) {
      for (const offset of [-14, 14, -26, 26]) {
        const candY = Math.max(6, Math.min(this.height - h - 6, baseLy + offset));
        if (!this._overlapsAny({ x: lx, y: candY, w, h }, placedBoxes, 2)) {
          ly = candY;
          break;
        }
      }
    }

    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(text, lx, ly);
    placedBoxes.push({ x: lx, y: ly, w, h });
  }
}
