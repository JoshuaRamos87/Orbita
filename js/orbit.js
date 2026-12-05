/**
 * Orbital propagation, coordinate frame transforms, solar geometry,
 * antimeridian-safe ground tracks, and spherical footprint/terminator helpers.
 */
import {
  alpha5ToNumber,
  ecfToEci,
  ecfToLookAngles,
  eciToEcf,
  eciToGeodetic,
  geodeticToEcf,
  gstime,
  invjday,
  jday,
  json2satrec,
  propagate,
  shadowFraction,
  sunPos,
  twoline2satrec,
} from './vendor/satellite.mjs';

export const EARTH_RADIUS_KM = 6378.137;
export const MU_KM3_S2 = 398600.4418;
export const AU_KM = 149597870.7;
export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;

export function wrapLonDeg(lonDeg) {
  let lon = ((lonDeg + 180) % 360 + 360) % 360 - 180;
  if (lon === -180 && lonDeg > 0) lon = 180;
  return lon;
}

export function wrapAzimuthDeg(azDeg) {
  return ((azDeg % 360) + 360) % 360;
}

export function azimuthToCompass(azDeg) {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const idx = Math.round(wrapAzimuthDeg(azDeg) / 22.5) % 16;
  return dirs[idx];
}

export function azimuthToCompass8(azDeg) {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const idx = Math.round(wrapAzimuthDeg(azDeg) / 45) % 8;
  return dirs[idx];
}

export function makeObserverGd(latDeg, lonDeg, altMeters = 0) {
  return {
    latitude: Number(latDeg) * DEG2RAD,
    longitude: Number(lonDeg) * DEG2RAD,
    height: (Number(altMeters) || 0) / 1000,
  };
}

function parseEpochMs(epochStr) {
  if (!epochStr || typeof epochStr !== 'string') return NaN;
  const normalized = /[Z+-]\d{2}:?\d{2}$|Z$/i.test(epochStr.trim())
    ? epochStr.trim()
    : `${epochStr.trim()}Z`;
  return Date.parse(normalized);
}

export function parseOmmRecord(omm, group = 'custom') {
  if (!omm || typeof omm !== 'object') {
    throw new Error('OMM entry must be a JSON object.');
  }
  const satrec = json2satrec(omm);
  const noradId = Number(omm.NORAD_CAT_ID);
  if (!Number.isFinite(noradId) || noradId <= 0) {
    throw new Error(`Invalid NORAD_CAT_ID for ${omm.OBJECT_NAME || 'satellite'}.`);
  }
  const epochMs = parseEpochMs(omm.EPOCH);
  const meanMotion = Number(omm.MEAN_MOTION);
  const eccentricity = Number(omm.ECCENTRICITY);
  const inclination = Number(omm.INCLINATION);

  return {
    id: String(noradId),
    noradId,
    name: String(omm.OBJECT_NAME || `NORAD ${noradId}`).trim(),
    objectId: String(omm.OBJECT_ID || '').trim(),
    epoch: String(omm.EPOCH || ''),
    epochMs: Number.isFinite(epochMs) ? epochMs : invjday(satrec.jdsatepoch).getTime(),
    meanMotion: Number.isFinite(meanMotion)
      ? meanMotion
      : ((satrec.nokozai ?? satrec.no) * 1440) / (2 * Math.PI),
    eccentricity: Number.isFinite(eccentricity) ? eccentricity : satrec.ecco,
    inclination: Number.isFinite(inclination) ? inclination : satrec.inclo * RAD2DEG,
    group,
    omm,
    satrec,
  };
}

function parseSatnum(satnumRaw) {
  const s = String(satnumRaw || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (/^[A-HJ-NP-Z]\d{4}$/i.test(s)) return alpha5ToNumber(s.toUpperCase());
  return NaN;
}

export function parseCustomInput(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('Paste a 2-line/3-line TLE or OMM JSON payload.');
  }

  // Try JSON (single OMM object or array of OMM objects)
  if (text.startsWith('{') || text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`Invalid JSON syntax: ${err.message}`);
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    if (items.length === 0) {
      throw new Error('OMM JSON array is empty.');
    }
    return items.map((item) => parseOmmRecord(item, 'custom'));
  }

  // Parse 2-line or 3-line TLE text blocks
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  const results = [];
  let i = 0;
  while (i < lines.length) {
    const l0 = lines[i].trim();
    let name = '';
    let line1 = '';
    let line2 = '';

    if (l0.startsWith('1 ') && lines[i + 1]?.trim().startsWith('2 ')) {
      line1 = l0;
      line2 = lines[i + 1].trim();
      i += 2;
    } else if (
      lines[i + 1]?.trim().startsWith('1 ') &&
      lines[i + 2]?.trim().startsWith('2 ')
    ) {
      name = l0.replace(/^0\s+/, '').trim();
      line1 = lines[i + 1].trim();
      line2 = lines[i + 2].trim();
      i += 3;
    } else {
      throw new Error(`Unrecognized TLE format near line ${i + 1}. Expected 2LE or 3LE lines starting with "1 " and "2 ".`);
    }

    const satrec = twoline2satrec(line1, line2);
    if (!satrec || satrec.error !== 0) {
      throw new Error(`Failed to parse TLE for "${name || line1.slice(2, 7).trim()}".`);
    }

    const noradId = parseSatnum(satrec.satnum);
    const meanMotion = ((satrec.nokozai ?? satrec.no) * 1440) / (2 * Math.PI);
    const eccentricity = satrec.ecco;
    const inclination = satrec.inclo * RAD2DEG;
    const epochDate = invjday(satrec.jdsatepoch);

    results.push({
      id: String(Number.isFinite(noradId) ? noradId : satrec.satnum),
      noradId: Number.isFinite(noradId) ? noradId : 0,
      name: name || `NORAD ${satrec.satnum}`,
      objectId: line1.slice(9, 17).trim(),
      epoch: epochDate.toISOString(),
      epochMs: epochDate.getTime(),
      meanMotion,
      eccentricity,
      inclination,
      group: 'custom',
      tle: { name, line1, line2 },
      satrec,
    });
  }

  if (results.length === 0) {
    throw new Error('No valid TLE sets found.');
  }
  return results;
}

export function classifyOrbit(sat) {
  const mm = Number(sat?.meanMotion);
  const ecc = Number(sat?.eccentricity);
  const inc = Number(sat?.inclination);

  const isGeostationary =
    Number.isFinite(mm) &&
    Number.isFinite(ecc) &&
    Number.isFinite(inc) &&
    Math.abs(mm - 1.0027) < 0.05 &&
    ecc < 0.05 &&
    inc < 5;

  let regime = 'LEO';
  if (isGeostationary) {
    regime = 'GEO';
  } else if (mm < 1.5 && ecc < 0.25) {
    regime = 'IGSO/GSO';
  } else if (mm < 11.25 && ecc >= 0.25) {
    regime = 'HEO';
  } else if (mm <= 11.25) {
    regime = 'MEO';
  }

  return { isGeostationary, regime };
}

export function estimateSemiMajorAxisKm(meanMotionRevPerDay) {
  const nRadPerSec = (meanMotionRevPerDay * 2 * Math.PI) / 86400;
  return Math.cbrt(MU_KM3_S2 / (nRadPerSec * nRadPerSec));
}

export function isNeverVisibleFromLatitude(sat, observerLatDeg) {
  const { isGeostationary } = classifyOrbit(sat);
  if (isGeostationary) return false;
  if (!Number.isFinite(sat?.meanMotion) || sat.meanMotion <= 0) return false;
  if (sat.eccentricity >= 0.25) return false; // Eccentric HEO/Molniya orbits require full scan

  const aKm = estimateSemiMajorAxisKm(sat.meanMotion);
  const apogeeKm = aKm * (1 + sat.eccentricity);
  const ratio = Math.min(1, EARTH_RADIUS_KM / Math.max(EARTH_RADIUS_KM + 1, apogeeKm));
  const psiMaxDeg = Math.acos(ratio) * RAD2DEG;
  const effInc = sat.inclination > 90 ? 180 - sat.inclination : sat.inclination;

  // Conservative margin of 1.5° for oblateness / small eccentricity
  return Math.abs(observerLatDeg) > effInc + psiMaxDeg + 1.5;
}

export function getSolarPosition(date) {
  const jd = jday(date);
  const sun = sunPos(jd);
  const gmst = gstime(date);
  const subSolarLatDeg = sun.decl * RAD2DEG;
  const subSolarLonDeg = wrapLonDeg((sun.rtasc - gmst) * RAD2DEG);

  return {
    jd,
    gmst,
    rsun: sun.rsun,
    rtasc: sun.rtasc,
    decl: sun.decl,
    subSolarLatDeg,
    subSolarLonDeg,
  };
}

export function getObserverSolarElevationDeg(date, observerGd, precomputedSun = null) {
  const sun = precomputedSun || getSolarPosition(date);
  const sunEciKm = {
    x: sun.rsun.x * AU_KM,
    y: sun.rsun.y * AU_KM,
    z: sun.rsun.z * AU_KM,
  };
  const sunEcf = eciToEcf(sunEciKm, sun.gmst);
  const look = ecfToLookAngles(observerGd, sunEcf);
  return look.elevation * RAD2DEG;
}

export function propagateSatellite(sat, date, observerGd = null, options = {}) {
  if (!sat?.satrec) return null;
  const { includeRangeRate = Boolean(observerGd), solar = null } = options;

  let posVel;
  try {
    posVel = propagate(sat.satrec, date, { communityDecayCheckEnabled: true });
  } catch {
    return null;
  }

  if (!posVel || !posVel.position || !posVel.velocity || sat.satrec.error !== 0) {
    return null;
  }

  const { position, velocity } = posVel;
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z) ||
    !Number.isFinite(velocity.x) ||
    !Number.isFinite(velocity.y) ||
    !Number.isFinite(velocity.z)
  ) {
    return null;
  }

  const gmst = gstime(date);
  const gd = eciToGeodetic(position, gmst);
  const latDeg = gd.latitude * RAD2DEG;
  const lonDeg = wrapLonDeg(gd.longitude * RAD2DEG);
  const altitudeKm = gd.height;

  if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || !Number.isFinite(altitudeKm)) {
    return null;
  }

  const orbitalSpeedKmS = Math.hypot(velocity.x, velocity.y, velocity.z);

  const sunInfo = solar || getSolarPosition(date);
  let sf = shadowFraction(sunInfo.rsun, position);
  if (!Number.isFinite(sf)) sf = 0;
  sf = Math.max(0, Math.min(1, sf));

  let illumination = 'sunlit';
  if (sf >= 0.999) illumination = 'eclipsed';
  else if (sf > 0.001) illumination = 'penumbra';

  const result = {
    timeMs: date.getTime(),
    positionEci: position,
    velocityEci: velocity,
    gmst,
    latDeg,
    lonDeg,
    altitudeKm,
    orbitalSpeedKmS,
    shadowFraction: sf,
    sunlit: sf < 1,
    illumination,
    azimuthDeg: null,
    elevationDeg: null,
    rangeKm: null,
    rangeRateKmS: null,
  };

  if (observerGd) {
    const positionEcf = eciToEcf(position, gmst);
    const look = ecfToLookAngles(observerGd, positionEcf);
    result.azimuthDeg = wrapAzimuthDeg(look.azimuth * RAD2DEG);
    result.elevationDeg = look.elevation * RAD2DEG;
    result.rangeKm = look.rangeSat;

    if (includeRangeRate) {
      const dtSec = 0.5;
      const tPlus = new Date(date.getTime() + dtSec * 1000);
      const tMinus = new Date(date.getTime() - dtSec * 1000);
      const pvPlus = propagate(sat.satrec, tPlus, { communityDecayCheckEnabled: true });
      const pvMinus = propagate(sat.satrec, tMinus, { communityDecayCheckEnabled: true });
      if (pvPlus?.position && pvMinus?.position) {
        const rPlus = ecfToLookAngles(
          observerGd,
          eciToEcf(pvPlus.position, gstime(tPlus))
        ).rangeSat;
        const rMinus = ecfToLookAngles(
          observerGd,
          eciToEcf(pvMinus.position, gstime(tMinus))
        ).rangeSat;
        if (Number.isFinite(rPlus) && Number.isFinite(rMinus)) {
          result.rangeRateKmS = (rPlus - rMinus) / (2 * dtSec);
        }
      }
    }
  }

  return result;
}

export function splitTrackAtAntimeridian(samples) {
  const segments = [];
  let current = [];

  for (let i = 0; i < samples.length; i++) {
    const pt = samples[i];
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const diff = pt.lon - prev.lon;
      if (Math.abs(diff) > 180) {
        // Interpolate crossing latitude at ±180°
        let adjLon = pt.lon;
        let edgeOut = 180;
        let edgeIn = -180;
        if (diff > 180) {
          adjLon -= 360;
          edgeOut = -180;
          edgeIn = 180;
        } else {
          adjLon += 360;
          edgeOut = 180;
          edgeIn = -180;
        }
        const denom = adjLon - prev.lon;
        const t = Math.abs(denom) > 1e-9 ? (edgeOut - prev.lon) / denom : 0.5;
        const clampedT = Math.max(0, Math.min(1, t));
        const crossLat = prev.lat + clampedT * (pt.lat - prev.lat);
        const crossTime = prev.timeMs + clampedT * (pt.timeMs - prev.timeMs);

        current.push({ lat: crossLat, lon: edgeOut, timeMs: crossTime });
        segments.push(current);
        current = [{ lat: crossLat, lon: edgeIn, timeMs: crossTime }];
      }
    }
    current.push(pt);
  }

  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

export function computeGroundTrack(sat, centerDate) {
  if (!sat?.satrec) {
    return { pastSegments: [], futureSegments: [], periodMin: 90 };
  }

  const mm = Math.max(0.1, Number(sat.meanMotion) || 15);
  const periodMin = 1440 / mm;
  const pastMin = Math.min(0.5 * periodMin, 360);
  const futureMin = Math.min(1.0 * periodMin, 720);

  let stepSec = 15;
  if (periodMin > 130 && periodMin <= 240) stepSec = 30;
  else if (periodMin > 240) {
    stepSec = Math.max(60, Math.round(((pastMin + futureMin) * 60) / 360));
  }

  const centerMs = centerDate.getTime();
  const pastStartMs = centerMs - pastMin * 60_000;
  const futureEndMs = centerMs + futureMin * 60_000;
  const stepMs = stepSec * 1000;

  const samplePoint = (tMs) => {
    const d = new Date(tMs);
    const pv = propagate(sat.satrec, d, { communityDecayCheckEnabled: true });
    if (!pv?.position || sat.satrec.error !== 0) return null;
    const gd = eciToGeodetic(pv.position, gstime(d));
    const lat = gd.latitude * RAD2DEG;
    const lon = wrapLonDeg(gd.longitude * RAD2DEG);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon, timeMs: tMs };
  };

  const pastPoints = [];
  for (let t = pastStartMs; t < centerMs; t += stepMs) {
    const pt = samplePoint(t);
    if (pt) pastPoints.push(pt);
  }
  const centerPt = samplePoint(centerMs);
  if (centerPt) pastPoints.push(centerPt);

  const futurePoints = [];
  if (centerPt) futurePoints.push(centerPt);
  for (let t = centerMs + stepMs; t < futureEndMs; t += stepMs) {
    const pt = samplePoint(t);
    if (pt) futurePoints.push(pt);
  }
  const endPt = samplePoint(futureEndMs);
  if (endPt) futurePoints.push(endPt);

  return {
    periodMin,
    stepSec,
    pastSegments: splitTrackAtAntimeridian(pastPoints),
    futureSegments: splitTrackAtAntimeridian(futurePoints),
  };
}

export function computeFootprintPolygon(latDeg, lonDeg, altitudeKm, numPoints = 120) {
  const safeAlt = Math.max(1, altitudeKm);
  const psi = Math.acos(Math.min(1, EARTH_RADIUS_KM / (EARTH_RADIUS_KM + safeAlt)));
  const lat0 = latDeg * DEG2RAD;
  const lon0 = lonDeg * DEG2RAD;

  const sinLat0 = Math.sin(lat0);
  const cosLat0 = Math.cos(lat0);
  const sinPsi = Math.sin(psi);
  const cosPsi = Math.cos(psi);

  const rawPoints = [];
  for (let i = 0; i < numPoints; i++) {
    const bearing = (i / numPoints) * 2 * Math.PI;
    const sinLat = Math.max(-1, Math.min(1, sinLat0 * cosPsi + cosLat0 * sinPsi * Math.cos(bearing)));
    const lat = Math.asin(sinLat);
    const lon =
      lon0 +
      Math.atan2(
        Math.sin(bearing) * sinPsi * cosLat0,
        cosPsi - sinLat0 * sinLat
      );
    rawPoints.push({
      lat: lat * RAD2DEG,
      lon: wrapLonDeg(lon * RAD2DEG),
    });
  }

  const isPolarCap = Math.abs(lat0) + psi >= Math.PI / 2 - 1e-4;
  if (isPolarCap) {
    const poleLat = lat0 >= 0 ? 90 : -90;
    const sorted = [...rawPoints].sort((a, b) => a.lon - b.lon);
    // Interpolate seam crossing at -180 / +180 between sorted[0] and sorted[last]
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const span = first.lon + 360 - last.lon;
    const t = span > 1e-9 ? (180 - last.lon) / span : 0.5;
    const edgeLat = last.lat + t * (first.lat - last.lat);

    const polarRing = [
      { lat: edgeLat, lon: -180 },
      ...sorted,
      { lat: edgeLat, lon: 180 },
    ];

    return {
      radiusKm: EARTH_RADIUS_KM * psi,
      psiDeg: psi * RAD2DEG,
      isPolarCap: true,
      poleLat,
      points: polarRing,
      unwrappedPoints: rawPoints,
    };
  }

  // Unwrap around center longitude for clean 2D shifted rendering
  const unwrapped = [];
  let shift = 0;
  for (let i = 0; i < rawPoints.length; i++) {
    let lon = rawPoints[i].lon + shift;
    const refLon = i === 0 ? lonDeg : unwrapped[i - 1].lon;
    while (lon - refLon > 180) {
      shift -= 360;
      lon = rawPoints[i].lon + shift;
    }
    while (lon - refLon < -180) {
      shift += 360;
      lon = rawPoints[i].lon + shift;
    }
    unwrapped.push({ lat: rawPoints[i].lat, lon });
  }

  return {
    radiusKm: EARTH_RADIUS_KM * psi,
    psiDeg: psi * RAD2DEG,
    isPolarCap: false,
    poleLat: null,
    points: rawPoints,
    unwrappedPoints: unwrapped,
  };
}

export function computeTerminatorPolygon(date, stepDeg = 2) {
  const solar = getSolarPosition(date);
  let sunLat = solar.subSolarLatDeg;
  if (Math.abs(sunLat) < 0.05) {
    sunLat = sunLat >= 0 ? 0.05 : -0.05;
  }
  const tanSunLat = Math.tan(sunLat * DEG2RAD);
  const sunLon = solar.subSolarLonDeg;

  const points = [];
  for (let lon = -180; lon <= 180; lon += stepDeg) {
    const ha = (lon - sunLon) * DEG2RAD;
    const lat = Math.atan(-Math.cos(ha) / tanSunLat) * RAD2DEG;
    points.push({ lat, lon });
  }

  return {
    subSolarLatDeg: solar.subSolarLatDeg,
    subSolarLonDeg: solar.subSolarLonDeg,
    rsun: solar.rsun,
    gmst: solar.gmst,
    nightPoleLat: sunLat >= 0 ? -90 : 90,
    points,
  };
}

export function computeApparentMagnitude(propagated, observerGd, stdMag, solar = null) {
  if (
    !propagated ||
    !propagated.sunlit ||
    !propagated.positionEci ||
    !observerGd ||
    !Number.isFinite(stdMag) ||
    !Number.isFinite(propagated.elevationDeg) ||
    propagated.elevationDeg <= 0 ||
    !Number.isFinite(propagated.rangeKm)
  ) {
    return null;
  }

  const sunInfo = solar || getSolarPosition(new Date(propagated.timeMs));
  const sunEciKm = {
    x: sunInfo.rsun.x * AU_KM,
    y: sunInfo.rsun.y * AU_KM,
    z: sunInfo.rsun.z * AU_KM,
  };
  const obsEcf = geodeticToEcf(observerGd);
  const obsEci = ecfToEci(obsEcf, propagated.gmst);
  const satPos = propagated.positionEci;

  const sx = sunEciKm.x - satPos.x;
  const sy = sunEciKm.y - satPos.y;
  const sz = sunEciKm.z - satPos.z;
  const ox = obsEci.x - satPos.x;
  const oy = obsEci.y - satPos.y;
  const oz = obsEci.z - satPos.z;

  const sLen = Math.hypot(sx, sy, sz) || 1;
  const oLen = Math.hypot(ox, oy, oz) || 1;
  const cosPhi = Math.max(-1, Math.min(1, (sx * ox + sy * oy + sz * oz) / (sLen * oLen)));
  const phi = Math.acos(cosPhi);

  // Normalized Lambertian diffuse sphere phase law (0 mag offset at 90 deg phase)
  const phaseTerm = Math.max(0.015, Math.sin(phi) + (Math.PI - phi) * Math.cos(phi));
  const phaseMag = -2.5 * Math.log10(phaseTerm);

  const rangeMag = 5 * Math.log10(Math.max(100, propagated.rangeKm) / 1000);
  const penumbraMag =
    propagated.shadowFraction > 0.001
      ? -2.5 * Math.log10(Math.max(0.01, 1 - propagated.shadowFraction))
      : 0;

  // Rozenberg atmospheric extinction (kv = 0.20)
  const sinEl = Math.sin(Math.max(0.5, propagated.elevationDeg) * DEG2RAD);
  const airmass = Math.min(15, 1 / (sinEl + 0.025 * Math.exp(-11 * sinEl)));
  const extMag = 0.2 * (airmass - 1);

  return {
    magnitude: stdMag + rangeMag + phaseMag + penumbraMag + extMag,
    phaseDeg: phi * RAD2DEG,
    extMag,
  };
}

export function classifyViewingQuality(magnitude, observerSolarElDeg = -18) {
  if (!Number.isFinite(magnitude)) return null;

  const twilightPenalty =
    observerSolarElDeg >= -6
      ? Infinity
      : observerSolarElDeg > -9
      ? 2.0
      : observerSolarElDeg > -12
      ? 1.0
      : 0;
  const effectiveMag = magnitude + twilightPenalty;

  if (magnitude <= 1.0 && effectiveMag <= 2.5) {
    return {
      tier: 'bright',
      label: 'Naked Eye · Bright',
      shortLabel: 'Bright',
      gear: 'Naked Eye',
      nakedEye: true,
    };
  }
  if (magnitude <= 4.0 && effectiveMag <= 4.2) {
    return {
      tier: 'naked-eye',
      label: 'Naked Eye',
      shortLabel: 'Naked Eye',
      gear: 'Naked Eye',
      nakedEye: true,
    };
  }
  if (magnitude <= 7.5) {
    return {
      tier: 'binoculars',
      label: 'Binoculars',
      shortLabel: 'Binoculars',
      gear: 'Binoculars',
      nakedEye: false,
    };
  }
  return {
    tier: 'telescope',
    label: 'Telescope Only',
    shortLabel: 'Telescope',
    gear: 'Telescope',
    nakedEye: false,
  };
}

export function formatMagnitude(mag, isEstimated = false) {
  if (!Number.isFinite(mag)) return '--';
  const rounded = Math.abs(mag) < 0.05 ? 0 : mag;
  const sign = rounded > 0 ? '+' : '';
  return `${isEstimated ? '~' : ''}${sign}${rounded.toFixed(1)}`;
}

