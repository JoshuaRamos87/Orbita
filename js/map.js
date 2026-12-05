/**
 * Interactive Vector World Map Renderer (2D Equirectangular + 3D Orthographic Globe).
 * Renders Natural Earth 110m landmasses, borders, solar terminator, geodesic horizon
 * footprint, antimeridian-safe ground tracks, observer marker, and live satellites.
 */
import { DEG2RAD, RAD2DEG, wrapLonDeg } from './orbit.js';

const COLORS = {
  bg: '#070B14',
  oceanGlobe: '#08101E',
  graticule: 'rgba(148, 163, 184, 0.08)',
  graticuleStrong: 'rgba(148, 163, 184, 0.16)',
  land: '#111C2E',
  landStroke: '#263B59',
  border: 'rgba(56, 82, 118, 0.45)',
  nightFill: 'rgba(2, 5, 12, 0.56)',
  terminatorStroke: 'rgba(245, 158, 11, 0.30)',
  footprintFill: 'rgba(56, 189, 248, 0.09)',
  footprintStroke: 'rgba(56, 189, 248, 0.58)',
  trackPast: 'rgba(56, 189, 248, 0.36)',
  trackFuture: '#38BDF8',
  observer: '#10B981',
  satDefault: '#94A3B8',
  satSunlit: '#F59E0B',
  satEclipsed: '#64748B',
  satSelected: '#38BDF8',
  globeRim: 'rgba(56, 189, 248, 0.25)',
  labelBg: 'rgba(7, 11, 20, 0.85)',
  labelText: '#E2E8F0',
};

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function latLonToVec3(latDeg, lonDeg) {
  const lat = latDeg * DEG2RAD;
  const lon = lonDeg * DEG2RAD;
  const cosLat = Math.cos(lat);
  return {
    x: cosLat * Math.cos(lon),
    y: cosLat * Math.sin(lon),
    z: Math.sin(lat),
  };
}

function rotateToView(v, centerLatRad, centerLonRad) {
  // Rotate world ECEF vector into camera frame where +Z points toward viewer, +X right, +Y up
  const cosLon = Math.cos(centerLonRad);
  const sinLon = Math.sin(centerLonRad);
  const cosLat = Math.cos(centerLatRad);
  const sinLat = Math.sin(centerLatRad);

  // Rotate around Z by -centerLon: x1 = forward along centerLon, y1 = east (screen right)
  const x1 = v.x * cosLon + v.y * sinLon;
  const y1 = -v.x * sinLon + v.y * cosLon;
  const z1 = v.z;

  // Tilt by centerLat so +Z_cam points at (centerLat, centerLon)
  const xCam = y1;
  const yCam = z1 * cosLat - x1 * sinLat;
  const zCam = x1 * cosLat + z1 * sinLat;

  return { x: xCam, y: yCam, z: zCam };
}

export class WorldMapRenderer {
  constructor(canvas, topology, callbacks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.topology = topology;
    this.callbacks = callbacks;

    this.width = 800;
    this.height = 450;
    this.dpr = 1;

    this.projection = '2d'; // '2d' | 'globe'

    // 2D pan/zoom state
    this.zoom2d = 1;
    this.centerLon2d = 0;
    this.centerLat2d = 0;

    // 3D globe camera state
    this.globeLon = -95;
    this.globeLat = 28;
    this.globeZoom = 1;

    this.state = {
      satellites: [],
      selectedSatId: null,
      groundTrack: null,
      footprint: null,
      terminator: null,
      observer: null,
    };

    this.hoveredSatId = null;
    this.screenPositions = []; // [{ satId, x, y, name }]
    this.activePointers = new Map();
    this.downPoint = null;
    this.dragMoved = false;
    this.prevPinchDist = null;
    this.prevPinchMid = null;

    this._initEvents();
    this._initResizeObserver();
  }

  setProjection(proj) {
    this.projection = proj === 'globe' ? 'globe' : '2d';
    this.render();
  }

  resetView() {
    if (this.projection === '2d') {
      this.zoom2d = 1;
      this.centerLon2d = 0;
      this.centerLat2d = 0;
    } else {
      this.globeZoom = 1;
      if (this.state.observer) {
        this.globeLon = this.state.observer.lon;
        this.globeLat = clamp(this.state.observer.lat, -80, 80);
      } else {
        this.globeLon = -95;
        this.globeLat = 28;
      }
    }
    this.render();
  }

  centerOn(latDeg, lonDeg) {
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) return;
    if (this.projection === 'globe') {
      this.globeLon = lonDeg;
      this.globeLat = clamp(latDeg, -85, 85);
    } else if (this.zoom2d > 1) {
      this.centerLon2d = lonDeg;
      this.centerLat2d = latDeg;
      this._clamp2dPan();
    }
    this.render();
  }

  adjustZoom(factor) {
    if (this.projection === '2d') {
      this.zoom2d = clamp(this.zoom2d * factor, 1, 8);
      this._clamp2dPan();
    } else {
      this.globeZoom = clamp(this.globeZoom * factor, 0.85, 4);
    }
    this.render();
  }

  update(nextState) {
    Object.assign(this.state, nextState);
    this.render();
  }

  _initResizeObserver() {
    const resize = () => {
      const rect = this.canvas.parentElement?.getBoundingClientRect() || this.canvas.getBoundingClientRect();
      const w = Math.max(240, Math.floor(rect.width));
      const h = Math.max(200, Math.floor(rect.height));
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

  _applyDragDelta(dx, dy) {
    if (this.projection === '2d') {
      const { scale } = this._get2dTransform();
      this.centerLon2d -= dx / scale;
      this.centerLat2d += dy / scale;
      this._clamp2dPan();
    } else {
      const radiusPx = Math.max(80, Math.min(this.width, this.height) * 0.43 * this.globeZoom);
      const sens = (RAD2DEG / radiusPx) * 1.15;
      this.globeLon = wrapLonDeg(this.globeLon - dx * sens);
      this.globeLat = clamp(this.globeLat + dy * sens, -85, 85);
    }
  }

  _initEvents() {
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      try {
        this.canvas.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size === 1) {
        this.dragMoved = false;
        this.downPoint = { x: e.clientX, y: e.clientY };
        this.prevPinchDist = null;
        this.prevPinchMid = null;
      } else if (this.activePointers.size === 2) {
        this.dragMoved = true;
        const pts = [...this.activePointers.values()];
        this.prevPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.prevPinchMid = {
          x: (pts[0].x + pts[1].x) * 0.5,
          y: (pts[0].y + pts[1].y) * 0.5,
        };
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;

      if (this.activePointers.has(e.pointerId)) {
        e.preventDefault();
        const prev = this.activePointers.get(e.pointerId);
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (this.activePointers.size === 1) {
          const dx = e.clientX - prev.x;
          const dy = e.clientY - prev.y;
          const moveThreshold = e.pointerType === 'touch' ? 8 : 3;
          if (
            this.downPoint &&
            Math.hypot(e.clientX - this.downPoint.x, e.clientY - this.downPoint.y) > moveThreshold
          ) {
            this.dragMoved = true;
          }
          if (dx !== 0 || dy !== 0) {
            this._applyDragDelta(dx, dy);
            this.render();
          }
          return;
        }

        if (this.activePointers.size >= 2) {
          this.dragMoved = true;
          const pts = [...this.activePointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          const mid = {
            x: (pts[0].x + pts[1].x) * 0.5,
            y: (pts[0].y + pts[1].y) * 0.5,
          };

          if (this.prevPinchMid) {
            const dx = mid.x - this.prevPinchMid.x;
            const dy = mid.y - this.prevPinchMid.y;
            if (dx !== 0 || dy !== 0) {
              this._applyDragDelta(dx, dy);
            }
          }
          if (this.prevPinchDist > 10 && dist > 10) {
            const factor = dist / this.prevPinchDist;
            if (this.projection === '2d') {
              this.zoom2d = clamp(this.zoom2d * factor, 1, 8);
              this._clamp2dPan();
            } else {
              this.globeZoom = clamp(this.globeZoom * factor, 0.85, 4);
            }
          }
          this.prevPinchDist = dist;
          this.prevPinchMid = mid;
          this.render();
          return;
        }
      }

      if (e.pointerType !== 'touch') {
        const hit = this.getSatelliteAtPoint(px, py);
        const nextHover = hit ? hit.satId : null;
        this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        if (nextHover !== this.hoveredSatId) {
          this.hoveredSatId = nextHover;
          this.render();
        }
        this.callbacks.onHover?.(hit, px, py);
      }
    });

    const endDrag = (e, isCancel = false) => {
      try {
        if (this.canvas.hasPointerCapture?.(e.pointerId)) {
          this.canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
      if (!this.activePointers.has(e.pointerId)) return;
      this.activePointers.delete(e.pointerId);

      if (this.activePointers.size < 2) {
        this.prevPinchDist = null;
        this.prevPinchMid = null;
      }

      if (!isCancel && !this.dragMoved && this.activePointers.size === 0) {
        const rect = this.canvas.getBoundingClientRect();
        const px = e.clientX - rect.left;
        const py = e.clientY - rect.top;
        const hitRadius = e.pointerType === 'touch' ? 24 : 14;
        const hit = this.getSatelliteAtPoint(px, py, hitRadius);
        if (hit) {
          this.callbacks.onSelect?.(hit.satId);
        }
      }
      if (this.activePointers.size === 0) {
        this.downPoint = null;
      }
    };

    this.canvas.addEventListener('pointerup', (e) => endDrag(e, false));
    this.canvas.addEventListener('pointercancel', (e) => endDrag(e, true));
    this.canvas.addEventListener('lostpointercapture', (e) => endDrag(e, true));
    window.addEventListener('blur', () => {
      this.activePointers.clear();
      this.downPoint = null;
      this.prevPinchDist = null;
      this.prevPinchMid = null;
    });
    this.canvas.addEventListener('pointerleave', () => {
      if (this.hoveredSatId !== null) {
        this.hoveredSatId = null;
        this.render();
      }
      this.callbacks.onHover?.(null);
    });

    // iOS Safari safeguard against page rubber-band/scroll hijacking during canvas drag
    this.canvas.addEventListener(
      'touchmove',
      (e) => {
        e.preventDefault();
      },
      { passive: false }
    );

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        this.adjustZoom(factor);
      },
      { passive: false }
    );

    this.canvas.addEventListener('dblclick', () => {
      this.resetView();
    });
  }

  getSatelliteAtPoint(px, py, radius = 14) {
    let best = null;
    let bestDist = radius;
    for (const item of this.screenPositions) {
      const d = Math.hypot(item.x - px, item.y - py);
      if (d <= bestDist) {
        bestDist = d;
        best = item;
      }
    }
    return best;
  }

  _get2dTransform() {
    const pad = 12;
    const availW = Math.max(100, this.width - pad * 2);
    const availH = Math.max(80, this.height - pad * 2);
    const baseScale = Math.min(availW / 360, availH / 180);
    const scale = baseScale * this.zoom2d;
    return {
      scale,
      cx: this.width / 2,
      cy: this.height / 2,
    };
  }

  _clamp2dPan() {
    if (this.zoom2d <= 1) {
      this.centerLon2d = 0;
      this.centerLat2d = 0;
      return;
    }
    const maxLonShift = 180 * (1 - 1 / this.zoom2d);
    const maxLatShift = 90 * (1 - 1 / this.zoom2d);
    this.centerLon2d = clamp(this.centerLon2d, -maxLonShift, maxLonShift);
    this.centerLat2d = clamp(this.centerLat2d, -maxLatShift, maxLatShift);
  }

  _project2d(lonDeg, latDeg, tf) {
    return {
      x: tf.cx + (lonDeg - this.centerLon2d) * tf.scale,
      y: tf.cy - (latDeg - this.centerLat2d) * tf.scale,
    };
  }

  render() {
    const ctx = this.ctx;
    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, this.width, this.height);

    this.screenPositions = [];

    if (this.projection === 'globe') {
      this._renderGlobe(ctx);
    } else {
      this._render2d(ctx);
    }

    ctx.restore();
  }

  _render2d(ctx) {
    const tf = this._get2dTransform();
    const topLeft = this._project2d(-180, 90, tf);
    const botRight = this._project2d(180, -90, tf);
    const worldX = topLeft.x;
    const worldY = topLeft.y;
    const worldW = botRight.x - topLeft.x;
    const worldH = botRight.y - topLeft.y;

    // Frame clip for seamless antimeridian wrapped islands & overlays
    ctx.save();
    ctx.beginPath();
    ctx.rect(worldX, worldY, worldW, worldH);
    ctx.clip();

    // Subtle ocean frame fill
    ctx.fillStyle = COLORS.oceanGlobe;
    ctx.fillRect(worldX, worldY, worldW, worldH);

    // 1. Graticule
    ctx.lineWidth = 1;
    for (let lon = -150; lon <= 150; lon += 30) {
      const p1 = this._project2d(lon, 90, tf);
      const p2 = this._project2d(lon, -90, tf);
      ctx.strokeStyle = lon === 0 ? COLORS.graticuleStrong : COLORS.graticule;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      const p1 = this._project2d(-180, lat, tf);
      const p2 = this._project2d(180, lat, tf);
      ctx.strokeStyle = lat === 0 ? COLORS.graticuleStrong : COLORS.graticule;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
    }

    // 2. Natural Earth Landmasses & Country Borders
    if (this.topology) {
      ctx.fillStyle = COLORS.land;
      ctx.strokeStyle = COLORS.landStroke;
      ctx.lineWidth = 0.85;
      for (const ring of this.topology.landRings) {
        this._draw2dRing(ctx, ring, tf, true, true);
      }

      ctx.strokeStyle = COLORS.border;
      ctx.lineWidth = 0.6;
      for (const ring of this.topology.countryRings) {
        if (!ring.isPolarSouth) {
          this._draw2dRing(ctx, ring, tf, false, true);
        }
      }
    }

    // 3. Solar Terminator Night Shadow
    if (this.state.terminator) {
      const term = this.state.terminator;
      ctx.beginPath();
      for (let i = 0; i < term.points.length; i++) {
        const pt = this._project2d(term.points[i].lon, term.points[i].lat, tf);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      const pEastPole = this._project2d(180, term.nightPoleLat, tf);
      const pWestPole = this._project2d(-180, term.nightPoleLat, tf);
      ctx.lineTo(pEastPole.x, pEastPole.y);
      ctx.lineTo(pWestPole.x, pWestPole.y);
      ctx.closePath();
      ctx.fillStyle = COLORS.nightFill;
      ctx.fill();

      // Twilight contour line
      ctx.beginPath();
      for (let i = 0; i < term.points.length; i++) {
        const pt = this._project2d(term.points[i].lon, term.points[i].lat, tf);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.strokeStyle = COLORS.terminatorStroke;
      ctx.lineWidth = 1.25;
      ctx.stroke();

      // Sub-solar marker
      const sunPt = this._project2d(term.subSolarLonDeg, term.subSolarLatDeg, tf);
      ctx.beginPath();
      ctx.arc(sunPt.x, sunPt.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.75)';
      ctx.fill();
    }

    // 4. Geodesic Horizon Footprint
    if (this.state.footprint) {
      this._draw2dFootprint(ctx, this.state.footprint, tf);
    }

    // 5. Antimeridian-Safe Ground Track
    if (this.state.groundTrack) {
      this._draw2dTrackSegments(ctx, this.state.groundTrack.pastSegments, tf, COLORS.trackPast, [5, 5], 1.4);
      this._draw2dTrackSegments(ctx, this.state.groundTrack.futureSegments, tf, COLORS.trackFuture, [], 1.9);
    }

    // 6. Observer Marker
    if (this.state.observer) {
      const obs = this._project2d(this.state.observer.lon, this.state.observer.lat, tf);
      this._drawObserverMarker(ctx, obs.x, obs.y);
    }

    // 7. Live Satellite Markers
    for (const satState of this.state.satellites) {
      if (!satState.propagated) continue;
      const p = this._project2d(satState.propagated.lonDeg, satState.propagated.latDeg, tf);
      this._drawSatMarker(ctx, satState, p.x, p.y);
    }

    ctx.restore();

    // Subtle crisp map border
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.strokeRect(worldX + 0.5, worldY + 0.5, worldW - 1, worldH - 1);
  }

  _draw2dRing(ctx, ring, tf, doFill, doStroke) {
    if (ring.isPolarSouth) {
      const pts = ring.points;
      const end = pts.length - 1; // skip closing jump +180 -> -180
      if (doFill) {
        ctx.beginPath();
        for (let i = 0; i < end; i++) {
          const p = this._project2d(pts[i].lon, pts[i].lat, tf);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        const se = this._project2d(180, -90, tf);
        const sw = this._project2d(-180, -90, tf);
        ctx.lineTo(se.x, se.y);
        ctx.lineTo(sw.x, sw.y);
        ctx.closePath();
        ctx.fill();
      }
      if (doStroke) {
        ctx.beginPath();
        for (let i = 0; i < end; i++) {
          const p = this._project2d(pts[i].lon, pts[i].lat, tf);
          if (i === 0) ctx.moveTo(p.x, p.y);
          else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      return;
    }

    const offsets = ring.wrapsAntimeridian ? [-360, 0, 360] : [0];
    for (const offset of offsets) {
      if (ring.maxLon + offset < -180 || ring.minLon + offset > 180) continue;
      ctx.beginPath();
      const pts = ring.unwrappedPoints;
      for (let i = 0; i < pts.length; i++) {
        const p = this._project2d(pts[i].lon + offset, pts[i].lat, tf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      if (doFill && !ring.isHole) ctx.fill();
      if (doStroke) ctx.stroke();
    }
  }

  _draw2dFootprint(ctx, fp, tf) {
    if (fp.isPolarCap) {
      const pts = fp.points;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = this._project2d(pts[i].lon, pts[i].lat, tf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      const pEast = this._project2d(180, fp.poleLat, tf);
      const pWest = this._project2d(-180, fp.poleLat, tf);
      ctx.lineTo(pEast.x, pEast.y);
      ctx.lineTo(pWest.x, pWest.y);
      ctx.closePath();
      ctx.fillStyle = COLORS.footprintFill;
      ctx.fill();

      // Stroke only the horizon boundary (without polar closure rectangle)
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = this._project2d(pts[i].lon, pts[i].lat, tf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = COLORS.footprintStroke;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      return;
    }

    const pts = fp.unwrappedPoints;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (const p of pts) {
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }

    for (const offset of [-360, 0, 360]) {
      if (maxLon + offset < -180 || minLon + offset > 180) continue;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const p = this._project2d(pts[i].lon + offset, pts[i].lat, tf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      ctx.fillStyle = COLORS.footprintFill;
      ctx.fill();
      ctx.strokeStyle = COLORS.footprintStroke;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }
  }

  _draw2dTrackSegments(ctx, segments, tf, color, dash, width) {
    if (!segments?.length) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const seg of segments) {
      if (seg.length < 2) continue;
      ctx.beginPath();
      for (let i = 0; i < seg.length; i++) {
        const p = this._project2d(seg[i].lon, seg[i].lat, tf);
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _renderGlobe(ctx) {
    const cx = this.width / 2;
    const cy = this.height / 2;
    const R = Math.min(this.width, this.height) * 0.43 * this.globeZoom;
    const cLatRad = this.globeLat * DEG2RAD;
    const cLonRad = this.globeLon * DEG2RAD;

    const projVec = (vec) => rotateToView(vec, cLatRad, cLonRad);
    const proj = (lat, lon) => projVec(latLonToVec3(lat, lon));

    // Globe sphere backdrop
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.oceanGlobe;
    ctx.fill();
    ctx.clip();

    // 1. Graticule on visible hemisphere
    ctx.strokeStyle = COLORS.graticule;
    ctx.lineWidth = 1;
    for (let lon = -150; lon <= 180; lon += 30) {
      this._strokeGlobeCurve(
        ctx,
        Array.from({ length: 61 }, (_, i) => proj(-90 + i * 3, lon)),
        cx,
        cy,
        R
      );
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      this._strokeGlobeCurve(
        ctx,
        Array.from({ length: 73 }, (_, i) => proj(lat, -180 + i * 5)),
        cx,
        cy,
        R
      );
    }

    // 2. Landmasses & Country Borders
    if (this.topology) {
      const southPoleCam = proj(-90, 0);
      ctx.fillStyle = COLORS.land;
      ctx.strokeStyle = COLORS.landStroke;
      ctx.lineWidth = 0.85;
      for (const ring of this.topology.landRings) {
        const pts = ring.isPolarSouth ? ring.points.slice(0, -1) : ring.points;
        this._drawGlobePolygon(ctx, pts, proj, cx, cy, R, true, true, ring.isPolarSouth ? southPoleCam : null);
      }

      ctx.strokeStyle = COLORS.border;
      ctx.lineWidth = 0.55;
      for (const ring of this.topology.countryRings) {
        if (!ring.isPolarSouth) {
          this._strokeGlobeRing(ctx, ring.points, proj, cx, cy, R);
        }
      }
    }

    // 3. 3D Solar Terminator Night Overlay (exact spherical terminator great circle)
    if (this.state.terminator) {
      const term = this.state.terminator;
      const sunVecWorld = latLonToVec3(term.subSolarLatDeg, term.subSolarLonDeg);
      const sunCam = projVec(sunVecWorld);
      this._drawGlobeNightHemisphere(ctx, sunCam, cx, cy, R);
    }

    // 4. Geodesic Horizon Footprint on Globe
    if (this.state.footprint) {
      const fp = this.state.footprint;
      const rawPts = fp.isPolarCap ? fp.points : fp.points;
      const satItem = this.state.satellites.find((s) => s.id === this.state.selectedSatId);
      const centerCam = satItem?.propagated ? proj(satItem.propagated.latDeg, satItem.propagated.lonDeg) : null;
      this._drawGlobeFootprint(ctx, rawPts, proj, cx, cy, R, centerCam);
    }

    // 5. Ground Track on Globe
    if (this.state.groundTrack) {
      this._drawGlobeTrack(ctx, this.state.groundTrack.pastSegments, proj, cx, cy, R, COLORS.trackPast, [5, 5], 1.4);
      this._drawGlobeTrack(ctx, this.state.groundTrack.futureSegments, proj, cx, cy, R, COLORS.trackFuture, [], 1.9);
    }

    // 6. Observer Marker
    if (this.state.observer) {
      const v = proj(this.state.observer.lat, this.state.observer.lon);
      if (v.z >= 0) {
        this._drawObserverMarker(ctx, cx + R * v.x, cy - R * v.y);
      }
    }

    // 7. Satellites on front hemisphere
    for (const satState of this.state.satellites) {
      if (!satState.propagated) continue;
      const v = proj(satState.propagated.latDeg, satState.propagated.lonDeg);
      if (v.z >= -0.02) {
        this._drawSatMarker(ctx, satState, cx + R * v.x, cy - R * v.y);
      }
    }

    ctx.restore();

    // Subtle atmospheric rim
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.strokeStyle = COLORS.globeRim;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  _strokeGlobeCurve(ctx, vecs, cx, cy, R) {
    ctx.beginPath();
    let drawing = false;
    for (let i = 0; i < vecs.length; i++) {
      const p = vecs[i];
      if (p.z >= 0) {
        const sx = cx + R * p.x;
        const sy = cy - R * p.y;
        if (!drawing) {
          ctx.moveTo(sx, sy);
          drawing = true;
        } else {
          ctx.lineTo(sx, sy);
        }
      } else {
        drawing = false;
      }
    }
    ctx.stroke();
  }

  _strokeGlobeRing(ctx, pts, proj, cx, cy, R) {
    const vecs = pts.map((p) => proj(p.lat, p.lon));
    vecs.push(vecs[0]);
    this._strokeGlobeCurve(ctx, vecs, cx, cy, R);
  }

  _clipPolygonFront(vecs) {
    const n = vecs.length;
    if (n < 3) return [];
    const clipped = [];

    for (let i = 0; i < n; i++) {
      const a = vecs[i];
      const b = vecs[(i + 1) % n];
      const aIn = a.z >= 0;
      const bIn = b.z >= 0;

      if (aIn && bIn) {
        clipped.push({ ...b, isHorizon: false });
      } else if (aIn && !bIn) {
        const t = a.z / (a.z - b.z);
        const hx = a.x + t * (b.x - a.x);
        const hy = a.y + t * (b.y - a.y);
        const len = Math.hypot(hx, hy) || 1;
        clipped.push({ x: hx / len, y: hy / len, z: 0, isHorizon: true, exit: true });
      } else if (!aIn && bIn) {
        const t = a.z / (a.z - b.z);
        const hx = a.x + t * (b.x - a.x);
        const hy = a.y + t * (b.y - a.y);
        const len = Math.hypot(hx, hy) || 1;
        clipped.push({ x: hx / len, y: hy / len, z: 0, isHorizon: true, enter: true });
        clipped.push({ ...b, isHorizon: false });
      }
    }
    return clipped;
  }

  _drawGlobePolygon(ctx, pts, proj, cx, cy, R, doFill, doStroke, guidePoint = null) {
    const vecs = pts.map((p) => proj(p.lat, p.lon));
    let anyFront = false;
    let allFront = true;
    for (const v of vecs) {
      if (v.z >= 0) anyFront = true;
      else allFront = false;
    }

    if (!anyFront) {
      if (guidePoint && guidePoint.z > 0.35 && doFill) {
        ctx.beginPath();
        ctx.arc(cx, cy, R, 0, Math.PI * 2);
        ctx.fill();
      }
      return;
    }

    if (allFront) {
      ctx.beginPath();
      for (let i = 0; i < vecs.length; i++) {
        const sx = cx + R * vecs[i].x;
        const sy = cy - R * vecs[i].y;
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      if (doFill) ctx.fill();
      if (doStroke) ctx.stroke();
      return;
    }

    const clipped = this._clipPolygonFront(vecs);
    if (clipped.length < 3) return;

    if (doFill) {
      ctx.beginPath();
      for (let i = 0; i < clipped.length; i++) {
        const curr = clipped[i];
        const sx = cx + R * curr.x;
        const sy = cy - R * curr.y;
        if (i === 0) {
          ctx.moveTo(sx, sy);
        } else {
          const prev = clipped[i - 1];
          if (prev.exit && curr.enter) {
            const a1 = Math.atan2(-prev.y, prev.x);
            const a2 = Math.atan2(-curr.y, curr.x);
            let diff = a2 - a1;
            while (diff > Math.PI) diff -= 2 * Math.PI;
            while (diff < -Math.PI) diff += 2 * Math.PI;
            ctx.arc(cx, cy, R, a1, a2, diff < 0);
          } else {
            ctx.lineTo(sx, sy);
          }
        }
      }
      const last = clipped[clipped.length - 1];
      const first = clipped[0];
      if (last.exit && first.enter) {
        const a1 = Math.atan2(-last.y, last.x);
        const a2 = Math.atan2(-first.y, first.x);
        let diff = a2 - a1;
        while (diff > Math.PI) diff -= 2 * Math.PI;
        while (diff < -Math.PI) diff += 2 * Math.PI;
        ctx.arc(cx, cy, R, a1, a2, diff < 0);
      }
      ctx.closePath();
      ctx.fill();
    }

    if (doStroke) {
      this._strokeGlobeRing(ctx, pts, proj, cx, cy, R);
    }
  }

  _drawGlobeNightHemisphere(ctx, sunCam, cx, cy, R) {
    // Construct great circle orthogonal to sunCam (points with P · sunCam = 0 and P.z >= 0)
    const lenXY = Math.hypot(sunCam.x, sunCam.y);
    if (lenXY < 1e-4) {
      // Sun nearly straight behind or in front of globe
      if (sunCam.z < 0) {
        ctx.fillStyle = COLORS.nightFill;
        ctx.beginPath();
        ctx.arc(cx, cy, R, 0, Math.PI * 2);
        ctx.fill();
      }
      return;
    }

    // Orthonormal basis spanning terminator plane:
    // u = tangent along horizon perpendicular to sunCam (on z=0 plane)
    const ux = -sunCam.y / lenXY;
    const uy = sunCam.x / lenXY;
    // v = sunCam × u (lies in terminator plane and points into visible hemisphere z >= 0)
    let vx = -sunCam.z * uy;
    let vy = sunCam.z * ux;
    let vz = sunCam.x * uy - sunCam.y * ux;
    if (vz < 0) {
      vx = -vx;
      vy = -vy;
      vz = -vz;
    }

    const steps = 90;
    const termPts = [];
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * Math.PI; // [0, pi] keeps sin(t) >= 0 -> z >= 0
      const c = Math.cos(t);
      const s = Math.sin(t);
      termPts.push({
        x: c * ux + s * vx,
        y: c * uy + s * vy,
      });
    }

    // Arc along horizon from termPts[last] (-u) to termPts[0] (+u) on the night side
    const nightDirX = -sunCam.x / lenXY;
    const nightDirY = -sunCam.y / lenXY;
    const startAngle = Math.atan2(-termPts[termPts.length - 1].y, termPts[termPts.length - 1].x);
    const endAngle = Math.atan2(-termPts[0].y, termPts[0].x);
    const midAngle = Math.atan2(-nightDirY, nightDirX);

    // Determine whether CW or CCW from startAngle -> endAngle passes through midAngle
    const norm = (a) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const sN = norm(startAngle);
    const eN = norm(endAngle);
    const mN = norm(midAngle);
    const cwContains = sN < eN ? mN > sN && mN < eN : mN > sN || mN < eN;

    ctx.beginPath();
    for (let i = 0; i < termPts.length; i++) {
      const sx = cx + R * termPts[i].x;
      const sy = cy - R * termPts[i].y;
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.arc(cx, cy, R, startAngle, endAngle, !cwContains);
    ctx.closePath();
    ctx.fillStyle = COLORS.nightFill;
    ctx.fill();

    // Twilight terminator stroke
    ctx.beginPath();
    for (let i = 0; i < termPts.length; i++) {
      const sx = cx + R * termPts[i].x;
      const sy = cy - R * termPts[i].y;
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.strokeStyle = COLORS.terminatorStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    if (sunCam.z >= 0) {
      ctx.beginPath();
      ctx.arc(cx + R * sunCam.x, cy - R * sunCam.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.78)';
      ctx.fill();
    }
  }

  _drawGlobeFootprint(ctx, pts, proj, cx, cy, R, centerCam) {
    ctx.fillStyle = COLORS.footprintFill;
    ctx.strokeStyle = COLORS.footprintStroke;
    ctx.lineWidth = 1.4;
    this._drawGlobePolygon(ctx, pts, proj, cx, cy, R, true, true, centerCam);
  }

  _drawGlobeTrack(ctx, segments, proj, cx, cy, R, color, dash, width) {
    if (!segments?.length) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const seg of segments) {
      const vecs = seg.map((p) => proj(p.lat, p.lon));
      this._strokeGlobeCurve(ctx, vecs, cx, cy, R);
    }
    ctx.restore();
  }

  _drawObserverMarker(ctx, x, y) {
    ctx.save();
    ctx.strokeStyle = COLORS.observer;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x - 9, y);
    ctx.lineTo(x - 3, y);
    ctx.moveTo(x + 3, y);
    ctx.lineTo(x + 9, y);
    ctx.moveTo(x, y - 9);
    ctx.lineTo(x, y - 3);
    ctx.moveTo(x, y + 3);
    ctx.lineTo(x, y + 9);
    ctx.stroke();

    ctx.fillStyle = COLORS.observer;
    ctx.beginPath();
    ctx.arc(x, y, 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _traceMarkerShape(ctx, shape, x, y, r) {
    ctx.beginPath();
    if (shape === 'diamond') {
      const d = r * 1.18;
      ctx.moveTo(x, y - d);
      ctx.lineTo(x + d, y);
      ctx.lineTo(x, y + d);
      ctx.lineTo(x - d, y);
      ctx.closePath();
    } else if (shape === 'square') {
      const s = r * 1.65;
      ctx.rect(x - s / 2, y - s / 2, s, s);
    } else {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
  }

  _drawSatMarker(ctx, satState, x, y) {
    const isSelected = satState.id === this.state.selectedSatId;
    const isHovered = satState.id === this.hoveredSatId;
    const sunlit = satState.propagated.sunlit;
    const shape =
      satState.group === 'stations'
        ? 'diamond'
        : satState.group === 'weather' || satState.isGeostationary
        ? 'square'
        : 'circle';

    this.screenPositions.push({
      satId: satState.id,
      name: satState.name,
      noradId: satState.noradId,
      group: satState.group,
      x,
      y,
      propagated: satState.propagated,
    });

    ctx.save();
    if (isSelected) {
      // Crisp mission-control reticle
      ctx.strokeStyle = COLORS.satSelected;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(x, y, 9.5, 0, Math.PI * 2);
      ctx.stroke();

      this._traceMarkerShape(ctx, shape, x, y, 4.6);
      ctx.fillStyle = sunlit ? COLORS.satSunlit : COLORS.satEclipsed;
      ctx.fill();
      ctx.strokeStyle = '#070B14';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      this._drawLabel(ctx, satState.name, x + 13, y);
    } else {
      this._traceMarkerShape(ctx, shape, x, y, isHovered ? 4.5 : 3.3);
      ctx.fillStyle = sunlit ? COLORS.satSunlit : COLORS.satDefault;
      ctx.fill();
      if (isHovered) {
        ctx.strokeStyle = COLORS.satSelected;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        this._drawLabel(ctx, satState.name, x + 10, y);
      }
    }
    ctx.restore();
  }

  _drawLabel(ctx, text, x, y) {
    ctx.font = '600 11px "JetBrains Mono", ui-monospace, monospace';
    const metrics = ctx.measureText(text);
    const padX = 6;
    const w = metrics.width + padX * 2;
    const h = 18;
    const lx = x + w > this.width - 8 ? x - w - 22 : x;
    const ly = clamp(y - h / 2, 6, this.height - h - 6);

    ctx.fillStyle = COLORS.labelBg;
    ctx.beginPath();
    ctx.roundRect(lx, ly, w, h, 4);
    ctx.fill();

    ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = COLORS.labelText;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, lx + padX, ly + h / 2 + 0.5);
  }
}
