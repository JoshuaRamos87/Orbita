import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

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
  isNeverVisibleFromLatitude,
  makeObserverGd,
  parseCustomInput,
  parseOmmRecord,
  propagateSatellite,
} from '../js/orbit.js';
import { computeDarkWindows, predictPasses, scanVisibleTonight } from '../js/passes.js';
import { GROUP_INFO, describeSatellite, getStandardMagnitude, parseLaunchYear } from '../js/metadata.js';
import {
  OFFLINE_CITIES,
  PRESET_CITIES,
  estimateTimeZoneFromLon,
  formatTimeInZone,
  getTimeZoneAbbr,
  isValidTimeZone,
  loadObserverLocation,
  loadPrefs,
  resolveTimeZoneForCoords,
  saveObserverLocation,
  savePrefs,
  searchPlaces,
} from '../js/storage.js';
import { decodeWorldTopology } from '../js/topo.js';

const fallbackJson = JSON.parse(
  fs.readFileSync(new URL('../data/fallback-omm.json', import.meta.url), 'utf8')
);
const worldTopoJson = JSON.parse(
  fs.readFileSync(new URL('../data/world-110m.json', import.meta.url), 'utf8')
);

const SF_OBS = { name: 'San Francisco', lat: 37.7749, lon: -122.4194, alt: 16 };
const REYKJAVIK_OBS = { name: 'Reykjavik', lat: 64.1466, lon: -21.9426, alt: 14 };
const SNAPSHOT_DATE = new Date(fallbackJson.generatedAt || '2026-12-04T12:00:00Z');
const DEC_SOLSTICE_DATE = new Date('2026-12-04T12:00:00Z');
const EPOCH_DATE = SNAPSHOT_DATE;

const FIXTURE_6DIGIT_A = {
  OBJECT_NAME: 'SARAMAGO-TEST',
  OBJECT_ID: '2026-001A',
  EPOCH: '2026-12-04T12:00:00.000000',
  MEAN_MOTION: 15.12,
  ECCENTRICITY: 0.0005,
  INCLINATION: 53.2,
  RA_OF_ASC_NODE: 120.4,
  ARG_OF_PERICENTER: 45.0,
  MEAN_ANOMALY: 180.0,
  EPHEMERIS_TYPE: 0,
  CLASSIFICATION_TYPE: 'U',
  NORAD_CAT_ID: 100000,
  ELEMENT_SET_NO: 1,
  REV_AT_EPOCH: 1200,
  BSTAR: 0.0001,
  MEAN_MOTION_DOT: 0.00002,
  MEAN_MOTION_DDOT: 0,
};

const FIXTURE_6DIGIT_B = {
  ...FIXTURE_6DIGIT_A,
  OBJECT_NAME: 'STARLAB-DEMO',
  OBJECT_ID: '2026-052A',
  MEAN_MOTION: 15.48,
  INCLINATION: 51.6,
  NORAD_CAT_ID: 100421,
};

const FIXTURE_QZS1R = {
  OBJECT_NAME: 'QZS-1R',
  OBJECT_ID: '2021-096A',
  EPOCH: '2026-12-04T12:00:00.000000',
  MEAN_MOTION: 1.0027,
  ECCENTRICITY: 0.075,
  INCLINATION: 41.2,
  RA_OF_ASC_NODE: 190.0,
  ARG_OF_PERICENTER: 270.0,
  MEAN_ANOMALY: 40.0,
  EPHEMERIS_TYPE: 0,
  CLASSIFICATION_TYPE: 'U',
  NORAD_CAT_ID: 49336,
  ELEMENT_SET_NO: 1,
  REV_AT_EPOCH: 1800,
  BSTAR: 0,
  MEAN_MOTION_DOT: 0,
  MEAN_MOTION_DDOT: 0,
};

const FIXTURE_MOLNIYA = {
  OBJECT_NAME: 'MOLNIYA 3-50',
  OBJECT_ID: '1999-036A',
  EPOCH: '2026-12-04T12:00:00.000000',
  MEAN_MOTION: 2.006,
  ECCENTRICITY: 0.72,
  INCLINATION: 63.4,
  RA_OF_ASC_NODE: 95.0,
  ARG_OF_PERICENTER: 270.0,
  MEAN_ANOMALY: 120.0,
  EPHEMERIS_TYPE: 0,
  CLASSIFICATION_TYPE: 'U',
  NORAD_CAT_ID: 25485,
  ELEMENT_SET_NO: 1,
  REV_AT_EPOCH: 19800,
  BSTAR: 0,
  MEAN_MOTION_DOT: 0.000001,
  MEAN_MOTION_DDOT: 0,
};

test('parses all fallback OMM records including 6-digit NORAD IDs (100000+)', () => {
  const allSats = [];
  for (const [grp, records] of Object.entries(fallbackJson.groups)) {
    for (const rec of records) {
      const parsed = parseOmmRecord(rec, grp);
      allSats.push(parsed);
      assert.ok(parsed.noradId > 0);
      assert.equal(parsed.satrec.error, 0);
    }
  }
  assert.ok(allSats.length > 0, 'Expected live fallback OMM records');

  const saramago = parseOmmRecord(FIXTURE_6DIGIT_A, 'visual');
  const starlab = parseOmmRecord(FIXTURE_6DIGIT_B, 'stations');
  assert.equal(saramago.noradId, 100000);
  assert.equal(starlab.noradId, 100421);
  assert.equal(saramago.id, '100000');
  assert.equal(starlab.id, '100421');
  assert.equal(saramago.satrec.error, 0);
  assert.equal(starlab.satrec.error, 0);
});

test('parses custom 3-line TLE, 2-line TLE, and OMM JSON cleanly', () => {
  const tle3 = [
    'ISS (ZARYA)',
    '1 25544U 98067A   26338.50000000  .00007500  00000+0  14200-3 0  9995',
    '2 25544  51.6416 188.4200 0005120  64.1500 295.9500 15.49501200484201',
  ].join('\n');
  const from3 = parseCustomInput(tle3);
  assert.equal(from3.length, 1);
  assert.equal(from3[0].noradId, 25544);
  assert.equal(from3[0].name, 'ISS (ZARYA)');
  assert.ok(Math.abs(from3[0].meanMotion - 15.495012) < 1e-4);

  const tle2 = tle3.split('\n').slice(1).join('\n');
  const from2 = parseCustomInput(tle2);
  assert.equal(from2.length, 1);
  assert.equal(from2[0].noradId, 25544);

  const ommJson = JSON.stringify(FIXTURE_6DIGIT_A);
  const fromJson = parseCustomInput(ommJson);
  assert.equal(fromJson.length, 1);
  assert.equal(fromJson[0].noradId, 100000);

  assert.throws(() => parseCustomInput('garbage data'), /Unrecognized TLE/);
});

test('handles decayed / corrupted satellite propagation gracefully without throwing', () => {
  const decayedOmm = {
    OBJECT_NAME: 'DECAYED SAT',
    OBJECT_ID: '1980-001A',
    EPOCH: '2000-01-01T00:00:00.000000',
    MEAN_MOTION: 16.5,
    ECCENTRICITY: 0.01,
    INCLINATION: 51.6,
    RA_OF_ASC_NODE: 10,
    ARG_OF_PERICENTER: 20,
    MEAN_ANOMALY: 30,
    EPHEMERIS_TYPE: 0,
    CLASSIFICATION_TYPE: 'U',
    NORAD_CAT_ID: 99991,
    ELEMENT_SET_NO: 1,
    REV_AT_EPOCH: 100,
    BSTAR: 0.5,
    MEAN_MOTION_DOT: 0.2,
    MEAN_MOTION_DDOT: 0,
  };
  const sat = parseOmmRecord(decayedOmm, 'custom');
  const farFuture = new Date('2026-12-04T12:00:00Z');
  const res = propagateSatellite(sat, farFuture, makeObserverGd(SF_OBS.lat, SF_OBS.lon, SF_OBS.alt));
  assert.equal(res, null);
});

test('true GEO check distinguishes GEO from IGSO, Molniya, and LEO', () => {
  const goes18 = parseOmmRecord(fallbackJson.groups.weather.find((r) => r.NORAD_CAT_ID === 51850));
  const qzs1r = parseOmmRecord(FIXTURE_QZS1R, 'weather');
  const molniya = parseOmmRecord(FIXTURE_MOLNIYA, 'weather');
  const iss = parseOmmRecord(fallbackJson.groups.stations.find((r) => r.NORAD_CAT_ID === 25544));

  assert.equal(classifyOrbit(goes18).isGeostationary, true);
  assert.equal(classifyOrbit(goes18).regime, 'GEO');
  assert.equal(classifyOrbit(qzs1r).isGeostationary, false);
  assert.equal(classifyOrbit(molniya).isGeostationary, false);
  assert.equal(classifyOrbit(iss).isGeostationary, false);

  const goesPred = predictPasses(goes18, SF_OBS, { startDate: EPOCH_DATE });
  assert.equal(goesPred.status, 'geostationary');
  assert.ok(goesPred.fixedLook.elevationDeg > 40, 'GOES-18 should be visible above SF horizon');
});

test('never-visible check catches Hubble from Reykjavik while allowing San Francisco', () => {
  const hubble = parseOmmRecord(fallbackJson.groups.visual.find((r) => r.NORAD_CAT_ID === 20580));
  assert.equal(isNeverVisibleFromLatitude(hubble, REYKJAVIK_OBS.lat), true);
  assert.equal(isNeverVisibleFromLatitude(hubble, SF_OBS.lat), false);

  const reykRes = predictPasses(hubble, REYKJAVIK_OBS, { startDate: EPOCH_DATE });
  assert.equal(reykRes.status, 'never-visible');

  const sfRes = predictPasses(hubble, SF_OBS, { startDate: EPOCH_DATE });
  assert.equal(sfRes.status, 'ok');
  assert.ok(sfRes.passes.length > 0, 'Hubble should have passes over San Francisco');
});

test('72h pass predictor: orbital speed, range rate sign, binary-search AOS/LOS, golden-section TCA, and in-progress pass', () => {
  const iss = parseOmmRecord(fallbackJson.groups.stations.find((r) => r.NORAD_CAT_ID === 25544));
  const obsGd = makeObserverGd(SF_OBS.lat, SF_OBS.lon, SF_OBS.alt);

  const stEpoch = propagateSatellite(iss, EPOCH_DATE, obsGd);
  assert.ok(stEpoch.orbitalSpeedKmS > 7.4 && stEpoch.orbitalSpeedKmS < 7.9, 'ISS orbital speed ~7.66 km/s');

  const pred = predictPasses(iss, SF_OBS, { startDate: EPOCH_DATE, hours: 72 });
  assert.equal(pred.status, 'ok');
  assert.ok(pred.passes.length >= 4, `Expected multiple ISS passes, got ${pred.passes.length}`);

  const pass = pred.passes.find((p) => p.maxElDeg > 15) || pred.passes[0];
  const stAos = propagateSatellite(iss, new Date(pass.aosMs), obsGd);
  const stTca = propagateSatellite(iss, new Date(pass.tcaMs), obsGd);
  const stLos = propagateSatellite(iss, new Date(pass.losMs), obsGd);

  assert.ok(Math.abs(stAos.elevationDeg) < 0.25, `AOS elevation should be near 0°, got ${stAos.elevationDeg}`);
  assert.ok(Math.abs(stLos.elevationDeg) < 0.25, `LOS elevation should be near 0°, got ${stLos.elevationDeg}`);

  // Golden-section TCA optimality check
  const stBefore = propagateSatellite(iss, new Date(pass.tcaMs - 2000), obsGd);
  const stAfter = propagateSatellite(iss, new Date(pass.tcaMs + 2000), obsGd);
  assert.ok(stTca.elevationDeg >= stBefore.elevationDeg - 0.02);
  assert.ok(stTca.elevationDeg >= stAfter.elevationDeg - 0.02);

  // Range rate: approaching (<0) before TCA, ~0 at TCA, receding (>0) after TCA
  const midApproach = propagateSatellite(iss, new Date(Math.round((pass.aosMs + pass.tcaMs) / 2)), obsGd);
  const midRecede = propagateSatellite(iss, new Date(Math.round((pass.tcaMs + pass.losMs) / 2)), obsGd);
  assert.ok(midApproach.rangeRateKmS < -0.5, `Expected negative range rate before TCA, got ${midApproach.rangeRateKmS}`);
  assert.ok(Math.abs(stTca.rangeRateKmS) < 0.35, `Expected ~0 range rate near TCA, got ${stTca.rangeRateKmS}`);
  assert.ok(midRecede.rangeRateKmS > 0.5, `Expected positive range rate after TCA, got ${midRecede.rangeRateKmS}`);

  // In-progress pass check: start mid-pass and ensure predictor back-scans AOS
  const midTime = new Date(pass.tcaMs);
  const inProgPred = predictPasses(iss, SF_OBS, { startDate: midTime, hours: 12 });
  assert.equal(inProgPred.status, 'ok');
  assert.ok(inProgPred.passes.length >= 1);
  assert.equal(inProgPred.passes[0].inProgress, true);
  assert.ok(Math.abs(inProgPred.passes[0].aosMs - pass.aosMs) <= 2000);
});

test('solar ephemeris, eclipse transition detection, and dark-window Visible Tonight scanner', () => {
  const obsGd = makeObserverGd(SF_OBS.lat, SF_OBS.lon, SF_OBS.alt);
  const darkWindows = computeDarkWindows(SF_OBS, EPOCH_DATE, 24, 5);
  assert.ok(darkWindows.length >= 1, 'Expected dark window over 24h in San Francisco');

  for (const w of darkWindows) {
    const midSolEl = getObserverSolarElevationDeg(new Date((w.startMs + w.endMs) / 2), obsGd);
    assert.ok(midSolEl < -6, `Mid-dark-window solar elevation should be < -6°, got ${midSolEl}`);
  }

  const pool = [
    ...fallbackJson.groups.stations,
    ...fallbackJson.groups.visual,
  ].map((r) => parseOmmRecord(r));

  const tonight = scanVisibleTonight(pool, SF_OBS, {
    startDate: EPOCH_DATE,
    hours: 48,
    minElevationDeg: 5,
    maxSatellites: 15,
  });
  assert.ok(tonight.sightings.length >= 1, 'Expected at least 1 visible pass over next 48h');
  for (const s of tonight.sightings) {
    assert.equal(s.visibility, 'visible');
    assert.ok(s.arc.some((pt) => pt.visibleAtPoint && pt.observerSolarElDeg < -6 && pt.sunlit));
  }

  // Verify partial-eclipse passes record shadow enter/exit events consistently
  const iss = pool.find((s) => s.noradId === 25544);
  const issPred = predictPasses(iss, SF_OBS, { startDate: EPOCH_DATE, hours: 72 });
  for (const p of issPred.passes) {
    if (p.partialEclipse) {
      assert.ok(p.eclipseEvents.length >= 1, 'Partial eclipse pass must include shadow transition event');
    }
  }
});

test('antimeridian ground track splitting interpolates ±180° crossings without horizontal streaks', () => {
  const noaa20 = parseOmmRecord(fallbackJson.groups.weather.find((r) => r.NORAD_CAT_ID === 43013));
  const track = computeGroundTrack(noaa20, EPOCH_DATE);
  assert.ok(track.pastSegments.length >= 1);
  assert.ok(track.futureSegments.length >= 1);

  for (const seg of [...track.pastSegments, ...track.futureSegments]) {
    for (let i = 1; i < seg.length; i++) {
      const dLon = Math.abs(seg[i].lon - seg[i - 1].lon);
      assert.ok(dLon <= 180, `Segment jumped ${dLon}° longitude across antimeridian`);
    }
  }
});

test('geodesic footprint handles both standard and polar-cap wrap cases, and terminator computes smoothly', () => {
  const normalFp = computeFootprintPolygon(37.77, -122.42, 420);
  assert.equal(normalFp.isPolarCap, false);
  assert.ok(normalFp.radiusKm > 2000 && normalFp.radiusKm < 2500);

  const polarFp = computeFootprintPolygon(84.5, 15.0, 830);
  assert.equal(polarFp.isPolarCap, true);
  assert.equal(polarFp.poleLat, 90);
  assert.equal(polarFp.points[0].lon, -180);
  assert.equal(polarFp.points[polarFp.points.length - 1].lon, 180);

  const term = computeTerminatorPolygon(DEC_SOLSTICE_DATE, 2);
  assert.equal(term.points[0].lon, -180);
  assert.equal(term.points[term.points.length - 1].lon, 180);
  assert.ok(term.subSolarLatDeg < -20, 'December solar declination should be south of -20°');
});

test('decodes Natural Earth world-110m TopoJSON cleanly with Antarctica polar flag and Fiji unwrap', () => {
  const topo = decodeWorldTopology(worldTopoJson);
  assert.equal(topo.landRings.length, 125);
  assert.equal(topo.countryRings.length, 285);

  const polarSouth = topo.landRings.filter((r) => r.isPolarSouth);
  assert.equal(polarSouth.length, 1);

  for (const ring of topo.landRings) {
    if (!ring.isPolarSouth) {
      for (let i = 1; i < ring.unwrappedPoints.length; i++) {
        const dLon = Math.abs(ring.unwrappedPoints[i].lon - ring.unwrappedPoints[i - 1].lon);
        assert.ok(dLon <= 180, `Unwrapped land ring jumped ${dLon}°`);
      }
    }
  }
});

test('catalog metadata describes curated targets, rocket bodies/debris, launch years, and LEO/GEO orbits', () => {
  assert.equal(GROUP_INFO.visual.label, 'Brightest');
  assert.equal(GROUP_INFO.stations.shape, 'diamond');
  assert.equal(GROUP_INFO.weather.shape, 'square');

  assert.equal(parseLaunchYear('1998-067A'), 1998);
  assert.equal(parseLaunchYear('2026-052A'), 2026);
  assert.equal(parseLaunchYear('invalid'), null);

  const iss = parseOmmRecord(fallbackJson.groups.stations.find((r) => r.NORAD_CAT_ID === 25544), 'stations');
  const issDesc = describeSatellite(iss);
  assert.equal(issDesc.role, 'Crewed Space Station');
  assert.equal(issDesc.launchYear, 1998);
  assert.match(issDesc.orbitSummary, /Low Earth Orbit/);

  const goes18 = parseOmmRecord(fallbackJson.groups.weather.find((r) => r.NORAD_CAT_ID === 51850), 'weather');
  const goesProp = propagateSatellite(goes18, EPOCH_DATE);
  const goesDesc = describeSatellite(goes18, goesProp);
  assert.match(goesDesc.role, /Geostationary Weather/);
  assert.match(goesDesc.orbitSummary, /Geostationary · hovers fixed/);

  const rbDesc = describeSatellite({
    noradId: 88888,
    name: 'ARIANE 5 R/B',
    objectId: '2019-011B',
    group: 'visual',
    meanMotion: 14.5,
    eccentricity: 0.002,
    inclination: 98.2,
  });
  assert.equal(rbDesc.role, 'Spent Rocket Body');
  assert.equal(rbDesc.launchYear, 2019);

  const debDesc = describeSatellite({
    noradId: 88889,
    name: 'COSMOS 1408 DEB',
    objectId: '1982-092K',
    group: 'visual',
    meanMotion: 15.2,
    eccentricity: 0.003,
    inclination: 82.5,
  });
  assert.equal(debDesc.role, 'Tracked Space Debris');
  assert.equal(debDesc.launchYear, 1982);
});

test('computes apparent visual magnitude and viewing gear tiers across LEO and GEO regimes', () => {
  const iss = parseOmmRecord(fallbackJson.groups.stations.find((r) => r.NORAD_CAT_ID === 25544), 'stations');
  const issStd = getStandardMagnitude(iss);
  assert.equal(issStd.stdMag, -1.8);
  assert.equal(issStd.isEstimated, false);

  const goes18 = parseOmmRecord(fallbackJson.groups.weather.find((r) => r.NORAD_CAT_ID === 51850), 'weather');
  const goesStd = getStandardMagnitude(goes18);
  assert.equal(goesStd.stdMag, 4.5);

  const obsGd = makeObserverGd(SF_OBS.lat, SF_OBS.lon, SF_OBS.alt);
  const solar = getSolarPosition(EPOCH_DATE);

  // Verify eclipsed / below-horizon states return null
  assert.equal(computeApparentMagnitude({ sunlit: false, elevationDeg: 45, rangeKm: 500, eci: { x: 7000, y: 0, z: 0 } }, obsGd, -1.8, solar), null);
  assert.equal(computeApparentMagnitude({ sunlit: true, elevationDeg: -2, rangeKm: 2500, eci: { x: 7000, y: 0, z: 0 } }, obsGd, -1.8, solar), null);

  // Verify tier thresholds
  assert.equal(classifyViewingQuality(-2.5, -18).tier, 'bright');
  assert.equal(classifyViewingQuality(2.5, -18).tier, 'naked-eye');
  assert.equal(classifyViewingQuality(5.5, -18).tier, 'binoculars');
  const tele = classifyViewingQuality(12.4, -18);
  assert.equal(tele.tier, 'telescope');
  assert.equal(tele.label, 'Telescope Only');
  assert.equal(tele.nakedEye, false);
  assert.equal(classifyViewingQuality(null), null);
  assert.equal(formatMagnitude(-2.84, false), '-2.8');
  assert.equal(formatMagnitude(4.52, true), '~+4.5');

  // Verify GEO target GOES-18 predicts Telescope Only magnitude (~+12 range)
  const goesPasses = predictPasses(goes18, SF_OBS, { startDate: EPOCH_DATE });
  assert.equal(goesPasses.status, 'geostationary');
  assert.ok(goesPasses.fixedLook && goesPasses.fixedLook.elevationDeg > 0);
  assert.ok(Number.isFinite(goesPasses.fixedMag) && goesPasses.fixedMag > 9, `Expected faint GEO mag, got ${goesPasses.fixedMag}`);
  assert.equal(goesPasses.fixedViewing?.tier, 'telescope');
  assert.equal(goesPasses.fixedViewing?.label, 'Telescope Only');
});

test('LEO pass predictor populates per-arc magnitudes, viewing quality, and nakedEyeOnly filter', () => {
  const iss = parseOmmRecord(fallbackJson.groups.stations.find((r) => r.NORAD_CAT_ID === 25544), 'stations');
  const pred = predictPasses(iss, SF_OBS, { startDate: EPOCH_DATE, hours: 72, minElevationDeg: 10 });
  assert.equal(pred.status, 'ok');
  assert.ok(pred.passes.length > 0);

  for (const pass of pred.passes) {
    const sunlitPts = pass.arc.filter((p) => p.sunlit && p.elDeg > 0);
    for (const pt of sunlitPts) {
      assert.ok(Number.isFinite(pt.apparentMag), 'Expected finite apparentMag on sunlit point');
      assert.ok(pt.viewing && typeof pt.viewing.tier === 'string');
    }
    if (pass.visibility === 'visible') {
      assert.ok(Number.isFinite(pass.bestMag));
      assert.ok(pass.viewing);
      assert.equal(pass.nakedEyeVisible, pass.viewing.nakedEye);
    } else if (pass.visibility === 'eclipsed') {
      assert.equal(pass.viewing, null);
      assert.equal(pass.nakedEyeVisible, false);
    }
  }

  const satPool = [
    iss,
    parseOmmRecord(fallbackJson.groups.visual.find((r) => r.NORAD_CAT_ID === 20580), 'visual'),
    parseOmmRecord(fallbackJson.groups.weather.find((r) => r.NORAD_CAT_ID === 43013), 'weather'),
  ];
  const nakedScan = scanVisibleTonight(satPool, SF_OBS, {
    startDate: EPOCH_DATE,
    hours: 48,
    minElevationDeg: 10,
    nakedEyeOnly: true,
  });
  for (const p of nakedScan.sightings) {
    assert.equal(p.visibility, 'visible');
    assert.equal(p.nakedEyeVisible, true);
  }
});

test('searchPlaces supports offline gazetteer fallback for global cities and prefs load cleanly', async () => {
  const failFetch = async () => {
    throw new Error('Network disabled');
  };

  const emptyRes = await searchPlaces('a', { fetchImpl: failFetch });
  assert.equal(emptyRes.source, 'empty');
  assert.deepEqual(emptyRes.results, []);

  const austin = await searchPlaces('Austin', { fetchImpl: failFetch });
  assert.equal(austin.source, 'offline');
  assert.ok(austin.results.length >= 1);
  assert.equal(austin.results[0].name, 'Austin');
  assert.equal(austin.results[0].displayName, 'Austin, US');
  assert.ok(Math.abs(austin.results[0].lat - 30.2672) < 0.05);
  assert.ok(Math.abs(austin.results[0].lon - -97.7431) < 0.05);

  const tokyo = await searchPlaces('Tokyo', { fetchImpl: failFetch });
  assert.equal(tokyo.source, 'offline');
  assert.ok(tokyo.results.length >= 1);
  assert.equal(tokyo.results[0].name, 'Tokyo');
  assert.equal(tokyo.results[0].displayName, 'Tokyo, JP');

  const onlineMock = await searchPlaces('Reykjavik', {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        results: [
          {
            name: 'Reykjavik',
            admin1: 'Capital Region',
            country: 'Iceland',
            country_code: 'IS',
            latitude: 64.1355,
            longitude: -21.8954,
            elevation: 15,
          },
        ],
      }),
    }),
  });
  assert.equal(onlineMock.source, 'online');
  assert.equal(onlineMock.results[0].displayName, 'Reykjavik, IS');

  // Migrates legacy localStorage visibleOnly flag if present in mocked storage
  globalThis.localStorage = {
    getItem: () => JSON.stringify({ projection: 'globe', visibleOnly: true, minElevationDeg: 20 }),
    setItem: () => {},
  };
  const migrated = loadPrefs();
  assert.equal(migrated.visibilityFilter, 'visible');
  assert.equal(migrated.tonightNakedEyeOnly, true);
  delete globalThis.localStorage;
});

test('validates preset/offline city timezones, longitude estimation, h23 formatting, and preference migration', async () => {
  for (const city of PRESET_CITIES) {
    assert.ok(isValidTimeZone(city.timezone), `Invalid timezone on preset ${city.name}: ${city.timezone}`);
  }
  for (const city of OFFLINE_CITIES) {
    assert.ok(isValidTimeZone(city.timezone), `Invalid timezone on offline city ${city.name}: ${city.timezone}`);
  }

  assert.equal(estimateTimeZoneFromLon(0), 'UTC');
  assert.equal(estimateTimeZoneFromLon(-58.4), 'Etc/GMT+4');
  assert.equal(estimateTimeZoneFromLon(139.65), 'Etc/GMT-9');

  // Midnight test: must render 00:05:30, never 24:05:30
  const midnightUtcMs = Date.parse('2026-12-06T00:05:30Z');
  assert.equal(
    formatTimeInZone(midnightUtcMs, 'UTC', { withDate: true, withSeconds: true, withTz: true }),
    'Dec 6, 00:05:30 UTC'
  );
  assert.equal(
    formatTimeInZone(midnightUtcMs, 'America/Argentina/Cordoba', { withDate: true, withTz: true }),
    'Dec 5, 21:05 GMT-3'
  );
  assert.equal(
    formatTimeInZone(midnightUtcMs, 'America/New_York', { withDate: true, withTz: true }),
    'Dec 5, 19:05 EST'
  );
  assert.equal(
    formatTimeInZone(midnightUtcMs, 'America/New_York', { withDate: true, withSeconds: true, withTz: false }),
    'Dec 5, 19:05:30'
  );
  assert.equal(getTimeZoneAbbr('America/Argentina/Cordoba', midnightUtcMs), 'GMT-3');

  // resolveTimeZoneForCoords online mock + offline fallback
  const onlineTz = await resolveTimeZoneForCoords(-32.1632, -58.4008, {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ timezone: 'America/Argentina/Cordoba' }),
    }),
  });
  assert.deepEqual(onlineTz, { timezone: 'America/Argentina/Cordoba', source: 'online' });

  const offlineTz = await resolveTimeZoneForCoords(-32.1632, -58.4008, {
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.deepEqual(offlineTz, { timezone: null, source: 'fallback' });

  // searchPlaces preserves IANA timezone from Open-Meteo geocoding results
  const villaSearch = await searchPlaces('Villa Elisa', {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        results: [
          {
            name: 'Villa Elisa',
            admin1: 'Entre Rios',
            country: 'Argentina',
            country_code: 'AR',
            latitude: -32.1632,
            longitude: -58.40082,
            elevation: 28,
            timezone: 'America/Argentina/Cordoba',
          },
        ],
      }),
    }),
  });
  assert.equal(villaSearch.results[0].timezone, 'America/Argentina/Cordoba');

  // saveObserverLocation / loadObserverLocation preserve timezone & loadPrefs migrates useUtc
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
  };

  assert.equal(loadPrefs().timeZoneMode, 'site');
  store.set('orbita_prefs_v1', JSON.stringify({ useUtc: true }));
  assert.equal(loadPrefs().timeZoneMode, 'utc');
  store.set('orbita_prefs_v1', JSON.stringify({ timeZoneMode: 'device', useUtc: true }));
  assert.equal(loadPrefs().timeZoneMode, 'device');

  const saved = saveObserverLocation({
    name: 'Villa Elisa, AR',
    lat: -32.1632,
    lon: -58.4008,
    alt: 28,
    timezone: 'America/Argentina/Cordoba',
    source: 'manual',
    isDefault: false,
  });
  assert.equal(saved.timezone, 'America/Argentina/Cordoba');
  assert.equal(loadObserverLocation().timezone, 'America/Argentina/Cordoba');
  delete globalThis.localStorage;
});



