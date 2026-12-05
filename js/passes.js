/**
 * 72-hour overhead pass predictor, golden-section TCA refiner,
 * full-arc illumination & eclipse event detector, and Visible Tonight scanner.
 */
import {
  azimuthToCompass8,
  classifyOrbit,
  classifyViewingQuality,
  computeApparentMagnitude,
  getObserverSolarElevationDeg,
  getSolarPosition,
  isNeverVisibleFromLatitude,
  makeObserverGd,
  propagateSatellite,
} from './orbit.js';
import { getStandardMagnitude } from './metadata.js';

const PHI = (Math.sqrt(5) - 1) / 2;

function evalElevationDeg(sat, timeMs, observerGd) {
  const state = propagateSatellite(sat, new Date(timeMs), observerGd, {
    includeRangeRate: false,
  });
  return state ? state.elevationDeg : null;
}

function binarySearchZeroCrossing(sat, loMs, hiMs, observerGd, rising = true, iterations = 7) {
  let a = loMs;
  let b = hiMs;
  for (let i = 0; i < iterations; i++) {
    const mid = 0.5 * (a + b);
    const el = evalElevationDeg(sat, mid, observerGd);
    if (el === null) break;
    if (rising) {
      if (el >= 0) b = mid;
      else a = mid;
    } else {
      if (el >= 0) a = mid;
      else b = mid;
    }
  }
  return Math.round(0.5 * (a + b));
}

function goldenSectionPeak(sat, loMs, hiMs, observerGd, tolMs = 1000) {
  let a = loMs;
  let b = hiMs;
  let c = b - PHI * (b - a);
  let d = a + PHI * (b - a);
  let fc = evalElevationDeg(sat, c, observerGd) ?? -90;
  let fd = evalElevationDeg(sat, d, observerGd) ?? -90;

  while (b - a > tolMs) {
    if (fc < fd) {
      a = c;
      c = d;
      fc = fd;
      d = a + PHI * (b - a);
      fd = evalElevationDeg(sat, d, observerGd) ?? -90;
    } else {
      b = d;
      d = c;
      fd = fc;
      c = b - PHI * (b - a);
      fc = evalElevationDeg(sat, c, observerGd) ?? -90;
    }
  }

  const mid = Math.round(0.5 * (a + b));
  const fMid = evalElevationDeg(sat, mid, observerGd) ?? -90;
  if (fc >= fMid && fc >= fd) return { timeMs: Math.round(c), maxElDeg: fc };
  if (fd >= fMid && fd >= fc) return { timeMs: Math.round(d), maxElDeg: fd };
  return { timeMs: mid, maxElDeg: fMid };
}

function binarySearchShadowTransition(sat, loMs, hiMs, observerGd, enteringUmbra, iterations = 5) {
  let a = loMs;
  let b = hiMs;
  for (let i = 0; i < iterations; i++) {
    const mid = 0.5 * (a + b);
    const st = propagateSatellite(sat, new Date(mid), observerGd, { includeRangeRate: false });
    if (!st) break;
    const isUmbra = st.shadowFraction >= 1;
    if (enteringUmbra) {
      if (isUmbra) b = mid;
      else a = mid;
    } else {
      if (isUmbra) a = mid;
      else b = mid;
    }
  }
  const timeMs = Math.round(0.5 * (a + b));
  const st = propagateSatellite(sat, new Date(timeMs), observerGd, { includeRangeRate: false });
  return st
    ? {
        type: enteringUmbra ? 'enter' : 'exit',
        timeMs,
        azDeg: st.azimuthDeg,
        elDeg: Math.max(0, st.elevationDeg),
      }
    : null;
}

function buildPassDetails(sat, observerGd, aosMs, tcaMs, losMs, inProgress, arcStepSec) {
  const durationSec = Math.max(1, Math.round((losMs - aosMs) / 1000));
  const effectiveStepSec = Math.max(arcStepSec, Math.ceil(durationSec / 120));
  const stepMs = effectiveStepSec * 1000;

  const sampleTimes = new Set([aosMs, tcaMs, losMs]);
  for (let t = aosMs + stepMs; t < losMs; t += stepMs) {
    sampleTimes.add(t);
  }
  const sortedTimes = [...sampleTimes].sort((a, b) => a - b);

  const { stdMag, isEstimated } = getStandardMagnitude(sat);
  const arc = [];
  let maxElDeg = -90;
  let maxSunlitTwilightElDeg = -90;
  let maxSunlitElDeg = -90;
  let hasSunlit = false;
  let hasEclipsed = false;
  let hasVisiblePoint = false;

  for (const tMs of sortedTimes) {
    const date = new Date(tMs);
    const solar = getSolarPosition(date);
    const state = propagateSatellite(sat, date, observerGd, {
      includeRangeRate: false,
      solar,
    });
    if (!state) continue;

    const observerSolarElDeg = getObserverSolarElevationDeg(date, observerGd, solar);
    const sunlit = state.shadowFraction < 1;
    const visibleAtPoint = sunlit && observerSolarElDeg < -6;
    const magInfo = state.elevationDeg > 0
      ? computeApparentMagnitude(state, observerGd, stdMag, solar)
      : null;

    const pt = {
      timeMs: tMs,
      azDeg: state.azimuthDeg,
      elDeg: Math.max(0, state.elevationDeg),
      rangeKm: state.rangeKm,
      shadowFraction: state.shadowFraction,
      sunlit,
      observerSolarElDeg,
      visibleAtPoint,
      apparentMag: magInfo ? magInfo.magnitude : null,
      viewing: magInfo ? classifyViewingQuality(magInfo.magnitude, observerSolarElDeg) : null,
    };
    arc.push(pt);

    if (pt.elDeg > maxElDeg) maxElDeg = pt.elDeg;
    if (sunlit) {
      hasSunlit = true;
      if (pt.elDeg > maxSunlitElDeg) maxSunlitElDeg = pt.elDeg;
    } else {
      hasEclipsed = true;
    }
    if (visibleAtPoint) {
      hasVisiblePoint = true;
      if (pt.elDeg > maxSunlitTwilightElDeg) maxSunlitTwilightElDeg = pt.elDeg;
    }
  }

  if (arc.length === 0) return null;

  const eclipseEvents = [];
  for (let i = 1; i < arc.length; i++) {
    const prev = arc[i - 1];
    const curr = arc[i];
    if (prev.sunlit !== curr.sunlit) {
      const evt = binarySearchShadowTransition(
        sat,
        prev.timeMs,
        curr.timeMs,
        observerGd,
        prev.sunlit && !curr.sunlit
      );
      if (evt) eclipseEvents.push(evt);
    }
  }

  let visibility = 'eclipsed';
  if (hasVisiblePoint) {
    visibility = 'visible';
  } else if (hasSunlit) {
    visibility = 'daylight';
  }

  const aosPt = arc[0];
  const losPt = arc[arc.length - 1];
  const tcaPt = arc.reduce((best, p) => (p.elDeg > best.elDeg ? p : best), arc[0]);

  const visibleMagPts = arc.filter((p) => p.visibleAtPoint && Number.isFinite(p.apparentMag));
  const sunlitMagPts = arc.filter((p) => p.sunlit && Number.isFinite(p.apparentMag));
  let bestMag = null;
  let viewing = null;
  if (visibleMagPts.length > 0) {
    const bestPt = visibleMagPts.reduce((best, p) => (p.apparentMag < best.apparentMag ? p : best), visibleMagPts[0]);
    bestMag = bestPt.apparentMag;
    viewing = classifyViewingQuality(bestMag, bestPt.observerSolarElDeg);
  } else if (visibility === 'daylight' && sunlitMagPts.length > 0) {
    const bestPt = sunlitMagPts.reduce((best, p) => (p.apparentMag < best.apparentMag ? p : best), sunlitMagPts[0]);
    bestMag = bestPt.apparentMag;
  }

  return {
    id: `${sat.id}-${aosMs}`,
    satId: sat.id,
    satName: sat.name,
    noradId: sat.noradId,
    aosMs,
    tcaMs,
    losMs,
    durationSec,
    maxElDeg: tcaPt.elDeg,
    maxSunlitElDeg,
    maxSunlitTwilightElDeg,
    aosAzDeg: aosPt.azDeg,
    tcaAzDeg: tcaPt.azDeg,
    losAzDeg: losPt.azDeg,
    compassSummary: `${azimuthToCompass8(aosPt.azDeg)} → ${azimuthToCompass8(losPt.azDeg)}`,
    visibility,
    bestMag,
    isEstimatedMag: isEstimated,
    viewing,
    nakedEyeVisible: Boolean(viewing?.nakedEye),
    partialEclipse: hasSunlit && hasEclipsed,
    inProgress,
    eclipseEvents,
    arc,
  };
}

export function predictPasses(sat, observer, options = {}) {
  const startDate = options.startDate ? new Date(options.startDate) : new Date();
  const hours = options.hours ?? 72;
  const minElevationDeg = options.minElevationDeg ?? 0;
  const coarseStepSec = options.coarseStepSec ?? 30;
  const arcStepSec = options.arcStepSec ?? 8;

  const observerGd = makeObserverGd(observer.lat, observer.lon, observer.alt || 0);
  const orbitInfo = classifyOrbit(sat);

  if (orbitInfo.isGeostationary) {
    const { stdMag, isEstimated } = getStandardMagnitude(sat);
    const fixedLook = propagateSatellite(sat, startDate, observerGd, {
      includeRangeRate: false,
    });
    const magInfo = fixedLook?.sunlit
      ? computeApparentMagnitude(fixedLook, observerGd, stdMag)
      : null;
    const fixedMag = magInfo ? magInfo.magnitude : null;
    const fixedViewing = fixedMag !== null ? classifyViewingQuality(fixedMag, -18) : null;
    return {
      status: 'geostationary',
      orbitInfo,
      fixedLook,
      fixedMag,
      isEstimatedMag: isEstimated,
      fixedViewing,
      passes: [],
    };
  }

  if (isNeverVisibleFromLatitude(sat, observer.lat)) {
    return {
      status: 'never-visible',
      orbitInfo,
      observerLatDeg: observer.lat,
      inclinationDeg: sat.inclination,
      passes: [],
    };
  }

  const t0 = startDate.getTime();
  const endMs = t0 + hours * 3600_000;
  const stepMs = coarseStepSec * 1000;
  const maxPeriodMs = Math.min(12 * 3600_000, (1440 / Math.max(0.15, sat.meanMotion)) * 60_000);

  let inPass = false;
  let inProgressFirst = false;
  let currentAosMs = t0;
  let coarsePeakMs = t0;
  let coarsePeakEl = -90;

  const el0 = evalElevationDeg(sat, t0, observerGd);
  if (el0 === null) {
    return {
      status: 'propagation-error',
      orbitInfo,
      passes: [],
    };
  }

  // Handle satellite already above horizon at t0
  if (el0 >= 0) {
    inPass = true;
    inProgressFirst = true;
    coarsePeakMs = t0;
    coarsePeakEl = el0;

    let backT = t0;
    let foundPastAos = false;
    while (t0 - backT < maxPeriodMs) {
      const prevT = backT - stepMs;
      const elPrev = evalElevationDeg(sat, prevT, observerGd);
      if (elPrev === null) break;
      if (elPrev > coarsePeakEl) {
        coarsePeakEl = elPrev;
        coarsePeakMs = prevT;
      }
      if (elPrev < 0) {
        currentAosMs = binarySearchZeroCrossing(sat, prevT, backT, observerGd, true);
        foundPastAos = true;
        break;
      }
      backT = prevT;
    }
    if (!foundPastAos) {
      currentAosMs = backT;
    }
  }

  const passes = [];
  let prevT = t0;
  let prevEl = el0;

  // Scan up to endMs, plus allow finishing a pass already open at endMs
  const hardLimitMs = endMs + maxPeriodMs;
  for (let t = t0 + stepMs; t <= hardLimitMs; t += stepMs) {
    if (!inPass && t > endMs) break;

    const el = evalElevationDeg(sat, t, observerGd);
    if (el === null) {
      inPass = false;
      prevT = t;
      prevEl = null;
      continue;
    }

    if (!inPass && prevEl !== null && prevEl < 0 && el >= 0) {
      inPass = true;
      inProgressFirst = false;
      currentAosMs = binarySearchZeroCrossing(sat, prevT, t, observerGd, true);
      coarsePeakMs = t;
      coarsePeakEl = el;
    } else if (inPass) {
      if (el > coarsePeakEl) {
        coarsePeakEl = el;
        coarsePeakMs = t;
      }
      if (prevEl !== null && prevEl >= 0 && el < 0) {
        const losMs = binarySearchZeroCrossing(sat, prevT, t, observerGd, false);
        const peakLo = Math.max(currentAosMs, coarsePeakMs - stepMs);
        const peakHi = Math.min(losMs, coarsePeakMs + stepMs);
        const peak =
          peakHi - peakLo > 500
            ? goldenSectionPeak(sat, peakLo, peakHi, observerGd, 1000)
            : { timeMs: Math.round(0.5 * (currentAosMs + losMs)), maxElDeg: coarsePeakEl };

        if (peak.maxElDeg >= minElevationDeg) {
          const passObj = buildPassDetails(
            sat,
            observerGd,
            currentAosMs,
            peak.timeMs,
            losMs,
            inProgressFirst,
            arcStepSec
          );
          if (passObj && passObj.maxElDeg >= minElevationDeg) {
            passes.push(passObj);
          }
        }
        inPass = false;
        inProgressFirst = false;
        if (t >= endMs) break;
      }
    }

    prevT = t;
    prevEl = el;
  }

  return {
    status: 'ok',
    orbitInfo,
    passes,
  };
}

export function computeDarkWindows(observer, startDate = new Date(), hours = 24, stepMin = 5) {
  const observerGd = makeObserverGd(observer.lat, observer.lon, observer.alt || 0);
  const t0 = startDate.getTime();
  const endMs = t0 + hours * 3600_000;
  const stepMs = stepMin * 60_000;

  const isDark = (tMs) => getObserverSolarElevationDeg(new Date(tMs), observerGd) < -6;

  const windows = [];
  let activeStart = isDark(t0) ? t0 : null;
  let prevDark = activeStart !== null;
  let prevT = t0;

  for (let t = t0 + stepMs; t <= endMs; t += stepMs) {
    const dark = isDark(t);
    if (!prevDark && dark) {
      activeStart = t - stepMs / 2;
    } else if (prevDark && !dark && activeStart !== null) {
      windows.push({ startMs: Math.max(t0, activeStart), endMs: t - stepMs / 2 });
      activeStart = null;
    }
    prevDark = dark;
    prevT = t;
  }

  if (prevDark && activeStart !== null) {
    windows.push({ startMs: Math.max(t0, activeStart), endMs: prevT });
  }

  return windows;
}

export function scanVisibleTonight(satellites, observer, options = {}) {
  const startDate = options.startDate ? new Date(options.startDate) : new Date();
  const hours = options.hours ?? 24;
  const minElevationDeg = options.minElevationDeg ?? 10;
  const maxSatellites = options.maxSatellites ?? 25;
  const nakedEyeOnly = options.nakedEyeOnly ?? false;

  const darkWindows = computeDarkWindows(observer, startDate, hours, 5);
  if (darkWindows.length === 0) {
    return { darkWindows: [], sightings: [] };
  }

  const seenIds = new Set();
  const candidates = [];
  for (const sat of satellites) {
    if (!sat || seenIds.has(sat.id)) continue;
    seenIds.add(sat.id);
    if (classifyOrbit(sat).isGeostationary) continue;
    if (isNeverVisibleFromLatitude(sat, observer.lat)) continue;
    candidates.push(sat);
    if (candidates.length >= maxSatellites) break;
  }

  const sightings = [];
  const seenPassKeys = new Set();

  for (const win of darkWindows) {
    const winHours = Math.max(0.25, (win.endMs - win.startMs) / 3600_000);
    for (const sat of candidates) {
      const res = predictPasses(sat, observer, {
        startDate: new Date(win.startMs),
        hours: winHours,
        minElevationDeg,
        coarseStepSec: 30,
        arcStepSec: 10,
      });
      if (res.status !== 'ok') continue;
      for (const pass of res.passes) {
        if (nakedEyeOnly && !pass.nakedEyeVisible) continue;
        if (
          pass.visibility === 'visible' &&
          pass.maxSunlitTwilightElDeg >= minElevationDeg &&
          !seenPassKeys.has(pass.id)
        ) {
          seenPassKeys.add(pass.id);
          sightings.push(pass);
        }
      }
    }
  }

  sightings.sort((a, b) => a.aosMs - b.aosMs);
  return { darkWindows, sightings };
}
