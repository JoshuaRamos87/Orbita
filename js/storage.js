/**
 * Persistence, lazy per-group CelesTrak GP OMM fetching, TTL/cooldown rate-limit protection,
 * observer location presets, custom targets, and offline fallback snapshot loader.
 */
import { parseOmmRecord } from './orbit.js';

export const CACHE_TTL_MS = 3 * 3600 * 1000;
export const MIN_TTL_MS = 2 * 3600 * 1000;
export const FAIL_COOLDOWN_MS = 20 * 60 * 1000;
export const STALE_EPOCH_DAYS = 7;

const KEYS = {
  location: 'orbita_observer_v1',
  customSats: 'orbita_custom_sats_v1',
  gpPrefix: 'orbita_gp_',
  failPrefix: 'orbita_gp_fail_',
  prefs: 'orbita_prefs_v1',
};

export const PRESET_CITIES = [
  { name: 'San Francisco, US', lat: 37.7749, lon: -122.4194, alt: 16 },
  { name: 'New York, US', lat: 40.7128, lon: -74.006, alt: 10 },
  { name: 'London, UK', lat: 51.5074, lon: -0.1278, alt: 11 },
  { name: 'Tokyo, JP', lat: 35.6762, lon: 139.6503, alt: 40 },
  { name: 'Sydney, AU', lat: -33.8688, lon: 151.2093, alt: 19 },
  { name: 'Reykjavik, IS', lat: 64.1466, lon: -21.9426, alt: 14 },
  { name: 'Cape Town, ZA', lat: -33.9249, lon: 18.4241, alt: 25 },
  { name: 'São Paulo, BR', lat: -23.5505, lon: -46.6333, alt: 760 },
];

export const DEFAULT_LOCATION = {
  name: 'San Francisco, US',
  lat: 37.7749,
  lon: -122.4194,
  alt: 16,
  source: 'default',
  isDefault: true,
};

function safeGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function safeRemove(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore
  }
}

export function loadObserverLocation() {
  const raw = safeGet(KEYS.location);
  if (!raw) return { ...DEFAULT_LOCATION };
  try {
    const parsed = JSON.parse(raw);
    if (Number.isFinite(parsed?.lat) && Number.isFinite(parsed?.lon)) {
      return {
        name: String(parsed.name || 'Custom Location'),
        lat: Number(parsed.lat),
        lon: Number(parsed.lon),
        alt: Number.isFinite(parsed.alt) ? Number(parsed.alt) : 0,
        source: String(parsed.source || 'manual'),
        isDefault: Boolean(parsed.isDefault),
      };
    }
  } catch {
    // Fallback to default
  }
  return { ...DEFAULT_LOCATION };
}

export function saveObserverLocation(loc) {
  const clean = {
    name: String(loc.name || 'Custom Location').trim(),
    lat: Math.max(-90, Math.min(90, Number(loc.lat))),
    lon: Math.max(-180, Math.min(180, Number(loc.lon))),
    alt: Math.max(-500, Math.min(9000, Number(loc.alt) || 0)),
    source: String(loc.source || 'manual'),
    isDefault: Boolean(loc.isDefault),
  };
  safeSet(KEYS.location, JSON.stringify(clean));
  return clean;
}

export function loadPrefs() {
  const raw = safeGet(KEYS.prefs);
  const defaults = {
    projection: '2d',
    visibleOnly: false,
    minElevationDeg: 10,
    useUtc: false,
  };
  if (!raw) return defaults;
  try {
    const p = JSON.parse(raw);
    return {
      projection: p.projection === 'globe' ? 'globe' : '2d',
      visibleOnly: Boolean(p.visibleOnly),
      minElevationDeg: Number.isFinite(p.minElevationDeg) ? Number(p.minElevationDeg) : 10,
      useUtc: Boolean(p.useUtc),
    };
  } catch {
    return defaults;
  }
}

export function savePrefs(prefs) {
  safeSet(KEYS.prefs, JSON.stringify(prefs));
}

export function loadCustomRawPayloads() {
  const raw = safeGet(KEYS.customSats);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveCustomRawPayloads(payloads) {
  safeSet(KEYS.customSats, JSON.stringify(payloads));
}

let fallbackPromise = null;

export async function loadFallbackSnapshot() {
  if (!fallbackPromise) {
    fallbackPromise = fetch('./data/fallback-omm.json')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .catch((err) => {
        fallbackPromise = null;
        throw err;
      });
  }
  return fallbackPromise;
}

export function computeMedianEpochStats(satellites, nowMs = Date.now()) {
  const validEpochs = satellites
    .map((s) => s.epochMs)
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);

  if (validEpochs.length === 0) {
    return { medianEpochMs: nowMs, epochAgeDays: 0, isStaleEpoch: false };
  }
  const mid = validEpochs[Math.floor(validEpochs.length / 2)];
  const epochAgeDays = Math.abs(nowMs - mid) / 86_400_000;
  return {
    medianEpochMs: mid,
    epochAgeDays,
    isStaleEpoch: epochAgeDays > STALE_EPOCH_DAYS,
  };
}

function parseRecordsSafe(rawArray, group) {
  const parsed = [];
  for (const item of rawArray) {
    try {
      parsed.push(parseOmmRecord(item, group));
    } catch {
      // Skip malformed individual element set
    }
  }
  return parsed;
}

export async function fetchGroupData(group, options = {}) {
  const { force = false, nowMs = Date.now(), timeoutMs = 8000 } = options;
  const cacheKey = `${KEYS.gpPrefix}${group}`;
  const failKey = `${KEYS.failPrefix}${group}`;

  let cached = null;
  const cachedRaw = safeGet(cacheKey);
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw);
      if (parsed && Array.isArray(parsed.records) && parsed.records.length > 0) {
        cached = parsed;
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  // Respect CelesTrak 2-hour floor & 3-hour default TTL
  if (cached && Number.isFinite(cached.fetchedAt)) {
    const ageMs = nowMs - cached.fetchedAt;
    const activeTtl = force ? MIN_TTL_MS : CACHE_TTL_MS;
    if (ageMs >= 0 && ageMs < activeTtl) {
      const satellites = parseRecordsSafe(cached.records, group);
      const epochStats = computeMedianEpochStats(satellites, nowMs);
      return {
        group,
        satellites,
        fetchedAt: cached.fetchedAt,
        source: 'cache',
        fromCache: true,
        rateLimitedNote: force && ageMs < MIN_TTL_MS
          ? 'Using cached orbital elements (CelesTrak 2h minimum refresh interval).'
          : null,
        ...epochStats,
      };
    }
  }

  // Respect failure cooldown backoff after HTTP 403/429/timeout
  const failRaw = safeGet(failKey);
  const lastFailedAt = failRaw ? Number(failRaw) : NaN;
  const inCooldown = Number.isFinite(lastFailedAt) && nowMs - lastFailedAt < FAIL_COOLDOWN_MS;

  if (!inCooldown) {
    const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(group)}&FORMAT=json`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timer);

      if (!res.ok) {
        throw new Error(`CelesTrak HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('Empty orbital catalog returned by CelesTrak.');
      }

      const satellites = parseRecordsSafe(data, group);
      if (satellites.length === 0) {
        throw new Error('No valid OMM records parsed from CelesTrak response.');
      }

      safeSet(
        cacheKey,
        JSON.stringify({
          fetchedAt: nowMs,
          records: data,
        })
      );
      safeRemove(failKey);

      const epochStats = computeMedianEpochStats(satellites, nowMs);
      return {
        group,
        satellites,
        fetchedAt: nowMs,
        source: 'live',
        fromCache: false,
        rateLimitedNote: null,
        ...epochStats,
      };
    } catch (err) {
      clearTimeout(timer);
      safeSet(failKey, String(nowMs));
      // Fall through to stale cache or bundled snapshot
      if (cached) {
        const satellites = parseRecordsSafe(cached.records, group);
        const epochStats = computeMedianEpochStats(satellites, nowMs);
        return {
          group,
          satellites,
          fetchedAt: cached.fetchedAt,
          source: 'stale-cache',
          fromCache: true,
          errorMessage: err.message,
          ...epochStats,
        };
      }
    }
  } else if (cached) {
    const satellites = parseRecordsSafe(cached.records, group);
    const epochStats = computeMedianEpochStats(satellites, nowMs);
    return {
      group,
      satellites,
      fetchedAt: cached.fetchedAt,
      source: 'stale-cache',
      fromCache: true,
      errorMessage: 'CelesTrak cooldown active; using cached elements.',
      ...epochStats,
    };
  }

  // Fallback to bundled offline OMM snapshot
  const snapshot = await loadFallbackSnapshot();
  const groupRecords = snapshot?.groups?.[group] || snapshot?.groups?.stations || [];
  const satellites = parseRecordsSafe(groupRecords, group);
  const epochStats = computeMedianEpochStats(satellites, nowMs);
  return {
    group,
    satellites,
    fetchedAt: Date.parse(snapshot.generatedAt) || nowMs,
    source: 'fallback',
    fromCache: true,
    errorMessage: inCooldown
      ? 'CelesTrak cooldown active; loaded bundled fallback snapshot.'
      : 'Live feed unreachable; loaded bundled offline snapshot.',
    ...epochStats,
  };
}
