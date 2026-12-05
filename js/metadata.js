/**
 * Curated catalog metadata, satellite role inference, COSPAR launch year parsing,
 * and plain-English orbital summaries for the Target Info Panel & catalog browser.
 */
import { classifyOrbit, estimateSemiMajorAxisKm, EARTH_RADIUS_KM } from './orbit.js';

export const GROUP_INFO = {
  stations: {
    id: 'stations',
    label: 'Stations',
    fullLabel: 'Space Stations',
    shortDesc: 'Crewed orbital outposts & docked spacecraft',
    shape: 'diamond',
  },
  visual: {
    id: 'visual',
    label: 'Brightest',
    fullLabel: 'Brightest Visual',
    shortDesc: 'Brightest naked-eye visible satellites & large spacecraft',
    shape: 'circle',
  },
  weather: {
    id: 'weather',
    label: 'Weather',
    fullLabel: 'Weather Satellites',
    shortDesc: 'Polar-orbiting & geostationary meteorological spacecraft',
    shape: 'square',
  },
  custom: {
    id: 'custom',
    label: 'Custom',
    fullLabel: 'Custom Targets',
    shortDesc: 'User-imported TLE & OMM orbital elements',
    shape: 'circle',
  },
};

export const CURATED_SATS = {
  25544: {
    role: 'Crewed Space Station',
    operator: 'NASA / Roscosmos / ESA / JAXA / CSA',
    stdMag: -1.8,
    description:
      'The International Space Station—the largest human-made structure in low Earth orbit and usually the brightest artificial object in the twilight sky.',
  },
  48274: {
    role: 'Crewed Space Station',
    operator: 'CMSA (China)',
    stdMag: 0.3,
    description:
      'Tiangong (Tianhe core module) modular Chinese space station in a 41.5° inclined low Earth orbit, easily visible with the naked eye.',
  },
  100421: {
    role: 'Commercial Space Station',
    operator: 'Commercial LEO',
    stdMag: 0.8,
    description:
      'Next-generation commercial orbital station cataloged under 6-digit NORAD IDs (100000+) using CCSDS OMM orbital elements.',
  },
  20580: {
    role: 'Space Telescope',
    operator: 'NASA / ESA',
    stdMag: 2.3,
    description:
      'The Hubble Space Telescope orbiting in a low-inclination (28.5°) orbit—visible from low and mid latitudes, never rising from high polar latitudes.',
  },
  100000: {
    role: 'Bright LEO Spacecraft',
    operator: 'Public Catalog (100000+)',
    stdMag: 4.2,
    description:
      'First spacecraft assigned a 6-digit NORAD catalog number after the July 2026 5-digit catalog rollover.',
  },
  16908: {
    role: 'Geodetic Satellite',
    operator: 'JAXA (Japan)',
    stdMag: 2.1,
    description:
      'Ajisai (Experimental Geodetic Satellite)—a 2.15 m mirror-covered sphere used for laser ranging that produces rhythmic optical flashes in twilight.',
  },
  27386: {
    role: 'Earth Observation (Inactive)',
    operator: 'ESA',
    stdMag: 2.6,
    description:
      'Decommissioned European environmental satellite; its massive 10-meter bus and solar array make it a bright, steady twilight target.',
  },
  28646: {
    role: 'Radar Imaging Satellite',
    operator: 'NRO (USA)',
    stdMag: 2.4,
    description:
      'Large synthetic-aperture radar reconnaissance spacecraft noted for bright naked-eye passes across mid-latitudes.',
  },
  28931: {
    role: 'Earth Observation (Inactive)',
    operator: 'JAXA (Japan)',
    stdMag: 3.5,
    description:
      'Advanced Land Observing Satellite (Daichi), a large sun-synchronous Earth observation platform visible during dawn and dusk.',
  },
  36508: {
    role: 'Cryosphere Altimeter',
    operator: 'ESA',
    stdMag: 4.4,
    description:
      'Polar-orbiting ESA mission measuring thickness changes across Earth’s sea ice sheets and glaciers.',
  },
  40697: {
    role: 'Multispectral Imaging',
    operator: 'ESA / Copernicus',
    stdMag: 4.2,
    description:
      'Copernicus Sentinel-2A optical Earth-imaging satellite in a sun-synchronous polar orbit.',
  },
  41335: {
    role: 'Ocean & Land Monitor',
    operator: 'ESA / EUMETSAT',
    stdMag: 4.3,
    description:
      'Copernicus Sentinel-3A spacecraft measuring sea-surface topography, ocean color, and land temperatures.',
  },
  25400: {
    role: 'Spent Rocket Body',
    operator: 'Zenit-2 Upper Stage',
    stdMag: 2.8,
    description:
      'Large Zenit-2 second-stage rocket booster in high-inclination LEO; reflects sunlight prominently and often varies in brightness as it tumbles.',
  },
  43013: {
    role: 'Polar Weather Satellite',
    operator: 'NOAA / NASA',
    stdMag: 4.5,
    description:
      'NOAA-20 (JPSS-1) polar-orbiting weather satellite delivering global atmospheric soundings and storm imagery twice daily.',
  },
  54234: {
    role: 'Polar Weather Satellite',
    operator: 'NOAA / NASA',
    stdMag: 4.5,
    description:
      'NOAA-21 (JPSS-2) afternoon-orbit polar weather satellite monitoring severe storms, sea ice, and atmospheric profiles.',
  },
  38771: {
    role: 'Polar Weather Satellite',
    operator: 'EUMETSAT',
    stdMag: 4.0,
    description:
      'MetOp-B sun-synchronous morning-orbit meteorological satellite providing high-resolution atmospheric data for global forecasts.',
  },
  43689: {
    role: 'Polar Weather Satellite',
    operator: 'EUMETSAT',
    stdMag: 4.0,
    description:
      'MetOp-C European polar-orbiting weather satellite flying in tandem with MetOp-B.',
  },
  51850: {
    role: 'Geostationary Weather (GOES-West)',
    operator: 'NOAA',
    stdMag: 4.5,
    description:
      'GOES-18 geostationary weather satellite parked over ~137°W, continuously imaging the Pacific Ocean and western Americas.',
  },
  60133: {
    role: 'Geostationary Weather (GOES-East)',
    operator: 'NOAA',
    stdMag: 4.5,
    description:
      'GOES-19 geostationary weather satellite stationed near ~75°W, watching the Atlantic basin and eastern Americas.',
  },
  41836: {
    role: 'Geostationary Weather',
    operator: 'JMA (Japan)',
    stdMag: 4.5,
    description:
      'Himawari-9 geostationary meteorological satellite hovering over ~140.7°E for continuous East Asia & Western Pacific monitoring.',
  },
  49336: {
    role: 'Inclined Geosynchronous Navigation',
    operator: 'Cabinet Office / JAXA',
    stdMag: 4.8,
    description:
      'Michibiki-1R (QZS-1R) in an asymmetric figure-8 tundra-style geosynchronous orbit providing high-elevation coverage over Japan.',
  },
  25485: {
    role: 'Highly Elliptical Communications',
    operator: 'Russian Space Forces',
    stdMag: 4.5,
    description:
      'Molniya 3-50 in a 12-hour highly elliptical orbit (63.4° incl.) that lingers high over northern latitudes near apogee.',
  },
};

export function parseLaunchYear(objectId) {
  if (!objectId || typeof objectId !== 'string') return null;
  const m = objectId.trim().match(/^(\d{4})-/);
  if (!m) return null;
  const yr = Number(m[1]);
  return yr >= 1957 && yr <= 2100 ? yr : null;
}

function inferRoleFromNameAndGroup(name, group) {
  const upper = String(name || '').toUpperCase();

  if (/\bR\/B\b|ROCKET|CENTAUR|BREEZE|FRIGATE|FREGAT|FALCON/.test(upper)) {
    return {
      role: 'Spent Rocket Body',
      operator: 'Launch Upper Stage',
      stdMag: 3.2,
      description:
        'Discarded upper-stage launch vehicle still in orbit; large cylindrical boosters often shine brightly and tumble slowly.',
    };
  }
  if (/\bDEB\b|DEBRIS|FRAG/.test(upper)) {
    return {
      role: 'Tracked Space Debris',
      operator: 'Cataloged Fragment',
      stdMag: 6.5,
      description:
        'Cataloged non-functional object or mission fragment tracked by space surveillance radars.',
    };
  }
  if (/SOYUZ|PROGRESS|DRAGON|CYGNUS|TIANZHOU|SHENZHOU|HTV/.test(upper)) {
    return {
      role: 'Visiting Spacecraft',
      operator: 'Crewed / Cargo Vehicle',
      stdMag: 2.0,
      description:
        'Orbital crew or cargo resupply spacecraft supporting space station operations.',
    };
  }
  if (/NOAA|METOP|GOES|METEOSAT|HIMAWARI|FENGYUN|DMSP|ELEKTRO/.test(upper)) {
    return {
      role: 'Weather Satellite',
      operator: 'Meteorological Agency',
      stdMag: 4.5,
      description:
        'Operational weather spacecraft monitoring cloud cover, atmospheric profiles, and storms.',
    };
  }
  if (/SENTINEL|LANDSAT|TERRA|AQUA|ENVISAT|ALOS|CRYOSAT|RADARSAT|JASON/.test(upper)) {
    return {
      role: 'Earth Observation',
      operator: 'Remote Sensing Mission',
      stdMag: 4.5,
      description:
        'Scientific Earth-observing spacecraft mapping oceans, land cover, ice, or atmospheric chemistry.',
    };
  }
  if (/STARLINK|ONEWEB|IRIDIUM|ORBCOMM|GLOBALSTAR|INTELSAT|SES/.test(upper)) {
    return {
      role: 'Communications Satellite',
      operator: 'Telecom Constellation',
      stdMag: 5.8,
      description:
        'Spacecraft relaying broadband, voice, or telemetry traffic across global ground networks.',
    };
  }
  if (/GPS|NAVSTAR|GALILEO|GLONASS|BEIDOU|QZS/.test(upper)) {
    return {
      role: 'Navigation Satellite',
      operator: 'GNSS Constellation',
      stdMag: 4.5,
      description:
        'Global navigation spacecraft broadcasting precision timing and positioning signals.',
    };
  }

  if (group === 'stations') {
    return {
      role: 'Station / Docked Module',
      operator: 'Orbital Human Spaceflight',
      stdMag: 1.5,
      description:
        'Space station module or visiting spacecraft tracked in the CelesTrak Stations catalog.',
    };
  }
  if (group === 'weather') {
    return {
      role: 'Weather Satellite',
      operator: 'Meteorological Mission',
      stdMag: 4.5,
      description:
        'Meteorological spacecraft tracked in the CelesTrak Weather catalog.',
    };
  }
  if (group === 'visual') {
    return {
      role: 'Bright Visual Target',
      operator: 'Brightest Sky Catalog',
      stdMag: 3.8,
      description:
        'Large, reflective spacecraft or upper stage selected for naked-eye visibility during twilight passes.',
    };
  }
  return {
    role: 'Custom Orbital Target',
    operator: 'User Imported Elements',
    stdMag: 5.0,
    description: 'User-imported spacecraft propagated locally via client-side SGP4/SDP4.',
  };
}

export function getStandardMagnitude(sat) {
  const curated = sat ? CURATED_SATS[sat.noradId] : null;
  if (curated && Number.isFinite(curated.stdMag)) {
    return { stdMag: curated.stdMag, isEstimated: false };
  }
  const inferred = inferRoleFromNameAndGroup(sat?.name, sat?.group);
  return { stdMag: inferred.stdMag ?? 5.0, isEstimated: true };
}

function formatLonShort(lonDeg) {
  if (!Number.isFinite(lonDeg)) return 'the equator';
  const ew = lonDeg >= 0 ? 'E' : 'W';
  return `${Math.abs(lonDeg).toFixed(0)}°${ew}`;
}

export function describeSatellite(sat, propagated = null, orbitInfo = null) {
  const orbit = orbitInfo || classifyOrbit(sat);
  const curated = CURATED_SATS[sat.noradId];
  const base = curated || inferRoleFromNameAndGroup(sat.name, sat.group);
  const launchYear = parseLaunchYear(sat.objectId);

  const periodMin = sat.meanMotion > 0 ? 1440 / sat.meanMotion : 0;
  const estAltKm = Number.isFinite(propagated?.altitudeKm)
    ? propagated.altitudeKm
    : Math.max(120, estimateSemiMajorAxisKm(Math.max(0.1, sat.meanMotion)) - EARTH_RADIUS_KM);

  let orbitSummary = '';
  if (orbit.isGeostationary) {
    const stationLon = propagated ? formatLonShort(propagated.lonDeg) : 'the equator';
    orbitSummary = `Geostationary · hovers fixed over ${stationLon} at ~${Math.round(estAltKm).toLocaleString()} km`;
  } else if (orbit.regime === 'IGSO/GSO') {
    orbitSummary = `Inclined Geosynchronous · 24h figure-8 track (${sat.inclination.toFixed(1)}° incl.)`;
  } else if (orbit.regime === 'HEO') {
    const hrs = (periodMin / 60).toFixed(1);
    orbitSummary = `Highly Elliptical Orbit · ${hrs}h period (${sat.inclination.toFixed(1)}° incl.)`;
  } else if (orbit.regime === 'MEO') {
    const hrs = (periodMin / 60).toFixed(1);
    orbitSummary = `Medium Earth Orbit · ${hrs}h period at ~${Math.round(estAltKm).toLocaleString()} km (${sat.inclination.toFixed(1)}° incl.)`;
  } else {
    orbitSummary = `Low Earth Orbit · circles Earth every ${Math.round(periodMin)} min at ${Math.round(estAltKm).toLocaleString()} km (${sat.inclination.toFixed(1)}° incl.)`;
  }

  return {
    role: base.role,
    operator: base.operator,
    launchYear,
    description: base.description,
    orbitSummary,
    categoryLabel: GROUP_INFO[sat.group]?.label || 'Target',
  };
}
