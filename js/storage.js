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
  { name: 'San Francisco, US', lat: 37.7749, lon: -122.4194, alt: 16, timezone: 'America/Los_Angeles' },
  { name: 'New York, US', lat: 40.7128, lon: -74.006, alt: 10, timezone: 'America/New_York' },
  { name: 'London, UK', lat: 51.5074, lon: -0.1278, alt: 11, timezone: 'Europe/London' },
  { name: 'Tokyo, JP', lat: 35.6762, lon: 139.6503, alt: 40, timezone: 'Asia/Tokyo' },
  { name: 'Sydney, AU', lat: -33.8688, lon: 151.2093, alt: 19, timezone: 'Australia/Sydney' },
  { name: 'Reykjavik, IS', lat: 64.1466, lon: -21.9426, alt: 14, timezone: 'Atlantic/Reykjavik' },
  { name: 'Cape Town, ZA', lat: -33.9249, lon: 18.4241, alt: 25, timezone: 'Africa/Johannesburg' },
  { name: 'São Paulo, BR', lat: -23.5505, lon: -46.6333, alt: 760, timezone: 'America/Sao_Paulo' },
];

export const OFFLINE_CITIES = [
  { name: 'San Francisco', admin1: 'California', country: 'United States', countryCode: 'US', lat: 37.7749, lon: -122.4194, alt: 16, timezone: 'America/Los_Angeles' },
  { name: 'New York', admin1: 'New York', country: 'United States', countryCode: 'US', lat: 40.7128, lon: -74.006, alt: 10, timezone: 'America/New_York' },
  { name: 'Los Angeles', admin1: 'California', country: 'United States', countryCode: 'US', lat: 34.0522, lon: -118.2437, alt: 89, timezone: 'America/Los_Angeles' },
  { name: 'Chicago', admin1: 'Illinois', country: 'United States', countryCode: 'US', lat: 41.8781, lon: -87.6298, alt: 181, timezone: 'America/Chicago' },
  { name: 'Houston', admin1: 'Texas', country: 'United States', countryCode: 'US', lat: 29.7604, lon: -95.3698, alt: 15, timezone: 'America/Chicago' },
  { name: 'Austin', admin1: 'Texas', country: 'United States', countryCode: 'US', lat: 30.2672, lon: -97.7431, alt: 149, timezone: 'America/Chicago' },
  { name: 'Seattle', admin1: 'Washington', country: 'United States', countryCode: 'US', lat: 47.6062, lon: -122.3321, alt: 56, timezone: 'America/Los_Angeles' },
  { name: 'Denver', admin1: 'Colorado', country: 'United States', countryCode: 'US', lat: 39.7392, lon: -104.9903, alt: 1609, timezone: 'America/Denver' },
  { name: 'Miami', admin1: 'Florida', country: 'United States', countryCode: 'US', lat: 25.7617, lon: -80.1918, alt: 2, timezone: 'America/New_York' },
  { name: 'Honolulu', admin1: 'Hawaii', country: 'United States', countryCode: 'US', lat: 21.3069, lon: -157.8583, alt: 6, timezone: 'Pacific/Honolulu' },
  { name: 'Anchorage', admin1: 'Alaska', country: 'United States', countryCode: 'US', lat: 61.2181, lon: -149.9003, alt: 31, timezone: 'America/Anchorage' },
  { name: 'Toronto', admin1: 'Ontario', country: 'Canada', countryCode: 'CA', lat: 43.6532, lon: -79.3832, alt: 76, timezone: 'America/Toronto' },
  { name: 'Vancouver', admin1: 'British Columbia', country: 'Canada', countryCode: 'CA', lat: 49.2827, lon: -123.1207, alt: 70, timezone: 'America/Vancouver' },
  { name: 'Mexico City', admin1: 'CDMX', country: 'Mexico', countryCode: 'MX', lat: 19.4326, lon: -99.1332, alt: 2240, timezone: 'America/Mexico_City' },
  { name: 'Bogotá', admin1: 'Bogotá', country: 'Colombia', countryCode: 'CO', lat: 4.711, lon: -74.0721, alt: 2640, timezone: 'America/Bogota' },
  { name: 'Lima', admin1: 'Lima', country: 'Peru', countryCode: 'PE', lat: -12.0464, lon: -77.0428, alt: 154, timezone: 'America/Lima' },
  { name: 'Santiago', admin1: 'Santiago', country: 'Chile', countryCode: 'CL', lat: -33.4489, lon: -70.6693, alt: 570, timezone: 'America/Santiago' },
  { name: 'São Paulo', admin1: 'São Paulo', country: 'Brazil', countryCode: 'BR', lat: -23.5505, lon: -46.6333, alt: 760, timezone: 'America/Sao_Paulo' },
  { name: 'Buenos Aires', admin1: 'Buenos Aires', country: 'Argentina', countryCode: 'AR', lat: -34.6037, lon: -58.3816, alt: 25, timezone: 'America/Argentina/Buenos_Aires' },
  { name: 'London', admin1: 'England', country: 'United Kingdom', countryCode: 'UK', lat: 51.5074, lon: -0.1278, alt: 11, timezone: 'Europe/London' },
  { name: 'Paris', admin1: 'Île-de-France', country: 'France', countryCode: 'FR', lat: 48.8566, lon: 2.3522, alt: 35, timezone: 'Europe/Paris' },
  { name: 'Madrid', admin1: 'Madrid', country: 'Spain', countryCode: 'ES', lat: 40.4168, lon: -3.7038, alt: 650, timezone: 'Europe/Madrid' },
  { name: 'Berlin', admin1: 'Berlin', country: 'Germany', countryCode: 'DE', lat: 52.52, lon: 13.405, alt: 34, timezone: 'Europe/Berlin' },
  { name: 'Rome', admin1: 'Lazio', country: 'Italy', countryCode: 'IT', lat: 41.9028, lon: 12.4964, alt: 21, timezone: 'Europe/Rome' },
  { name: 'Zurich', admin1: 'Zurich', country: 'Switzerland', countryCode: 'CH', lat: 47.3769, lon: 8.5417, alt: 408, timezone: 'Europe/Zurich' },
  { name: 'Reykjavik', admin1: 'Capital Region', country: 'Iceland', countryCode: 'IS', lat: 64.1466, lon: -21.9426, alt: 14, timezone: 'Atlantic/Reykjavik' },
  { name: 'Oslo', admin1: 'Oslo', country: 'Norway', countryCode: 'NO', lat: 59.9139, lon: 10.7522, alt: 23, timezone: 'Europe/Oslo' },
  { name: 'Stockholm', admin1: 'Stockholm', country: 'Sweden', countryCode: 'SE', lat: 59.3293, lon: 18.0686, alt: 28, timezone: 'Europe/Stockholm' },
  { name: 'Athens', admin1: 'Attica', country: 'Greece', countryCode: 'GR', lat: 37.9838, lon: 23.7275, alt: 70, timezone: 'Europe/Athens' },
  { name: 'Istanbul', admin1: 'Istanbul', country: 'Türkiye', countryCode: 'TR', lat: 41.0082, lon: 28.9784, alt: 39, timezone: 'Europe/Istanbul' },
  { name: 'Cairo', admin1: 'Cairo', country: 'Egypt', countryCode: 'EG', lat: 30.0444, lon: 31.2357, alt: 23, timezone: 'Africa/Cairo' },
  { name: 'Nairobi', admin1: 'Nairobi', country: 'Kenya', countryCode: 'KE', lat: -1.2921, lon: 36.8219, alt: 1795, timezone: 'Africa/Nairobi' },
  { name: 'Cape Town', admin1: 'Western Cape', country: 'South Africa', countryCode: 'ZA', lat: -33.9249, lon: 18.4241, alt: 25, timezone: 'Africa/Johannesburg' },
  { name: 'Dubai', admin1: 'Dubai', country: 'United Arab Emirates', countryCode: 'AE', lat: 25.2048, lon: 55.2708, alt: 5, timezone: 'Asia/Dubai' },
  { name: 'Riyadh', admin1: 'Riyadh', country: 'Saudi Arabia', countryCode: 'SA', lat: 24.7136, lon: 46.6753, alt: 612, timezone: 'Asia/Riyadh' },
  { name: 'Mumbai', admin1: 'Maharashtra', country: 'India', countryCode: 'IN', lat: 19.076, lon: 72.8777, alt: 14, timezone: 'Asia/Kolkata' },
  { name: 'New Delhi', admin1: 'Delhi', country: 'India', countryCode: 'IN', lat: 28.6139, lon: 77.209, alt: 216, timezone: 'Asia/Kolkata' },
  { name: 'Bengaluru', admin1: 'Karnataka', country: 'India', countryCode: 'IN', lat: 12.9716, lon: 77.5946, alt: 920, timezone: 'Asia/Kolkata' },
  { name: 'Bangkok', admin1: 'Bangkok', country: 'Thailand', countryCode: 'TH', lat: 13.7563, lon: 100.5018, alt: 2, timezone: 'Asia/Bangkok' },
  { name: 'Singapore', admin1: 'Singapore', country: 'Singapore', countryCode: 'SG', lat: 1.3521, lon: 103.8198, alt: 15, timezone: 'Asia/Singapore' },
  { name: 'Jakarta', admin1: 'Jakarta', country: 'Indonesia', countryCode: 'ID', lat: -6.2088, lon: 106.8456, alt: 8, timezone: 'Asia/Jakarta' },
  { name: 'Manila', admin1: 'Metro Manila', country: 'Philippines', countryCode: 'PH', lat: 14.5995, lon: 120.9842, alt: 16, timezone: 'Asia/Manila' },
  { name: 'Beijing', admin1: 'Beijing', country: 'China', countryCode: 'CN', lat: 39.9042, lon: 116.4074, alt: 43, timezone: 'Asia/Shanghai' },
  { name: 'Shanghai', admin1: 'Shanghai', country: 'China', countryCode: 'CN', lat: 31.2304, lon: 121.4737, alt: 4, timezone: 'Asia/Shanghai' },
  { name: 'Hong Kong', admin1: 'Hong Kong', country: 'Hong Kong', countryCode: 'HK', lat: 22.3193, lon: 114.1694, alt: 32, timezone: 'Asia/Hong_Kong' },
  { name: 'Taipei', admin1: 'Taipei', country: 'Taiwan', countryCode: 'TW', lat: 25.033, lon: 121.5654, alt: 10, timezone: 'Asia/Taipei' },
  { name: 'Seoul', admin1: 'Seoul', country: 'South Korea', countryCode: 'KR', lat: 37.5665, lon: 126.978, alt: 38, timezone: 'Asia/Seoul' },
  { name: 'Tokyo', admin1: 'Tokyo', country: 'Japan', countryCode: 'JP', lat: 35.6762, lon: 139.6503, alt: 40, timezone: 'Asia/Tokyo' },
  { name: 'Osaka', admin1: 'Osaka', country: 'Japan', countryCode: 'JP', lat: 34.6937, lon: 135.5023, alt: 20, timezone: 'Asia/Tokyo' },
  { name: 'Sydney', admin1: 'New South Wales', country: 'Australia', countryCode: 'AU', lat: -33.8688, lon: 151.2093, alt: 19, timezone: 'Australia/Sydney' },
  { name: 'Melbourne', admin1: 'Victoria', country: 'Australia', countryCode: 'AU', lat: -37.8136, lon: 144.9631, alt: 31, timezone: 'Australia/Melbourne' },
  { name: 'Auckland', admin1: 'Auckland', country: 'New Zealand', countryCode: 'NZ', lat: -36.8485, lon: 174.7633, alt: 26, timezone: 'Pacific/Auckland' },
];

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

function normalizePlaceRecord(item) {
  const name = String(item.name || '').trim();
  const admin1 = String(item.admin1 || '').trim();
  const country = String(item.country || '').trim();
  const countryCode = String(item.country_code || item.countryCode || '').trim();
  const shortParts = [name, countryCode || country].filter(Boolean);
  const detailParts = [...new Set([admin1, country].filter((p) => p && p !== name))];
  return {
    name,
    displayName: shortParts.join(', '),
    detail: detailParts.join(', '),
    admin1,
    country,
    countryCode,
    lat: Number(item.latitude ?? item.lat),
    lon: Number(item.longitude ?? item.lon),
    alt: Number.isFinite(item.elevation ?? item.alt)
      ? Math.round(Number(item.elevation ?? item.alt))
      : 0,
    timezone: isValidTimeZone(item.timezone) ? item.timezone.trim() : null,
  };
}

function searchOfflineCities(query, limit = 6) {
  const q = query.toLowerCase();
  const scored = [];
  for (const city of OFFLINE_CITIES) {
    const nameL = city.name.toLowerCase();
    const adminL = city.admin1.toLowerCase();
    const countryL = city.country.toLowerCase();
    const codeL = city.countryCode.toLowerCase();
    let score = -1;
    if (nameL === q) score = 100;
    else if (nameL.startsWith(q)) score = 80;
    else if (nameL.includes(q)) score = 60;
    else if (adminL.startsWith(q) || countryL.startsWith(q)) score = 40;
    else if (`${nameL} ${adminL} ${countryL} ${codeL}`.includes(q)) score = 20;
    if (score >= 0) {
      scored.push({ score, place: normalizePlaceRecord(city) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.place);
}

export async function searchPlaces(query, options = {}) {
  const q = String(query || '').trim();
  const { timeoutMs = 6000, fetchImpl = typeof fetch === 'function' ? fetch : null } = options;
  if (q.length < 2) {
    return { results: [], source: 'empty' };
  }

  if (fetchImpl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
        q
      )}&count=6&language=en&format=json`;
      const res = await fetchImpl(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const rawList = Array.isArray(json?.results) ? json.results : [];
      const results = rawList
        .filter((item) => Number.isFinite(item?.latitude) && Number.isFinite(item?.longitude))
        .map(normalizePlaceRecord);
      return { results, source: 'online' };
    } catch {
      clearTimeout(timer);
    }
  }

  return {
    results: searchOfflineCities(q, 6),
    source: 'offline',
  };
}

export const DEFAULT_LOCATION = {
  name: 'San Francisco, US',
  lat: 37.7749,
  lon: -122.4194,
  alt: 16,
  timezone: 'America/Los_Angeles',
  source: 'default',
  isDefault: true,
};

const _dtfCache = new Map();

export function getDeviceTimeZone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimeZone(tz) ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function estimateTimeZoneFromLon(lon) {
  const num = Number(lon);
  if (!Number.isFinite(num)) return 'UTC';
  const offsetHours = Math.max(-12, Math.min(12, Math.round(num / 15)));
  if (offsetHours === 0) return 'UTC';
  return offsetHours > 0 ? `Etc/GMT-${offsetHours}` : `Etc/GMT+${Math.abs(offsetHours)}`;
}

export async function resolveTimeZoneForCoords(lat, lon, options = {}) {
  const { timeoutMs = 5000, fetchImpl = typeof fetch === 'function' ? fetch : null } = options;
  if (!fetchImpl || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) {
    return { timezone: null, source: 'fallback' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(
      lat
    )}&longitude=${encodeURIComponent(lon)}&timezone=auto&forecast_days=1`;
    const res = await fetchImpl(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (isValidTimeZone(json?.timezone)) {
      return { timezone: json.timezone.trim(), source: 'online' };
    }
  } catch {
    clearTimeout(timer);
  }
  return { timezone: null, source: 'fallback' };
}

function getCachedFormatter(timeZone) {
  const safeTz = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  let fmt = _dtfCache.get(safeTz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: safeTz,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'short',
    });
    _dtfCache.set(safeTz, fmt);
  }
  return { fmt, safeTz };
}

function getDateTimePartsMap(ms, timeZone) {
  const { fmt, safeTz } = getCachedFormatter(timeZone);
  const parts = fmt.formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return { map, safeTz };
}

export function getTimeZoneAbbr(timeZone, ms = Date.now()) {
  if (!Number.isFinite(ms)) return 'UTC';
  const { map, safeTz } = getDateTimePartsMap(ms, timeZone);
  return safeTz === 'UTC' ? 'UTC' : map.timeZoneName || 'UTC';
}

export function formatTimeInZone(ms, timeZone = 'UTC', options = {}) {
  if (!Number.isFinite(ms)) return '--';
  const { withDate = false, withSeconds = false, withTz = false, tzLabel = null } = options;
  const { map, safeTz } = getDateTimePartsMap(ms, timeZone);
  const hhmm = `${map.hour}:${map.minute}`;
  const timePart = withSeconds ? `${hhmm}:${map.second}` : hhmm;
  const base = withDate ? `${map.month} ${map.day}, ${timePart}` : timePart;
  const tzText = tzLabel || (safeTz === 'UTC' ? 'UTC' : map.timeZoneName || '');
  return withTz && tzText ? `${base} ${tzText}` : base;
}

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
      const isDefault = Boolean(parsed.isDefault);
      return {
        name: String(parsed.name || 'Custom Location'),
        lat: Number(parsed.lat),
        lon: Number(parsed.lon),
        alt: Number.isFinite(parsed.alt) ? Number(parsed.alt) : 0,
        timezone: isValidTimeZone(parsed.timezone)
          ? parsed.timezone.trim()
          : isDefault
          ? DEFAULT_LOCATION.timezone
          : null,
        source: String(parsed.source || 'manual'),
        isDefault,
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
    timezone: isValidTimeZone(loc.timezone) ? loc.timezone.trim() : null,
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
    visibilityFilter: 'all',
    minElevationDeg: 10,
    timeZoneMode: 'site',
    tonightNakedEyeOnly: true,
  };
  if (!raw) return defaults;
  try {
    const p = JSON.parse(raw);
    let visibilityFilter = 'all';
    if (p.visibilityFilter === 'visible' || p.visibilityFilter === 'naked-eye') {
      visibilityFilter = p.visibilityFilter;
    } else if (p.visibleOnly === true) {
      visibilityFilter = 'visible';
    }
    let timeZoneMode = 'site';
    if (p.timeZoneMode === 'site' || p.timeZoneMode === 'device' || p.timeZoneMode === 'utc') {
      timeZoneMode = p.timeZoneMode;
    } else if (p.useUtc === true) {
      timeZoneMode = 'utc';
    }
    return {
      projection: p.projection === 'globe' ? 'globe' : '2d',
      visibilityFilter,
      minElevationDeg: Number.isFinite(p.minElevationDeg) ? Number(p.minElevationDeg) : 10,
      timeZoneMode,
      tonightNakedEyeOnly: p.tonightNakedEyeOnly !== undefined ? Boolean(p.tonightNakedEyeOnly) : true,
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
