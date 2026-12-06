/**
 * ORBITA Application Controller
 * Coordinates lazy CelesTrak data loading, split-cadence SGP4 propagation,
 * vector map & polar sky radar rendering, 72h pass predictions, and modals.
 */
import {
  classifyOrbit,
  classifyViewingQuality,
  computeApparentMagnitude,
  computeFootprintPolygon,
  computeGroundTrack,
  computeTerminatorPolygon,
  formatMagnitude,
  getObserverSolarElevationDeg,
  getSolarPosition,
  makeObserverGd,
  parseCustomInput,
  propagateSatellite,
} from './orbit.js';
import { predictPasses, scanVisibleTonight } from './passes.js';
import { WorldMapRenderer } from './map.js';
import { PolarSkyRenderer } from './sky.js';
import { GROUP_INFO, describeSatellite, getStandardMagnitude } from './metadata.js';
import {
  computeMedianEpochStats,
  estimateTimeZoneFromLon,
  fetchGroupData,
  formatTimeInZone,
  getDeviceTimeZone,
  getTimeZoneAbbr,
  isValidTimeZone,
  loadCustomRawPayloads,
  loadObserverLocation,
  loadPrefs,
  PRESET_CITIES,
  resolveTimeZoneForCoords,
  saveCustomRawPayloads,
  saveObserverLocation,
  savePrefs,
  searchPlaces,
} from './storage.js';
import { decodeWorldTopology } from './topo.js';

const state = {
  topology: null,
  groups: {
    stations: { satellites: [], meta: null },
    visual: { satellites: [], meta: null },
    weather: { satellites: [], meta: null },
    custom: { satellites: [], meta: null },
  },
  satellitesById: new Map(),
  activeGroup: 'stations',
  selectedSatId: '25544',
  observer: loadObserverLocation(),
  prefs: loadPrefs(),
  infoPanelOpen: typeof window !== 'undefined' ? window.innerWidth > 960 : true,

  // Simulation clock
  simMs: Date.now(),
  isPlaying: true,
  speed: 1,
  lastFrameMs: performance.now(),
  lastGeoTrackSimMs: -Infinity,
  lastGeoTrackSatId: null,
  lastTerminatorSimMs: -Infinity,
  lastSlowTickMs: 0,
  lastScrubGeometryAt: 0,

  // Cached geometry
  groundTrack: null,
  footprint: null,
  terminator: null,

  // Pass predictor state (anchored to Date.now())
  passResult: null,
  selectedPassId: null,
  jumpMode: 'aos', // 'aos' | 'tca'
  passDebounceTimer: null,
  warningDismissed: false,
};

let mapRenderer = null;
let skyRenderer = null;
let rafId = null;
let slowIntervalId = null;

const el = (id) => document.getElementById(id);

function formatLatLon(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(2)}°${ns} ${Math.abs(lon).toFixed(2)}°${ew}`;
}

function getActiveTimeZoneContext(refMs = state.simMs) {
  const mode = state.prefs.timeZoneMode || 'site';
  if (mode === 'utc') {
    return {
      mode: 'utc',
      timeZone: 'UTC',
      abbr: 'UTC',
      isApprox: false,
      buttonLabel: 'UTC',
      title: 'Showing UTC time. Click to switch to observer location time.',
    };
  }
  if (mode === 'device') {
    const timeZone = getDeviceTimeZone();
    const abbr = getTimeZoneAbbr(timeZone, refMs);
    return {
      mode: 'device',
      timeZone,
      abbr,
      isApprox: false,
      buttonLabel: `Device · ${abbr}`,
      title: `Showing your device timezone (${timeZone}). Click to switch to UTC.`,
    };
  }
  const hasExact = isValidTimeZone(state.observer?.timezone);
  const timeZone = hasExact
    ? state.observer.timezone
    : estimateTimeZoneFromLon(state.observer?.lon);
  const rawAbbr = getTimeZoneAbbr(timeZone, refMs);
  const abbr = hasExact ? rawAbbr : `~${rawAbbr}`;
  return {
    mode: 'site',
    timeZone,
    abbr,
    isApprox: !hasExact,
    buttonLabel: `Site · ${abbr}`,
    title: `Showing local time for ${state.observer?.name || 'observer'} (${timeZone}${hasExact ? '' : ', longitude estimate'}). Click to switch to your device timezone.`,
  };
}

function syncTimeZoneToggle() {
  const btn = el('tz-toggle');
  if (!btn) return;
  const ctx = getActiveTimeZoneContext(state.simMs);
  btn.textContent = ctx.buttonLabel;
  btn.title = ctx.title;
  btn.setAttribute('aria-label', ctx.title);
}

function formatDateTime(ms, opts = {}) {
  const { withDate = false, withSeconds = false, withTz = false } = opts;
  const ctx = getActiveTimeZoneContext(ms);
  return formatTimeInZone(ms, ctx.timeZone, {
    withDate,
    withSeconds,
    withTz,
    tzLabel: ctx.abbr,
  });
}

function formatDuration(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

function formatCountdown(targetMs, nowMs = Date.now()) {
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'NOW';
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  if (h > 0) return `T-${h}h ${String(m).padStart(2, '0')}m`;
  return `T-${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

function rebuildSatelliteIndex() {
  const map = new Map();
  // Priority order so custom overrides or groups merge cleanly without duplicates
  for (const grp of ['weather', 'visual', 'stations', 'custom']) {
    for (const sat of state.groups[grp].satellites) {
      map.set(sat.id, sat);
    }
  }
  state.satellitesById = map;
}

function getActiveGroupList() {
  return state.groups[state.activeGroup]?.satellites || [];
}

function getAllUniqueSatellites() {
  return [...state.satellitesById.values()];
}

function getSelectedSatellite() {
  return state.satellitesById.get(state.selectedSatId) || getActiveGroupList()[0] || null;
}

function updateEpochBadge() {
  const badge = el('epoch-status');
  const meta = state.groups[state.activeGroup]?.meta;
  if (!meta) {
    badge.textContent = 'Custom';
    badge.className = 'epoch-badge mono';
    return;
  }

  const ageHours = (Date.now() - meta.fetchedAt) / 3600_000;
  const ageLabel =
    ageHours < 1
      ? `${Math.max(1, Math.round(ageHours * 60))}m`
      : ageHours < 48
      ? `${ageHours.toFixed(1)}h`
      : `${(ageHours / 24).toFixed(1)}d`;

  let sourceLabel = 'Live';
  if (meta.source === 'cache') sourceLabel = 'Cached';
  else if (meta.source === 'stale-cache') sourceLabel = 'Stale Cache';
  else if (meta.source === 'fallback') sourceLabel = 'Offline Fallback';
  else if (meta.source === 'custom') sourceLabel = 'Custom';

  const safeAgeHours = Number.isFinite(meta.fetchedAt) ? ageHours : 0;
  const safeAgeLabel =
    safeAgeHours < 1
      ? `${Math.max(1, Math.round(safeAgeHours * 60))}m`
      : safeAgeHours < 48
      ? `${safeAgeHours.toFixed(1)}h`
      : `${(safeAgeHours / 24).toFixed(1)}d`;

  badge.textContent = `${sourceLabel} · ${safeAgeLabel}`;
  badge.className = 'epoch-badge mono';
  if (meta.isStaleEpoch || meta.source === 'fallback' || meta.source === 'stale-cache') {
    badge.classList.add('is-stale');
  } else {
    badge.classList.add('is-live');
  }
}

function updateWarningBanner() {
  const banner = el('warning-banner');
  const textEl = el('warning-text');
  const actionBtn = el('warning-action-btn');

  if (state.warningDismissed) {
    banner.hidden = true;
    return;
  }

  const meta = state.groups[state.activeGroup]?.meta;
  const messages = [];
  let showLocAction = false;

  if (meta?.isStaleEpoch) {
    messages.push(
      `Loaded orbital elements are ${meta.epochAgeDays.toFixed(1)} days old (>7 days) — LEO pass predictions are illustrative only.`
    );
  } else if (meta?.errorMessage) {
    messages.push(meta.errorMessage);
  } else if (meta?.rateLimitedNote) {
    messages.push(meta.rateLimitedNote);
  }

  if (state.observer.isDefault) {
    messages.push(
      `Using default coordinates (${state.observer.name}) — set your location for accurate local passes.`
    );
    showLocAction = true;
  }

  if (messages.length === 0) {
    banner.hidden = true;
    return;
  }

  textEl.textContent = messages.join(' · ');
  actionBtn.hidden = !showLocAction;
  banner.hidden = false;
}

async function ensureGroupLoaded(group, { force = false } = {}) {
  if (group === 'custom') {
    loadSavedCustomGroup();
    return state.groups.custom.satellites;
  }
  const existing = state.groups[group];
  if (!force && existing.satellites.length > 0 && existing.meta) {
    return existing.satellites;
  }

  const badge = el('epoch-status');
  badge.textContent = `Fetching ${group}...`;

  const result = await fetchGroupData(group, { force });
  state.groups[group] = {
    satellites: result.satellites,
    meta: result,
  };
  rebuildSatelliteIndex();
  syncGroupPills();
  updateEpochBadge();
  updateWarningBanner();
  return result.satellites;
}

function loadSavedCustomGroup() {
  const rawPayloads = loadCustomRawPayloads();
  const parsed = [];
  for (const raw of rawPayloads) {
    try {
      const items = parseCustomInput(raw);
      parsed.push(...items);
    } catch {
      // Ignore corrupt saved item
    }
  }
  const epochStats = parsed.length ? computeMedianEpochStats(parsed) : null;
  state.groups.custom = {
    satellites: parsed,
    meta: epochStats
      ? {
          ...epochStats,
          fetchedAt: epochStats.medianEpochMs,
          source: 'custom',
        }
      : null,
  };
  rebuildSatelliteIndex();
  syncGroupPills();
}

function updateCatalogContext() {
  const ctxEl = el('catalog-context');
  if (!ctxEl) return;
  const info = GROUP_INFO[state.activeGroup] || GROUP_INFO.stations;
  const count = getActiveGroupList().length;
  const countText = count > 0 ? `${count} target${count === 1 ? '' : 's'}` : 'empty';
  ctxEl.textContent = `${info.fullLabel} (${countText}) — ${info.shortDesc} · Tap any dot for details`;
}

function syncGroupPills() {
  document.querySelectorAll('[data-group]').forEach((btn) => {
    const grp = btn.dataset.group;
    btn.classList.toggle('is-active', grp === state.activeGroup);
    const countSpan = btn.querySelector('.seg-count');
    if (countSpan) {
      const len = state.groups[grp]?.satellites?.length || 0;
      countSpan.textContent = len > 0 ? `·${len}` : '';
    }
  });
  updateCatalogContext();
}

function syncPinChips() {
  document.querySelectorAll('[data-pin-norad]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.pinNorad === state.selectedSatId);
  });
}

function setInfoPanelOpen(open) {
  state.infoPanelOpen = Boolean(open);
  const panel = el('target-info-panel');
  const pill = el('target-info-pill');
  const mobBtn = el('mob-telemetry-btn');
  const mobHint = el('mob-info-hint');

  if (panel) {
    panel.classList.toggle('is-collapsed', !state.infoPanelOpen);
    panel.setAttribute('aria-hidden', state.infoPanelOpen ? 'false' : 'true');
  }
  if (pill) {
    pill.hidden = state.infoPanelOpen;
  }
  if (mobBtn) {
    mobBtn.setAttribute('aria-expanded', state.infoPanelOpen ? 'true' : 'false');
  }
  if (mobHint) {
    mobHint.textContent = state.infoPanelOpen ? 'Info ▾' : 'Info ▴';
  }
}

async function switchGroup(group) {
  state.activeGroup = group;
  syncGroupPills();
  await ensureGroupLoaded(group);
  syncGroupPills();
  updateEpochBadge();
  updateWarningBanner();

  const list = getActiveGroupList();
  if (group === 'custom' && list.length === 0) {
    openModal('custom-modal');
    return;
  }

  // Keep current target if present in this group, otherwise select first
  if (list.length > 0 && !list.some((s) => s.id === state.selectedSatId)) {
    selectSatellite(list[0].id);
  } else {
    refreshAllViews(true);
  }
}

function selectSatellite(satId, { openInfo = false } = {}) {
  if (!state.satellitesById.has(satId)) return;
  state.selectedSatId = satId;
  state.selectedPassId = null;
  state.lastGeoTrackSatId = null;
  syncPinChips();
  el('search-dropdown').hidden = true;

  if (openInfo) {
    setInfoPanelOpen(true);
  }

  const sat = getSelectedSatellite();
  if (sat && mapRenderer && state.prefs.projection === 'globe') {
    const st = propagateSatellite(sat, new Date(state.simMs), null, { includeRangeRate: false });
    if (st) mapRenderer.centerOn(st.latDeg, st.lonDeg);
  }

  recomputePasses();
  refreshAllViews(true);
}

function recomputePasses() {
  const sat = getSelectedSatellite();
  if (!sat) {
    state.passResult = null;
    renderPassList();
    return;
  }

  state.passResult = predictPasses(sat, state.observer, {
    startDate: new Date(),
    hours: 72,
    minElevationDeg: 0,
    coarseStepSec: 30,
    arcStepSec: 8,
  });

  if (state.passResult.status === 'ok' && state.passResult.passes.length > 0) {
    const filtered = getFilteredPasses();
    const stillValid = filtered.some((p) => p.id === state.selectedPassId);
    if (!stillValid) {
      state.selectedPassId = (filtered[0] || state.passResult.passes[0]).id;
    }
  } else {
    state.selectedPassId = null;
  }

  renderPassList();
  updateCountdownBanner();
}

function scheduleRecomputePasses() {
  clearTimeout(state.passDebounceTimer);
  state.passDebounceTimer = setTimeout(() => recomputePasses(), 300);
}

function getFilteredPasses() {
  if (!state.passResult || state.passResult.status !== 'ok') return [];
  const minEl = state.prefs.minElevationDeg;
  const filterMode = state.prefs.visibilityFilter || 'all';

  return state.passResult.passes.filter((p) => {
    if (p.maxElDeg < minEl) return false;
    if (filterMode === 'visible') {
      return p.visibility === 'visible' && p.maxSunlitTwilightElDeg >= minEl;
    }
    if (filterMode === 'naked-eye') {
      return (
        p.visibility === 'visible' &&
        p.maxSunlitTwilightElDeg >= minEl &&
        p.nakedEyeVisible
      );
    }
    return true;
  });
}

function getSelectedPass() {
  if (!state.passResult || state.passResult.status !== 'ok') return null;
  return (
    state.passResult.passes.find((p) => p.id === state.selectedPassId) ||
    getFilteredPasses()[0] ||
    null
  );
}

function createGearBadge(viewing) {
  const badge = document.createElement('span');
  badge.className = `gear-badge gear-${viewing.tier}`;
  badge.textContent = viewing.label;
  badge.title = `Estimated viewing requirement: ${viewing.gear}`;
  return badge;
}

function renderPassList() {
  const container = el('pass-list');
  container.textContent = '';

  const res = state.passResult;
  if (!res) {
    const empty = document.createElement('div');
    empty.className = 'pass-empty';
    empty.textContent = 'Select a satellite to compute upcoming passes.';
    container.appendChild(empty);
    return;
  }

  if (res.status === 'geostationary') {
    const box = document.createElement('div');
    box.className = 'pass-empty';
    const look = res.fixedLook;
    if (look && look.elevationDeg >= 0) {
      const summary = document.createElement('div');
      summary.textContent = `Geostationary (fixed sky position): Az ${look.azimuthDeg.toFixed(1)}° · El ${look.elevationDeg.toFixed(1)}° · Range ${Math.round(look.rangeKm).toLocaleString()} km`;
      box.appendChild(summary);
      if (Number.isFinite(res.fixedMag) && res.fixedViewing) {
        const magRow = document.createElement('div');
        magRow.style.cssText = 'margin-top: 8px; display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: center;';
        const magLabel = document.createElement('span');
        magLabel.className = 'mono';
        magLabel.style.fontSize = '11px';
        magLabel.textContent = `Est. Mag ${formatMagnitude(res.fixedMag, res.isEstimatedMag)}`;
        magRow.appendChild(magLabel);
        magRow.appendChild(createGearBadge(res.fixedViewing));
        box.appendChild(magRow);
      }
    } else if (look) {
      box.textContent = `Geostationary satellite is permanently below your horizon (El ${look.elevationDeg.toFixed(1)}° from ${state.observer.name}).`;
    } else {
      box.textContent = 'Geostationary target (fixed sky azimuth/elevation).';
    }
    container.appendChild(box);
    return;
  }

  if (res.status === 'never-visible') {
    const box = document.createElement('div');
    box.className = 'pass-empty';
    box.textContent = `Orbit never rises above the horizon at ${Math.abs(state.observer.lat).toFixed(1)}° latitude (inclination ${res.inclinationDeg.toFixed(1)}°).`;
    container.appendChild(box);
    return;
  }

  if (res.status === 'propagation-error') {
    const box = document.createElement('div');
    box.className = 'pass-empty';
    box.textContent = 'Unable to propagate orbital elements for this target (stale or decayed).';
    container.appendChild(box);
    return;
  }

  const passes = getFilteredPasses();
  if (passes.length === 0) {
    const box = document.createElement('div');
    box.className = 'pass-empty';
    const filterMode = state.prefs.visibilityFilter || 'all';
    if (filterMode === 'naked-eye') {
      box.textContent =
        'No naked-eye visible passes (Mag ≤ 4) match your filters in the next 72 hours. Try switching filter to "Visible Only" (for binoculars/telescope) or "All Passes".';
    } else if (filterMode === 'visible') {
      box.textContent =
        'No twilight-visible passes match your current filters in the next 72 hours. Try switching filter to "All Passes" or lowering minimum elevation.';
    } else {
      box.textContent = 'No passes exceed the minimum peak elevation in the next 72 hours.';
    }
    container.appendChild(box);
    return;
  }

  for (const pass of passes) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'pass-card';
    if (pass.id === state.selectedPassId) card.classList.add('is-selected');

    const top = document.createElement('div');
    top.className = 'pass-card-top';

    const timeMain = document.createElement('span');
    timeMain.className = 'pass-time-main mono';
    timeMain.textContent = formatDateTime(pass.aosMs, { withDate: true, withTz: true });

    const badges = document.createElement('div');
    badges.className = 'pass-badges';

    if (pass.inProgress) {
      const liveBadge = document.createElement('span');
      liveBadge.className = 'vis-badge vis-live';
      liveBadge.textContent = 'Active';
      badges.appendChild(liveBadge);
    }

    const visBadge = document.createElement('span');
    visBadge.className = `vis-badge vis-${pass.visibility}`;
    visBadge.textContent =
      pass.visibility === 'visible' && pass.partialEclipse
        ? 'Visible (Partial)'
        : pass.visibility;
    badges.appendChild(visBadge);

    if (pass.viewing) {
      badges.appendChild(createGearBadge(pass.viewing));
    }

    top.appendChild(timeMain);
    top.appendChild(badges);

    const meta = document.createElement('div');
    meta.className = 'pass-card-meta mono';

    const peakEl = document.createElement('span');
    const magPart = Number.isFinite(pass.bestMag)
      ? ` · Mag ${formatMagnitude(pass.bestMag, pass.isEstimatedMag)}`
      : '';
    peakEl.textContent = `Max ${pass.maxElDeg.toFixed(0)}° @ ${formatDateTime(pass.tcaMs)}${magPart}`;

    const dirEl = document.createElement('span');
    dirEl.textContent = `${pass.compassSummary} · ${formatDuration(pass.durationSec)}`;

    meta.appendChild(peakEl);
    meta.appendChild(dirEl);

    const jumpRow = document.createElement('div');
    jumpRow.className = 'pass-jump-row mono';
    const losSpan = document.createElement('span');
    losSpan.textContent = `LOS ${formatDateTime(pass.losMs)}`;
    const hintSpan = document.createElement('span');
    hintSpan.textContent = `Click to preview (${state.jumpMode.toUpperCase()})`;
    jumpRow.appendChild(losSpan);
    jumpRow.appendChild(hintSpan);

    card.appendChild(top);
    card.appendChild(meta);
    card.appendChild(jumpRow);

    card.addEventListener('click', () => {
      state.selectedPassId = pass.id;
      const targetMs = state.jumpMode === 'tca' ? pass.tcaMs : pass.aosMs;
      jumpSimulationTo(targetMs);
      renderPassList();
    });

    container.appendChild(card);
  }
}

function jumpSimulationTo(targetMs) {
  state.simMs = targetMs;
  state.isPlaying = false;
  el('time-play').textContent = 'Play';
  const sliderVal = Math.round((targetMs - Date.now()) / 60_000);
  const scrubber = el('time-scrubber');
  scrubber.value = String(Math.max(-1440, Math.min(1440, sliderVal)));
  refreshAllViews(true);
}

function updateCountdownBanner() {
  const labelEl = el('next-pass-label');
  const valEl = el('next-pass-countdown');
  const skySummary = el('sky-pass-summary');

  const selectedPass = getSelectedPass();
  skySummary.textContent = selectedPass
    ? `${selectedPass.compassSummary} · Max ${selectedPass.maxElDeg.toFixed(0)}°`
    : '--';

  if (!state.passResult || state.passResult.status !== 'ok') {
    labelEl.textContent = 'Next Visible Pass';
    valEl.textContent = '--';
    return;
  }

  const now = Date.now();
  const nextVis = state.passResult.passes.find(
    (p) => p.visibility === 'visible' && p.losMs > now && p.maxSunlitTwilightElDeg >= state.prefs.minElevationDeg
  );
  if (nextVis) {
    labelEl.textContent = `Next Visible (${nextVis.maxElDeg.toFixed(0)}°)`;
    valEl.textContent = `${formatCountdown(nextVis.aosMs, now)} · ${formatDateTime(nextVis.aosMs, { withDate: true, withTz: true })}`;
    valEl.style.color = 'var(--amber)';
    return;
  }

  const nextAny = state.passResult.passes.find((p) => p.losMs > now);
  if (nextAny) {
    labelEl.textContent = `Next Overhead (${nextAny.visibility})`;
    valEl.textContent = `${formatCountdown(nextAny.aosMs, now)} · ${nextAny.maxElDeg.toFixed(0)}°`;
    valEl.style.color = 'var(--cyan)';
  } else {
    labelEl.textContent = 'Next Visible Pass';
    valEl.textContent = 'None in 72h';
    valEl.style.color = 'var(--text-muted)';
  }
}

function refreshGeometryIfNeeded(selectedSat, force = false) {
  const simDate = new Date(state.simMs);
  const nowPerf = performance.now();

  const needTrack =
    force ||
    state.lastGeoTrackSatId !== selectedSat?.id ||
    (state.speed === 1 && Math.abs(state.simMs - state.lastGeoTrackSimMs) >= 30_000) ||
    (state.speed > 1 && nowPerf - state.lastScrubGeometryAt >= 120);

  if (needTrack && selectedSat) {
    state.groundTrack = computeGroundTrack(selectedSat, simDate);
    state.lastGeoTrackSimMs = state.simMs;
    state.lastGeoTrackSatId = selectedSat.id;
    state.lastScrubGeometryAt = nowPerf;
  }

  const needTerm =
    force ||
    !state.terminator ||
    Math.abs(state.simMs - state.lastTerminatorSimMs) >= 60_000;

  if (needTerm) {
    state.terminator = computeTerminatorPolygon(simDate, 2);
    state.lastTerminatorSimMs = state.simMs;
  }
}

function refreshAllViews(forceGeometry = false) {
  const simDate = new Date(state.simMs);
  const observerGd = makeObserverGd(state.observer.lat, state.observer.lon, state.observer.alt);
  const selectedSat = getSelectedSatellite();

  refreshGeometryIfNeeded(selectedSat, forceGeometry);

  const displaySats = getActiveGroupList();
  // Always include selectedSat even if opened via pin/search
  const satList =
    selectedSat && !displaySats.some((s) => s.id === selectedSat.id)
      ? [selectedSat, ...displaySats]
      : displaySats;

  const propagatedItems = [];
  let selectedState = null;

  for (const sat of satList) {
    const isSel = selectedSat && sat.id === selectedSat.id;
    const prop = propagateSatellite(sat, simDate, isSel ? observerGd : null, {
      includeRangeRate: isSel,
      solar: state.terminator,
    });
    if (prop) {
      const orbitInfo = classifyOrbit(sat);
      propagatedItems.push({
        id: sat.id,
        name: sat.name,
        noradId: sat.noradId,
        group: sat.group,
        isGeostationary: orbitInfo.isGeostationary,
        propagated: prop,
      });
      if (isSel) selectedState = prop;
    }
  }

  if (selectedState) {
    state.footprint = computeFootprintPolygon(
      selectedState.latDeg,
      selectedState.lonDeg,
      selectedState.altitudeKm
    );
  } else {
    state.footprint = null;
  }

  // Update telemetry HUD & mobile bar
  updateTelemetryHud(selectedSat, selectedState);
  const tzCtx = getActiveTimeZoneContext(state.simMs);
  el('sim-clock').textContent = formatTimeInZone(state.simMs, tzCtx.timeZone, {
    withDate: true,
    withSeconds: true,
    withTz: false,
  });
  syncTimeZoneToggle();

  if (mapRenderer) {
    mapRenderer.update({
      satellites: propagatedItems,
      selectedSatId: selectedSat?.id || null,
      groundTrack: state.groundTrack,
      footprint: state.footprint,
      terminator: state.terminator,
      observer: state.observer,
    });
  }

  if (skyRenderer) {
    skyRenderer.update({
      pass: getSelectedPass(),
      liveLook: selectedState
        ? {
            azimuthDeg: selectedState.azimuthDeg,
            elevationDeg: selectedState.elevationDeg,
            rangeKm: selectedState.rangeKm,
          }
        : null,
      timeZone: tzCtx.timeZone,
      tzAbbr: tzCtx.abbr,
      satName: selectedSat?.name || '',
    });
  }
}

function updateTelemetryHud(sat, st) {
  if (!sat) return;
  const orbit = classifyOrbit(sat);
  const desc = describeSatellite(sat, st, orbit);

  el('hud-sat-name').textContent = sat.name;
  el('pill-sat-name').textContent = sat.name;
  el('hud-sat-id').textContent = `#${sat.noradId} · ${orbit.regime}`;
  el('info-role-badge').textContent = desc.role;
  el('info-description').textContent = desc.description;
  el('info-meta').textContent = [
    desc.operator,
    desc.launchYear ? `Launched ${desc.launchYear}` : null,
    desc.orbitSummary,
  ]
    .filter(Boolean)
    .join(' · ');

  const periodMin = sat.meanMotion > 0 ? 1440 / sat.meanMotion : 0;
  el('hud-period').textContent =
    periodMin > 180
      ? `${(periodMin / 60).toFixed(1)}h / ${sat.inclination.toFixed(1)}°`
      : `${Math.round(periodMin)}m / ${sat.inclination.toFixed(1)}°`;
  el('hud-footprint').textContent = state.footprint
    ? `${Math.round(state.footprint.radiusKm).toLocaleString()} km`
    : '--';

  el('mob-sat-name').textContent = sat.name;

  if (!st) {
    el('hud-latlon').textContent = 'Error / Decayed';
    el('hud-alt').textContent = '--';
    el('hud-speed').textContent = '--';
    el('hud-azel').textContent = '--';
    el('hud-range').textContent = '--';
    el('hud-illum').textContent = '--';
    el('hud-mag').textContent = '--';
    el('mob-sat-coords').textContent = 'Propagation unavailable';
    el('mob-sat-status').textContent = '--';
    return;
  }

  el('hud-latlon').textContent = formatLatLon(st.latDeg, st.lonDeg);
  el('hud-alt').textContent = `${st.altitudeKm.toFixed(1)} km`;
  el('hud-speed').textContent = `${st.orbitalSpeedKmS.toFixed(2)} km/s`;

  const azElEl = el('hud-azel');
  azElEl.textContent = `${st.azimuthDeg.toFixed(1)}° / ${st.elevationDeg.toFixed(1)}°`;
  azElEl.className = `hud-val ${st.elevationDeg >= 0 ? 'is-up' : ''}`;

  const rrSign = st.rangeRateKmS !== null && st.rangeRateKmS >= 0 ? '+' : '';
  const rrText = st.rangeRateKmS !== null ? `${rrSign}${st.rangeRateKmS.toFixed(2)} km/s` : '--';
  el('hud-range').textContent = `${Math.round(st.rangeKm).toLocaleString()} km (${rrText})`;

  const illumEl = el('hud-illum');
  illumEl.textContent =
    st.illumination === 'sunlit'
      ? 'Sunlit'
      : st.illumination === 'penumbra'
      ? `Penumbra (${Math.round((1 - st.shadowFraction) * 100)}%)`
      : 'Eclipsed';
  illumEl.className = `hud-val ${st.sunlit ? 'is-sunlit' : 'is-eclipsed'}`;

  const magEl = el('hud-mag');
  if (st.elevationDeg <= 0) {
    magEl.textContent = 'Below horizon';
  } else if (!st.sunlit) {
    magEl.textContent = 'Eclipsed (Shadow)';
  } else {
    const { stdMag, isEstimated } = getStandardMagnitude(sat);
    const observerGd = makeObserverGd(state.observer.lat, state.observer.lon, state.observer.alt || 0);
    const simDate = new Date(state.simMs);
    const solar = getSolarPosition(simDate);
    const magInfo = computeApparentMagnitude(st, observerGd, stdMag, solar);
    if (magInfo) {
      const solarElDeg = getObserverSolarElevationDeg(simDate, observerGd, solar);
      const magStr = `Mag ${formatMagnitude(magInfo.magnitude, isEstimated)}`;
      if (solarElDeg >= -6) {
        magEl.textContent = `${magStr} (Daylight)`;
      } else {
        const vq = classifyViewingQuality(magInfo.magnitude, solarElDeg);
        magEl.textContent = vq ? `${magStr} (${vq.shortLabel})` : magStr;
      }
    } else {
      magEl.textContent = '--';
    }
  }

  el('mob-sat-coords').textContent = `Alt ${st.altitudeKm.toFixed(0)} km · El ${st.elevationDeg.toFixed(1)}°`;
  el('mob-sat-status').textContent = st.sunlit ? 'Sunlit' : 'Eclipsed';
}

function startLoops() {
  const MAX_FRAME_DT_MS = 100;

  if (slowIntervalId) clearInterval(slowIntervalId);
  slowIntervalId = setInterval(() => {
    if (state.isPlaying && state.speed === 1) {
      state.simMs += 500;
      refreshAllViews(false);
    }
    updateCountdownBanner();
  }, 500);

  const stepFrame = (now) => {
    const rawDt = now - state.lastFrameMs;
    state.lastFrameMs = now;
    if (state.isPlaying && state.speed > 1) {
      const dt = Math.max(0, Math.min(rawDt, MAX_FRAME_DT_MS));
      if (dt > 0) {
        state.simMs += dt * state.speed;
        const offsetMin = Math.round((state.simMs - Date.now()) / 60_000);
        if (offsetMin >= -1440 && offsetMin <= 1440) {
          el('time-scrubber').value = String(offsetMin);
        }
        refreshAllViews(false);
      }
    }
    rafId = requestAnimationFrame(stepFrame);
  };
  rafId = requestAnimationFrame(stepFrame);
}

function renderSearchDropdown(query, { showAllActive = false } = {}) {
  const dd = el('search-dropdown');
  dd.textContent = '';
  const q = query.trim().toLowerCase();
  if (!q && !showAllActive) {
    dd.hidden = true;
    return;
  }

  const simDate = new Date(state.simMs);
  const observerGd = makeObserverGd(state.observer.lat, state.observer.lon, state.observer.alt);

  const rawPool = !q
    ? getActiveGroupList()
    : getAllUniqueSatellites().filter((s) => {
        const desc = describeSatellite(s);
        return (
          s.name.toLowerCase().includes(q) ||
          String(s.noradId).includes(q) ||
          s.objectId.toLowerCase().includes(q) ||
          desc.role.toLowerCase().includes(q) ||
          desc.operator.toLowerCase().includes(q)
        );
      });

  const enriched = rawPool.map((sat) => {
    const st = propagateSatellite(sat, simDate, observerGd, {
      includeRangeRate: false,
      solar: state.terminator,
    });
    const elDeg = st ? st.elevationDeg : -90;
    const isOverhead = Boolean(st && elDeg >= 0);
    return {
      sat,
      elDeg,
      isOverhead,
      desc: describeSatellite(sat, st),
    };
  });

  if (!q) {
    enriched.sort((a, b) => {
      if (a.isOverhead !== b.isOverhead) return a.isOverhead ? -1 : 1;
      if (a.isOverhead && b.isOverhead) return b.elDeg - a.elDeg;
      return a.sat.name.localeCompare(b.sat.name);
    });
  }

  const matches = enriched.slice(0, !q ? 100 : 30);

  const head = document.createElement('div');
  head.className = 'search-group-head';
  const headLeft = document.createElement('span');
  const activeMeta = GROUP_INFO[state.activeGroup] || GROUP_INFO.stations;
  headLeft.textContent = !q
    ? `${activeMeta.fullLabel} (${rawPool.length})`
    : `Matches (${rawPool.length})`;
  const headRight = document.createElement('span');
  headRight.className = 'mono';
  headRight.textContent = !q ? 'Overhead first' : 'All loaded';
  head.appendChild(headLeft);
  head.appendChild(headRight);
  dd.appendChild(head);

  if (matches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'search-item';
    empty.textContent = !q
      ? 'No targets in this catalog yet.'
      : 'No matching targets in loaded catalogs.';
    dd.appendChild(empty);
    dd.hidden = false;
    return;
  }

  for (const entry of matches) {
    const { sat, isOverhead, elDeg, desc } = entry;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'search-item';
    if (sat.id === state.selectedSatId) item.classList.add('is-selected');

    const mainCol = document.createElement('div');
    mainCol.className = 'search-item-main';
    const nameSpan = document.createElement('span');
    nameSpan.className = 'search-item-name';
    nameSpan.textContent = sat.name;
    const roleSpan = document.createElement('span');
    roleSpan.className = 'search-item-role';
    roleSpan.textContent = desc.role;
    mainCol.appendChild(nameSpan);
    mainCol.appendChild(roleSpan);

    const metaCol = document.createElement('div');
    metaCol.className = 'search-item-meta';
    if (isOverhead) {
      const ov = document.createElement('span');
      ov.className = 'overhead-tag mono';
      ov.textContent = `OVERHEAD ${elDeg.toFixed(0)}°`;
      metaCol.appendChild(ov);
    }
    const idSpan = document.createElement('span');
    idSpan.className = 'search-item-id mono';
    idSpan.textContent = `#${sat.noradId}`;
    metaCol.appendChild(idSpan);

    item.appendChild(mainCol);
    item.appendChild(metaCol);
    item.addEventListener('click', () => {
      if (sat.group && state.groups[sat.group] && sat.group !== state.activeGroup) {
        state.activeGroup = sat.group;
        syncGroupPills();
        updateEpochBadge();
      }
      selectSatellite(sat.id, { openInfo: true });
    });
    dd.appendChild(item);
  }
  dd.hidden = false;
}

let pendingModalPlace = null;

function openModal(id) {
  if (id === 'location-modal') {
    el('loc-lat').value = state.observer.lat.toFixed(4);
    el('loc-lon').value = state.observer.lon.toFixed(4);
    el('loc-alt').value = Math.round(state.observer.alt || 0);
    el('loc-name').value = state.observer.name || '';
    el('loc-error').hidden = true;
    pendingModalPlace = {
      lat: state.observer.lat,
      lon: state.observer.lon,
      timezone: state.observer.timezone || null,
    };
    const searchInput = el('loc-search-input');
    if (searchInput) searchInput.value = '';
    const searchStatus = el('loc-search-status');
    if (searchStatus) {
      searchStatus.textContent = '';
      searchStatus.hidden = true;
    }
    const searchResults = el('loc-search-results');
    if (searchResults) {
      searchResults.textContent = '';
      searchResults.hidden = true;
    }
  } else if (id === 'custom-modal') {
    el('custom-error').hidden = true;
    renderSavedCustomList();
  } else if (id === 'tonight-modal') {
    const nakedToggle = el('tonight-naked-eye');
    if (nakedToggle) {
      nakedToggle.checked = Boolean(state.prefs.tonightNakedEyeOnly);
    }
    runVisibleTonightScan();
  }
  el(id).hidden = false;
}

function closeModal(id) {
  el(id).hidden = true;
}

async function runVisibleTonightScan() {
  const infoEl = el('tonight-window-info');
  const listEl = el('tonight-list');
  const nakedEyeOnly = Boolean(state.prefs.tonightNakedEyeOnly);
  infoEl.textContent = 'Loading bright satellite catalog & scanning twilight windows...';
  listEl.textContent = '';

  await Promise.all([ensureGroupLoaded('stations'), ensureGroupLoaded('visual')]);

  const pool = [
    ...state.groups.stations.satellites,
    ...state.groups.visual.satellites,
    ...state.groups.custom.satellites,
  ];

  const { darkWindows, sightings } = scanVisibleTonight(pool, state.observer, {
    startDate: new Date(),
    hours: 24,
    minElevationDeg: state.prefs.minElevationDeg,
    maxSatellites: 30,
    nakedEyeOnly,
  });

  const tzCtx = getActiveTimeZoneContext(Date.now());
  if (darkWindows.length === 0) {
    infoEl.textContent = 'No astronomical/civil twilight darkness (solar elevation < -6°) in the next 24 hours.';
  } else {
    const winText = darkWindows
      .map(
        (w) =>
          `${formatTimeInZone(w.startMs, tzCtx.timeZone, { withDate: true })} → ${formatTimeInZone(w.endMs, tzCtx.timeZone)}`
      )
      .join(' | ');
    infoEl.textContent = `Dark sky window(s) (${tzCtx.abbr}): ${winText}`;
  }

  if (sightings.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pass-empty';
    empty.textContent = nakedEyeOnly
      ? `No naked-eye visible passes (Mag ≤ 4) ≥ ${state.prefs.minElevationDeg}° found over the next 24 hours. Uncheck "Naked eye only" to see binocular/telescope targets.`
      : `No visible passes ≥ ${state.prefs.minElevationDeg}° found over the next 24 hours.`;
    listEl.appendChild(empty);
    return;
  }

  for (const pass of sightings.slice(0, 25)) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'tonight-row';

    const left = document.createElement('div');
    left.style.display = 'flex';
    left.style.flexDirection = 'column';
    left.style.gap = '2px';

    const title = document.createElement('span');
    title.style.fontWeight = '600';
    title.textContent = `${pass.satName} (#${pass.noradId})`;

    const sub = document.createElement('span');
    sub.className = 'mono';
    sub.style.fontSize = '11px';
    sub.style.color = 'var(--text-muted)';
    const magText = Number.isFinite(pass.bestMag)
      ? ` · Mag ${formatMagnitude(pass.bestMag, pass.isEstimatedMag)}`
      : '';
    sub.textContent = `${formatDateTime(pass.aosMs, { withDate: true, withTz: true })} · ${pass.compassSummary} · ${formatDuration(pass.durationSec)}${magText}`;

    left.appendChild(title);
    left.appendChild(sub);

    const rightWrap = document.createElement('div');
    rightWrap.style.cssText = 'display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; justify-content: flex-end; flex-shrink: 0;';

    if (pass.viewing) {
      rightWrap.appendChild(createGearBadge(pass.viewing));
    }

    const right = document.createElement('span');
    right.className = 'vis-badge vis-visible mono';
    right.textContent = `Max ${pass.maxElDeg.toFixed(0)}°`;
    rightWrap.appendChild(right);

    row.appendChild(left);
    row.appendChild(rightWrap);

    row.addEventListener('click', () => {
      closeModal('tonight-modal');
      selectSatellite(pass.satId);
      state.selectedPassId = pass.id;
      jumpSimulationTo(state.jumpMode === 'tca' ? pass.tcaMs : pass.aosMs);
      renderPassList();
    });

    listEl.appendChild(row);
  }
}

function renderSavedCustomList() {
  const container = el('custom-saved-list');
  container.textContent = '';
  const payloads = loadCustomRawPayloads();
  if (payloads.length === 0) return;

  const heading = document.createElement('div');
  heading.className = 'field-label';
  heading.textContent = `Saved Custom Payloads (${payloads.length})`;
  container.appendChild(heading);

  payloads.forEach((raw, idx) => {
    let label = `Payload #${idx + 1}`;
    try {
      const items = parseCustomInput(raw);
      label = items.map((s) => `${s.name} (#${s.noradId})`).join(', ');
    } catch {
      // ignore
    }

    const row = document.createElement('div');
    row.className = 'tonight-row';
    row.style.cursor = 'default';

    const span = document.createElement('span');
    span.className = 'mono';
    span.style.fontSize = '11px';
    span.textContent = label;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn';
    delBtn.textContent = 'Remove';
    delBtn.addEventListener('click', () => {
      const next = loadCustomRawPayloads();
      next.splice(idx, 1);
      saveCustomRawPayloads(next);
      loadSavedCustomGroup();
      renderSavedCustomList();
      refreshAllViews(true);
    });

    row.appendChild(span);
    row.appendChild(delBtn);
    container.appendChild(row);
  });
}

function populatePresetCities() {
  const container = el('preset-cities');
  container.textContent = '';
  for (const city of PRESET_CITIES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'city-btn';
    btn.textContent = city.name;
    btn.addEventListener('click', () => {
      el('loc-lat').value = city.lat.toFixed(4);
      el('loc-lon').value = city.lon.toFixed(4);
      el('loc-alt').value = String(city.alt);
      el('loc-name').value = city.name;
      pendingModalPlace = {
        lat: city.lat,
        lon: city.lon,
        timezone: city.timezone || null,
      };
    });
    container.appendChild(btn);
  }
}

let locSearchSeq = 0;
let locSearchDebounceTimer = null;

async function performLocationSearch(rawQuery, { immediate = false } = {}) {
  const query = String(rawQuery || '').trim();
  const statusEl = el('loc-search-status');
  const resultsEl = el('loc-search-results');
  const errEl = el('loc-error');

  if (query.length < 2) {
    locSearchSeq += 1;
    resultsEl.textContent = '';
    resultsEl.hidden = true;
    if (immediate && query.length > 0) {
      statusEl.textContent = 'Enter at least 2 characters to search.';
      statusEl.hidden = false;
    } else {
      statusEl.textContent = '';
      statusEl.hidden = true;
    }
    return;
  }

  const seq = ++locSearchSeq;
  statusEl.textContent = 'Searching cities...';
  statusEl.hidden = false;

  const { results, source } = await searchPlaces(query);
  if (seq !== locSearchSeq) return;

  resultsEl.textContent = '';
  if (!results || results.length === 0) {
    resultsEl.hidden = true;
    statusEl.textContent = 'No matching cities or places found. Try another spelling or enter coordinates manually.';
    statusEl.hidden = false;
    return;
  }

  statusEl.textContent =
    source === 'offline'
      ? 'Offline city matches (live search unavailable) — select a place:'
      : 'Select a place to fill coordinates:';
  statusEl.hidden = false;

  for (const place of results) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'loc-result-row';

    const mainCol = document.createElement('div');
    mainCol.className = 'loc-result-main';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'loc-result-name';
    nameSpan.textContent = place.displayName || place.name;
    mainCol.appendChild(nameSpan);

    if (place.detail) {
      const detailSpan = document.createElement('span');
      detailSpan.className = 'loc-result-detail';
      detailSpan.textContent = place.detail;
      mainCol.appendChild(detailSpan);
    }

    const coordSpan = document.createElement('span');
    coordSpan.className = 'loc-result-coords mono';
    coordSpan.textContent = `${place.lat.toFixed(2)}°, ${place.lon.toFixed(2)}°`;

    row.appendChild(mainCol);
    row.appendChild(coordSpan);

    row.addEventListener('click', () => {
      el('loc-lat').value = place.lat.toFixed(4);
      el('loc-lon').value = place.lon.toFixed(4);
      el('loc-alt').value = String(Math.round(place.alt || 0));
      el('loc-name').value = place.displayName || place.name;
      pendingModalPlace = {
        lat: place.lat,
        lon: place.lon,
        timezone: place.timezone || null,
      };
      errEl.hidden = true;
      resultsEl.textContent = '';
      resultsEl.hidden = true;
      statusEl.textContent = `Selected ${place.displayName || place.name} — click Save Location to apply.`;
      statusEl.hidden = false;
    });

    resultsEl.appendChild(row);
  }
  resultsEl.hidden = false;
}

let tzLookupSeq = 0;

async function ensureObserverTimeZone() {
  if (isValidTimeZone(state.observer?.timezone)) return;
  const seq = ++tzLookupSeq;
  const targetLat = state.observer.lat;
  const targetLon = state.observer.lon;
  const { timezone } = await resolveTimeZoneForCoords(targetLat, targetLon);
  if (
    seq !== tzLookupSeq ||
    !timezone ||
    Math.abs(state.observer.lat - targetLat) > 1e-4 ||
    Math.abs(state.observer.lon - targetLon) > 1e-4
  ) {
    return;
  }
  state.observer = saveObserverLocation({ ...state.observer, timezone });
  syncTimeZoneToggle();
  renderPassList();
  updateCountdownBanner();
  refreshAllViews(false);
}

function applyObserverLocation(loc) {
  tzLookupSeq += 1;
  state.observer = saveObserverLocation(loc);
  el('location-label').textContent = state.observer.name;
  syncTimeZoneToggle();
  updateWarningBanner();
  recomputePasses();
  refreshAllViews(true);
  ensureObserverTimeZone();
}

function wireEvents() {
  // Group switcher
  document.querySelectorAll('[data-group]').forEach((btn) => {
    btn.addEventListener('click', () => switchGroup(btn.dataset.group));
  });

  // Quick target pins
  document.querySelectorAll('[data-pin-norad]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.pinNorad;
      const targetGroup = btn.dataset.pinGroup;
      if (targetGroup && state.groups[targetGroup].satellites.length === 0) {
        await ensureGroupLoaded(targetGroup);
      }
      if (targetGroup && state.activeGroup !== targetGroup) {
        state.activeGroup = targetGroup;
        syncGroupPills();
        updateEpochBadge();
      }
      selectSatellite(targetId);
    });
  });

  // Search box & Browse active catalog button
  const searchInput = el('sat-search');
  searchInput.addEventListener('input', (e) => renderSearchDropdown(e.target.value, { showAllActive: true }));
  searchInput.addEventListener('focus', (e) => {
    renderSearchDropdown(e.target.value, { showAllActive: true });
  });
  el('browse-group-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const dd = el('search-dropdown');
    if (!dd.hidden && !searchInput.value.trim()) {
      dd.hidden = true;
    } else {
      renderSearchDropdown(searchInput.value, { showAllActive: true });
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      el('search-dropdown').hidden = true;
    }
  });

  // Target Info Panel / mobile bottom sheet controls
  el('target-info-close')?.addEventListener('click', () => setInfoPanelOpen(false));
  el('target-info-pill')?.addEventListener('click', () => setInfoPanelOpen(true));
  el('mob-telemetry-btn')?.addEventListener('click', () => {
    if (el('app-shell').dataset.mobileTab !== 'map') {
      switchMobileTab('map');
      setInfoPanelOpen(true);
    } else {
      setInfoPanelOpen(!state.infoPanelOpen);
    }
  });
  el('info-passes-btn')?.addEventListener('click', () => {
    if (window.innerWidth <= 960) {
      switchMobileTab('passes');
      setInfoPanelOpen(false);
    } else {
      el('pass-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  });
  el('info-sky-btn')?.addEventListener('click', () => {
    if (window.innerWidth <= 960) {
      switchMobileTab('sky');
      setInfoPanelOpen(false);
    }
  });

  // Topbar actions
  el('refresh-btn').addEventListener('click', async () => {
    await ensureGroupLoaded(state.activeGroup, { force: true });
    recomputePasses();
    refreshAllViews(true);
  });
  el('location-btn').addEventListener('click', () => openModal('location-modal'));
  el('warning-action-btn').addEventListener('click', () => openModal('location-modal'));
  el('warning-dismiss-btn').addEventListener('click', () => {
    state.warningDismissed = true;
    el('warning-banner').hidden = true;
  });
  el('tonight-btn').addEventListener('click', () => openModal('tonight-modal'));
  el('open-custom-btn')?.addEventListener('click', () => openModal('custom-modal'));

  // Projection & zoom controls
  document.querySelectorAll('[data-proj]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const proj = btn.dataset.proj;
      state.prefs.projection = proj;
      savePrefs(state.prefs);
      document.querySelectorAll('[data-proj]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.proj === proj)
      );
      mapRenderer?.setProjection(proj);
      if (proj === 'globe') {
        const sat = getSelectedSatellite();
        const st = sat
          ? propagateSatellite(sat, new Date(state.simMs), null, { includeRangeRate: false })
          : null;
        if (st) mapRenderer.centerOn(st.latDeg, st.lonDeg);
      }
    });
  });

  el('zoom-in').addEventListener('click', () => mapRenderer?.adjustZoom(1.3));
  el('zoom-out').addEventListener('click', () => mapRenderer?.adjustZoom(1 / 1.3));
  el('zoom-reset').addEventListener('click', () => mapRenderer?.resetView());
  el('center-sat-btn').addEventListener('click', () => {
    const sat = getSelectedSatellite();
    const st = sat
      ? propagateSatellite(sat, new Date(state.simMs), null, { includeRangeRate: false })
      : null;
    if (st) mapRenderer?.centerOn(st.latDeg, st.lonDeg);
  });

  // Time controls
  el('time-play').addEventListener('click', () => {
    state.isPlaying = !state.isPlaying;
    if (state.isPlaying) state.lastFrameMs = performance.now();
    el('time-play').textContent = state.isPlaying ? 'Pause' : 'Play';
  });

  el('time-now').addEventListener('click', () => {
    state.simMs = Date.now();
    state.isPlaying = true;
    state.speed = 1;
    el('time-play').textContent = 'Pause';
    el('time-scrubber').value = '0';
    document.querySelectorAll('[data-speed]').forEach((b) =>
      b.classList.toggle('is-active', Number(b.dataset.speed) === 1)
    );
    refreshAllViews(true);
  });

  document.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.speed = Number(btn.dataset.speed);
      state.isPlaying = true;
      state.lastFrameMs = performance.now();
      el('time-play').textContent = 'Pause';
      document.querySelectorAll('[data-speed]').forEach((b) =>
        b.classList.toggle('is-active', Number(b.dataset.speed) === state.speed)
      );
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      state.lastFrameMs = performance.now();
    }
  });

  el('time-scrubber').addEventListener('input', (e) => {
    const offsetMin = Number(e.target.value);
    state.simMs = Date.now() + offsetMin * 60_000;
    refreshAllViews(false);
  });

  el('tz-toggle').addEventListener('click', () => {
    const order = ['site', 'device', 'utc'];
    const current = state.prefs.timeZoneMode || 'site';
    const next = order[(order.indexOf(current) + 1) % order.length];
    state.prefs.timeZoneMode = next;
    savePrefs(state.prefs);
    syncTimeZoneToggle();
    renderPassList();
    updateCountdownBanner();
    refreshAllViews(false);
  });

  // Pass filters
  el('filter-visibility').addEventListener('change', (e) => {
    state.prefs.visibilityFilter = e.target.value;
    savePrefs(state.prefs);
    renderPassList();
    updateCountdownBanner();
    refreshAllViews(false);
  });

  el('tonight-naked-eye').addEventListener('change', (e) => {
    state.prefs.tonightNakedEyeOnly = e.target.checked;
    savePrefs(state.prefs);
    runVisibleTonightScan();
  });

  el('loc-search-input').addEventListener('input', (e) => {
    clearTimeout(locSearchDebounceTimer);
    const val = e.target.value;
    if (val.trim().length < 2) {
      performLocationSearch(val);
      return;
    }
    locSearchDebounceTimer = setTimeout(() => {
      performLocationSearch(val);
    }, 300);
  });

  el('loc-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(locSearchDebounceTimer);
      performLocationSearch(e.target.value, { immediate: true });
    }
  });

  el('loc-search-btn').addEventListener('click', () => {
    clearTimeout(locSearchDebounceTimer);
    performLocationSearch(el('loc-search-input').value, { immediate: true });
  });

  el('filter-min-el').addEventListener('change', (e) => {
    state.prefs.minElevationDeg = Number(e.target.value);
    savePrefs(state.prefs);
    renderPassList();
    updateCountdownBanner();
    refreshAllViews(false);
  });

  el('jump-mode-btn').addEventListener('click', () => {
    state.jumpMode = state.jumpMode === 'aos' ? 'tca' : 'aos';
    el('jump-mode-btn').textContent = `Jump: ${state.jumpMode.toUpperCase()}`;
    renderPassList();
  });

  // Mobile tabs
  function switchMobileTab(tab) {
    el('app-shell').dataset.mobileTab = tab;
    document.querySelectorAll('[data-tab]').forEach((b) =>
      b.classList.toggle('is-active', b.dataset.tab === tab)
    );
  }
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchMobileTab(btn.dataset.tab));
  });

  // Modal close buttons & backdrop click
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });

  // Location save + GPS
  el('save-loc-btn').addEventListener('click', () => {
    const lat = Number(el('loc-lat').value);
    const lon = Number(el('loc-lon').value);
    const alt = Number(el('loc-alt').value || 0);
    const name = el('loc-name').value.trim() || `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
    const errEl = el('loc-error');

    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      errEl.textContent = 'Enter a valid latitude (-90 to 90) and longitude (-180 to 180).';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    const matchesPending =
      pendingModalPlace &&
      Math.abs(pendingModalPlace.lat - lat) <= 0.001 &&
      Math.abs(pendingModalPlace.lon - lon) <= 0.001;
    applyObserverLocation({
      name,
      lat,
      lon,
      alt,
      timezone: matchesPending ? pendingModalPlace.timezone : null,
      source: 'manual',
      isDefault: false,
    });
    closeModal('location-modal');
  });

  el('gps-btn').addEventListener('click', () => {
    const errEl = el('loc-error');
    if (!navigator.geolocation) {
      errEl.textContent = 'Browser geolocation is not supported here.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, altitude } = pos.coords;
        applyObserverLocation({
          name: `GPS (${latitude.toFixed(2)}°, ${longitude.toFixed(2)}°)`,
          lat: latitude,
          lon: longitude,
          alt: Number.isFinite(altitude) ? altitude : 0,
          timezone: getDeviceTimeZone(),
          source: 'gps',
          isDefault: false,
        });
        closeModal('location-modal');
      },
      (err) => {
        errEl.textContent = `GPS unavailable (${err.message}). Enter coordinates or pick a city below.`;
        errEl.hidden = false;
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  });

  // Custom TLE / OMM import
  el('import-custom-btn').addEventListener('click', () => {
    const raw = el('custom-input').value.trim();
    const errEl = el('custom-error');
    try {
      const items = parseCustomInput(raw);
      const saved = loadCustomRawPayloads();
      saved.push(raw);
      saveCustomRawPayloads(saved);
      loadSavedCustomGroup();
      errEl.hidden = true;
      el('custom-input').value = '';
      state.activeGroup = 'custom';
      syncGroupPills();
      updateEpochBadge();
      closeModal('custom-modal');
      selectSatellite(items[0].id);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });
}

function registerServiceWorkerIfSupported() {
  if (!('serviceWorker' in navigator)) return;
  const isSecure =
    location.protocol === 'https:' ||
    location.hostname === 'localhost' ||
    location.hostname === '127.0.0.1';
  if (!isSecure) return;

  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloading) {
      reloading = true;
      window.location.reload();
    }
  });

  navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          reg.update().catch(() => {});
        }
      });
      setInterval(() => {
        reg.update().catch(() => {});
      }, 30 * 60_000);
    })
    .catch(() => {
      // Non-fatal in offline/private contexts
    });
}

async function init() {
  // Apply saved UI prefs
  el('location-label').textContent = state.observer.name;
  el('filter-visibility').value = state.prefs.visibilityFilter || 'all';
  el('filter-min-el').value = String(state.prefs.minElevationDeg);
  syncTimeZoneToggle();
  const tonightToggle = el('tonight-naked-eye');
  if (tonightToggle) {
    tonightToggle.checked = Boolean(state.prefs.tonightNakedEyeOnly);
  }
  document.querySelectorAll('[data-proj]').forEach((b) =>
    b.classList.toggle('is-active', b.dataset.proj === state.prefs.projection)
  );

  setInfoPanelOpen(state.infoPanelOpen);
  populatePresetCities();
  loadSavedCustomGroup();
  syncGroupPills();
  wireEvents();
  registerServiceWorkerIfSupported();

  // Load Natural Earth 110m TopoJSON
  try {
    const res = await fetch('./data/world-110m.json');
    const topo = await res.json();
    state.topology = decodeWorldTopology(topo);
  } catch (err) {
    console.error('Failed to load world map topology:', err);
  }

  // Initialize Canvas renderers
  const tooltip = el('map-tooltip');
  mapRenderer = new WorldMapRenderer(el('world-map'), state.topology, {
    onSelect: (satId) => selectSatellite(satId, { openInfo: true }),
    onHover: (hit, px, py) => {
      if (!hit) {
        tooltip.hidden = true;
        return;
      }
      tooltip.textContent = `${hit.name} (#${hit.noradId}) · ${hit.propagated.altitudeKm.toFixed(0)} km`;
      tooltip.style.left = `${Math.min(px + 12, el('world-map').clientWidth - 200)}px`;
      tooltip.style.top = `${Math.max(8, py - 28)}px`;
      tooltip.hidden = false;
    },
  });
  mapRenderer.setProjection(state.prefs.projection);

  skyRenderer = new PolarSkyRenderer(el('sky-radar'), {
    onPointSelect: (timeMs) => jumpSimulationTo(timeMs),
  });

  // Fetch active group ('stations') first; leave other groups lazy until selected
  await ensureGroupLoaded('stations');
  if (!state.satellitesById.has(state.selectedSatId)) {
    const first = getActiveGroupList()[0];
    if (first) state.selectedSatId = first.id;
  }

  syncGroupPills();
  syncPinChips();
  updateWarningBanner();
  recomputePasses();
  refreshAllViews(true);
  startLoops();
  ensureObserverTimeZone();

  // If browser geolocation permission was already granted, silently refine observer coordinates
  if (state.observer.isDefault && navigator.permissions?.query) {
    navigator.permissions
      .query({ name: 'geolocation' })
      .then((perm) => {
        if (perm.state === 'granted') {
          navigator.geolocation.getCurrentPosition((pos) => {
            applyObserverLocation({
              name: `GPS (${pos.coords.latitude.toFixed(2)}°, ${pos.coords.longitude.toFixed(2)}°)`,
              lat: pos.coords.latitude,
              lon: pos.coords.longitude,
              alt: Number.isFinite(pos.coords.altitude) ? pos.coords.altitude : 0,
              timezone: getDeviceTimeZone(),
              source: 'gps',
              isDefault: false,
            });
          });
        }
      })
      .catch(() => {});
  }
}

init();
