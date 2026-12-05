/**
 * ORBITA Application Controller
 * Coordinates lazy CelesTrak data loading, split-cadence SGP4 propagation,
 * vector map & polar sky radar rendering, 72h pass predictions, and modals.
 */
import {
  classifyOrbit,
  computeFootprintPolygon,
  computeGroundTrack,
  computeTerminatorPolygon,
  makeObserverGd,
  parseCustomInput,
  propagateSatellite,
} from './orbit.js';
import { predictPasses, scanVisibleTonight } from './passes.js';
import { WorldMapRenderer } from './map.js';
import { PolarSkyRenderer } from './sky.js';
import {
  computeMedianEpochStats,
  fetchGroupData,
  loadCustomRawPayloads,
  loadObserverLocation,
  loadPrefs,
  PRESET_CITIES,
  saveCustomRawPayloads,
  saveObserverLocation,
  savePrefs,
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

function formatDateTime(ms, useUtc = state.prefs.useUtc, withDate = false) {
  const d = new Date(ms);
  if (useUtc) {
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    if (!withDate) return `${hh}:${mm}:${ss} UTC`;
    const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
    const da = String(d.getUTCDate()).padStart(2, '0');
    return `${mo}-${da} ${hh}:${mm} UTC`;
  }
  if (!withDate) {
    return d.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  }
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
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
}

function syncGroupPills() {
  document.querySelectorAll('[data-group]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.group === state.activeGroup);
  });
}

function syncPinChips() {
  document.querySelectorAll('[data-pin-norad]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.pinNorad === state.selectedSatId);
  });
}

async function switchGroup(group) {
  state.activeGroup = group;
  syncGroupPills();
  await ensureGroupLoaded(group);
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

function selectSatellite(satId) {
  if (!state.satellitesById.has(satId)) return;
  state.selectedSatId = satId;
  state.selectedPassId = null;
  state.lastGeoTrackSatId = null;
  syncPinChips();
  el('search-dropdown').hidden = true;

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
  const visibleOnly = state.prefs.visibleOnly;

  return state.passResult.passes.filter((p) => {
    if (p.maxElDeg < minEl) return false;
    if (visibleOnly) {
      return p.visibility === 'visible' && p.maxSunlitTwilightElDeg >= minEl;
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
      box.textContent = `Geostationary (fixed sky position): Az ${look.azimuthDeg.toFixed(1)}° · El ${look.elevationDeg.toFixed(1)}° · Range ${Math.round(look.rangeKm).toLocaleString()} km`;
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
    box.textContent = state.prefs.visibleOnly
      ? 'No naked-eye visible passes match your current filters in the next 72 hours. Try unchecking "Visible only" or lowering minimum elevation.'
      : 'No passes exceed the minimum peak elevation in the next 72 hours.';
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
    timeMain.textContent = formatDateTime(pass.aosMs, state.prefs.useUtc, true);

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

    top.appendChild(timeMain);
    top.appendChild(badges);

    const meta = document.createElement('div');
    meta.className = 'pass-card-meta mono';

    const peakEl = document.createElement('span');
    peakEl.textContent = `Max ${pass.maxElDeg.toFixed(0)}° @ ${formatDateTime(pass.tcaMs, state.prefs.useUtc, false).slice(0, 5)}`;

    const dirEl = document.createElement('span');
    dirEl.textContent = `${pass.compassSummary} · ${formatDuration(pass.durationSec)}`;

    meta.appendChild(peakEl);
    meta.appendChild(dirEl);

    const jumpRow = document.createElement('div');
    jumpRow.className = 'pass-jump-row mono';
    const losSpan = document.createElement('span');
    losSpan.textContent = `LOS ${formatDateTime(pass.losMs, state.prefs.useUtc, false).slice(0, 5)}`;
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
    valEl.textContent = `${formatCountdown(nextVis.aosMs, now)} · ${formatDateTime(nextVis.aosMs, state.prefs.useUtc, true)}`;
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
      propagatedItems.push({
        id: sat.id,
        name: sat.name,
        noradId: sat.noradId,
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
  el('sim-clock').textContent = formatDateTime(state.simMs, state.prefs.useUtc, true);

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
      useUtc: state.prefs.useUtc,
      satName: selectedSat?.name || '',
    });
  }
}

function updateTelemetryHud(sat, st) {
  if (!sat) return;
  const orbit = classifyOrbit(sat);
  el('hud-sat-name').textContent = sat.name;
  el('hud-sat-id').textContent = `#${sat.noradId} · ${orbit.regime}`;
  el('mob-sat-name').textContent = sat.name;

  if (!st) {
    el('hud-latlon').textContent = 'Error / Decayed';
    el('hud-alt').textContent = '--';
    el('hud-speed').textContent = '--';
    el('hud-azel').textContent = '--';
    el('hud-range').textContent = '--';
    el('hud-illum').textContent = '--';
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

  el('mob-sat-coords').textContent = `Alt ${st.altitudeKm.toFixed(0)} km · El ${st.elevationDeg.toFixed(1)}°`;
  el('mob-sat-status').textContent = st.sunlit ? 'Sunlit' : 'Eclipsed';
}

function startLoops() {
  if (slowIntervalId) clearInterval(slowIntervalId);
  slowIntervalId = setInterval(() => {
    if (state.isPlaying && state.speed === 1) {
      state.simMs += 500;
      refreshAllViews(false);
    }
    updateCountdownBanner();
  }, 500);

  const stepFrame = (now) => {
    const dt = now - state.lastFrameMs;
    state.lastFrameMs = now;
    if (state.isPlaying && state.speed > 1) {
      state.simMs += dt * state.speed;
      const offsetMin = Math.round((state.simMs - Date.now()) / 60_000);
      if (offsetMin >= -1440 && offsetMin <= 1440) {
        el('time-scrubber').value = String(offsetMin);
      }
      refreshAllViews(false);
    }
    rafId = requestAnimationFrame(stepFrame);
  };
  rafId = requestAnimationFrame(stepFrame);
}

function renderSearchDropdown(query) {
  const dd = el('search-dropdown');
  dd.textContent = '';
  const q = query.trim().toLowerCase();
  if (!q) {
    dd.hidden = true;
    return;
  }

  const matches = getAllUniqueSatellites()
    .filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        String(s.noradId).includes(q) ||
        s.objectId.toLowerCase().includes(q)
    )
    .slice(0, 20);

  if (matches.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'search-item';
    empty.textContent = 'No matching targets in loaded groups.';
    dd.appendChild(empty);
    dd.hidden = false;
    return;
  }

  for (const sat of matches) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'search-item';
    if (sat.id === state.selectedSatId) item.classList.add('is-selected');

    const nameSpan = document.createElement('span');
    nameSpan.textContent = sat.name;

    const idSpan = document.createElement('span');
    idSpan.className = 'search-item-id mono';
    idSpan.textContent = `#${sat.noradId}`;

    item.appendChild(nameSpan);
    item.appendChild(idSpan);
    item.addEventListener('click', () => selectSatellite(sat.id));
    dd.appendChild(item);
  }
  dd.hidden = false;
}

function openModal(id) {
  if (id === 'location-modal') {
    el('loc-lat').value = state.observer.lat.toFixed(4);
    el('loc-lon').value = state.observer.lon.toFixed(4);
    el('loc-alt').value = Math.round(state.observer.alt || 0);
    el('loc-name').value = state.observer.name || '';
    el('loc-error').hidden = true;
  } else if (id === 'custom-modal') {
    el('custom-error').hidden = true;
    renderSavedCustomList();
  } else if (id === 'tonight-modal') {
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
  });

  if (darkWindows.length === 0) {
    infoEl.textContent = 'No astronomical/civil twilight darkness (solar elevation < -6°) in the next 24 hours.';
  } else {
    const winText = darkWindows
      .map(
        (w) =>
          `${formatDateTime(w.startMs, state.prefs.useUtc, true)} → ${formatDateTime(w.endMs, state.prefs.useUtc, false).slice(0, 5)}`
      )
      .join(' | ');
    infoEl.textContent = `Dark sky window(s): ${winText}`;
  }

  if (sightings.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'pass-empty';
    empty.textContent = `No visible passes ≥ ${state.prefs.minElevationDeg}° found over the next 24 hours.`;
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
    sub.textContent = `${formatDateTime(pass.aosMs, state.prefs.useUtc, true)} · ${pass.compassSummary} · ${formatDuration(pass.durationSec)}`;

    left.appendChild(title);
    left.appendChild(sub);

    const right = document.createElement('span');
    right.className = 'vis-badge vis-visible mono';
    right.textContent = `Max ${pass.maxElDeg.toFixed(0)}°`;

    row.appendChild(left);
    row.appendChild(right);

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
    });
    container.appendChild(btn);
  }
}

function applyObserverLocation(loc) {
  state.observer = saveObserverLocation(loc);
  el('location-label').textContent = state.observer.name;
  updateWarningBanner();
  recomputePasses();
  refreshAllViews(true);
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

  // Search box
  const searchInput = el('sat-search');
  searchInput.addEventListener('input', (e) => renderSearchDropdown(e.target.value));
  searchInput.addEventListener('focus', (e) => {
    if (e.target.value.trim()) renderSearchDropdown(e.target.value);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      el('search-dropdown').hidden = true;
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
      el('time-play').textContent = 'Pause';
      document.querySelectorAll('[data-speed]').forEach((b) =>
        b.classList.toggle('is-active', Number(b.dataset.speed) === state.speed)
      );
    });
  });

  el('time-scrubber').addEventListener('input', (e) => {
    const offsetMin = Number(e.target.value);
    state.simMs = Date.now() + offsetMin * 60_000;
    refreshAllViews(false);
  });

  el('tz-toggle').addEventListener('click', () => {
    state.prefs.useUtc = !state.prefs.useUtc;
    savePrefs(state.prefs);
    el('tz-toggle').textContent = state.prefs.useUtc ? 'UTC' : 'Local';
    renderPassList();
    updateCountdownBanner();
    refreshAllViews(false);
  });

  // Pass filters
  el('filter-visible').addEventListener('change', (e) => {
    state.prefs.visibleOnly = e.target.checked;
    savePrefs(state.prefs);
    renderPassList();
    updateCountdownBanner();
    refreshAllViews(false);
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
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      el('app-shell').dataset.mobileTab = tab;
      document.querySelectorAll('[data-tab]').forEach((b) =>
        b.classList.toggle('is-active', b.dataset.tab === tab)
      );
    });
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
    applyObserverLocation({ name, lat, lon, alt, source: 'manual', isDefault: false });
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
  if (isSecure) {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Non-fatal in offline/private contexts
    });
  }
}

async function init() {
  // Apply saved UI prefs
  el('location-label').textContent = state.observer.name;
  el('filter-visible').checked = state.prefs.visibleOnly;
  el('filter-min-el').value = String(state.prefs.minElevationDeg);
  el('tz-toggle').textContent = state.prefs.useUtc ? 'UTC' : 'Local';
  document.querySelectorAll('[data-proj]').forEach((b) =>
    b.classList.toggle('is-active', b.dataset.proj === state.prefs.projection)
  );

  populatePresetCities();
  loadSavedCustomGroup();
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
    onSelect: (satId) => selectSatellite(satId),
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

  syncPinChips();
  updateWarningBanner();
  recomputePasses();
  refreshAllViews(true);
  startLoops();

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
