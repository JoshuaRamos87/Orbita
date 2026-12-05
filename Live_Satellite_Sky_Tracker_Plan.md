# Live Satellite & ISS Sky Tracker — Project Plan

## 1. Project Overview

**Working Title:** ORBITA (Live Satellite & ISS Sky Tracker)  
**Format:** Zero-build, static ES-module web app for GitHub Pages (PWA-enabled)  
**Core Premise:** A fast, dark-mode mission-control web app that fetches live orbital elements, runs pure-JavaScript SGP4/SDP4 orbital propagation entirely in the browser, plots real-time satellite positions and ground tracks on a vector world map, and renders an interactive polar sky chart predicting upcoming visible overhead passes for the user's location—with zero backend infrastructure.

### Design Goals
- **100% Client-Side & Zero-Build (Modular ES Modules):** Ships as plain static files (`index.html`, `styles.css`, `js/orbit.js`, `js/passes.js`, `js/map.js`, `js/sky.js`, `js/storage.js`, `manifest.json`, `sw.js`) served directly on GitHub Pages or via any local static server—no bundler, Node runtime, or paid APIs required. *(Note: Service Workers and `manifest.json` require HTTPS or `localhost` and do not register over `file://`.)*
- **OMM-First Orbital Data:** Consumes modern OMM JSON orbital element sets from [CelesTrak GP Data](https://celestrak.org/NORAD/documentation/gp-data-formats.php). Following CelesTrak's July 11, 2026 rollover to 6-digit NORAD catalog numbers (`100000+`), newly cataloged objects no longer fit legacy 5-digit TLE lines—making OMM JSON a hard requirement today alongside manual TLE paste for legacy objects.
- **Respectful Caching & Offline Resilience:** Caches orbital elements per group in `localStorage` for 3 hours (minimum 2-hour floor) with failure cooldowns to respect CelesTrak's update cadence and rate limits, backed by an embedded fallback snapshot and offline-first vector map data so the app renders immediately even without network access.
- **Tactile Mission-Control UI:** Crisp dark palette, smooth 60 fps canvas rendering with battery-friendly propagation cadences, live telemetry readouts, and an accurate sky-oriented polar radar for stepping outside and spotting passes.

---

## 2. Core Features

### A. Real-Time Dark-Mode Vector World Map
- **Live Sub-Satellite Markers:** Plots active positions for curated targets (ISS, Tiangong, [Hubble Space Telescope (NORAD 20580)](https://keeptrack.space/satellite/20580), NOAA/GOES weather satellites, and bright visual satellites).
- **Period-Scaled Ground Track Prediction:** Draws a period-scaled orbital arc (`-0.5T` to `+1.0T`, where `T = 1440 / MEAN_MOTION` minutes, capped for MEO/HEO/GEO) sampled every 15–30 seconds as a sleek dashed/solid path, properly split across the `±180°` antimeridian with interpolated edge crossings so lines never streak across the map.
- **Geodesic Visibility Footprint Circle:** Displays the true spherical horizon circle (`angularRadius = acos(R_e / (R_e + alt))`) on Earth from which the selected satellite is currently above `0°` elevation, split at `±180°` and handling polar-cap wraps cleanly.
- **Day/Night Solar Terminator:** Renders the live sunlight/nighttime shadow boundary across the globe with antimeridian and polar-cap wrap handling so users can see at a glance when a satellite crosses into dusk or dawn.

### B. Interactive Polar Sky Chart (Azimuth / Elevation Radar)
- **Sky-View Zenith Radar:** Concentric rings at `0°` (horizon), `30°`, `60°`, and `90°` (zenith) oriented for **looking up at the sky**: **North at top, East on the LEFT, West on the RIGHT**, South at bottom.
- **Sunlit vs. Eclipsed Pass Arc Visualization:** Selecting any predicted pass draws its full sky trajectory from AOS (Acquisition of Signal) through TCA (Time of Closest Approach / Max Elevation) to LOS (Loss of Signal) with timestamp ticks, visually distinguishing sunlit vs. eclipsed arc segments and marking Earth-shadow entry/exit points.
- **Live Tracking Dot:** When a satellite is currently above the observer's horizon, animates its real-time azimuth/elevation position on the radar alongside slant range (`km`) and **Range Rate** (`km/s`, approaching vs. receding).

### C. Overhead Pass Predictor & "Visible Tonight" Summary
- **48–72 Hour Pass Table:** Anchored to real time (`Date.now()`), lists upcoming overhead passes for the selected satellite at the observer's coordinates, showing local start time (AOS), peak time & max elevation (TCA), end time (LOS), duration, and compass directions (e.g., `NW → SE`). Clicking any pass jumps `simDate` to that pass's AOS or TCA to preview it on the map and sky radar without losing the pass table.
- **Visible Tonight Summary:** Quickly scans curated bright targets (ISS, Tiangong, Hubble, and top `visual` objects) for upcoming visible twilight/night passes so users can see tonight's best naked-eye sightings without clicking through satellites one by one.
- **Arc-Sampled Optical Visibility Tagging:** Samples satellite illumination and observer solar elevation along the entire pass arc (every 5–10 seconds) rather than only at TCA:
  - **Visible:** At least one segment above minimum elevation is sunlit (`shadowFraction < 1`) while the observer is in civil twilight or darker (solar elevation `< -6°`).
  - **Daylight:** Satellite is sunlit while the observer is in daylight (`solarElevation >= -6°`, trackable by radio/radar, not naked eye).
  - **Eclipsed:** Satellite remains inside Earth's shadow umbra throughout the pass above minimum elevation.
- **Quick Filters:** Toggle "Visible passes only" and adjust minimum peak elevation (default `≥ 10°`).

### D. Catalog, Custom Targets & Time Controls
- **Curated Presets:** One-click groups for Space Stations (`stations`), Brightest Visual (`visual`), and Weather (`weather`), plus quick-pin shortcuts for ISS (`25544`) and Hubble (`20580`), deduplicated by `NORAD_CAT_ID`.
- **Custom Import:** Paste a raw 2-line/3-line TLE or OMM JSON object, or search by satellite name/NORAD ID within loaded groups (rendering all user/feed strings safely via `textContent`).
- **Time Scrubber & Warp:** Play/pause live time, scrub forward/backward `±24` hours, jump to selected pass AOS/TCA, or run at `10×` / `60×` / `300×` speed to watch ground tracks and passes unfold.

---

## 3. Recommended Tech Stack & Data Sources

| Component | Recommended Choice | Why / Implementation Notes |
| :--- | :--- | :--- |
| **Orbital Math** | [`satellite.js`](https://github.com/shashwatak/satellite-js) **v7 (ESM CDN)** | Pinned via `<script type="module">` (e.g., `jsdelivr` `+esm` or `esm.sh`); note v7 is **ESM-only** (no UMD global). Provides `json2satrec(omm)`, `twoline2satrec(l1, l2)`, `propagate()`, `gstime()`, `eciToGeodetic()`, `eciToEcf()`, `ecfToLookAngles()`, `dopplerFactor()`, `sunPos(jday)` (returns `rsun` as `{ x, y, z }` in AU), and `shadowFraction()`. |
| **Orbital Data Feed** | [CelesTrak GP API](https://celestrak.org/NORAD/documentation/gp-data-formats.php) (`gp.php?GROUP=...&FORMAT=json`) | Free, CORS-friendly, no auth required. Supports `GROUP=stations`, `GROUP=visual`, `GROUP=weather`, and `CATNR=...`. Using `FORMAT=json` (OMM) is essential after CelesTrak's July 11, 2026 rollover to 6-digit NORAD catalog numbers (`100000+`), which legacy TLEs cannot represent. |
| **World Map Layer** | **Primary:** Native HTML5 `<canvas>` + embedded Natural Earth `110m`/`50m` GeoJSON/TopoJSON<br>**Optional Upgrade:** **MapLibre GL JS + [OpenFreeMap Dark](https://tiles.openfreemap.org/styles/dark)** | Primary choice is ~40–60 KB bundled, 100% offline, zero API keys, zero tile-server policy conflicts, crisp vector mission-control styling, and supports both Equirectangular and optional Orthographic 3D globe projections. MapLibre + OpenFreeMap Dark (`https://tiles.openfreemap.org/styles/dark`) is a zero-key fallback if street/city zoom detail is added later. *(Dropped: CSS-inverted OSM raster tiles conflict with OSM's Tile Usage Policy for offline caching/`Referer` over `file://`; CARTO Dark Matter now enforces API keys.)* |
| **Polar Sky Chart** | Native HTML5 `<canvas>` (or `<svg>`) | Zero dependencies, crisp DPR-scaled retina rendering, sky-view orientation (East left / West right), easy click/hover hit-testing on sunlit/eclipsed pass arcs. |
| **Observer Location** | Browser Geolocation API + manual lat/lon input + preset cities | Gracefully falls back to a default coordinate or manual entry if location permission is denied; saved in `localStorage`. |
| **Persistence & PWA** | `localStorage` + `manifest.json` + `sw.js` | Per-group GP JSON cache (`≥ 2`-hour floor, `3`-hour default TTL) plus Service Worker asset caching on GitHub Pages (`https://`). |

---

## 4. Data Pipeline, Core Math & Update Cadences

### 1. Caching, Lazy Fetching & Fallback Strategy
CelesTrak refreshes GP data roughly every 2 hours and enforces rate limits (returning HTTP 403 / temporary blocks on excessive polling).
1. **Lazy Per-Group Fetch:** On startup, load only the active preset group (e.g., `stations`), fetching `visual` or `weather` only when selected (or queued intentionally for the "Visible Tonight" scan). Deduplicate satellites across loaded groups by `NORAD_CAT_ID`.
2. **Cache Check:** Check `localStorage` for `orbita_gp_<group>` and its `fetchedAt` timestamp. If `< 3 hours` old (minimum enforceable floor: `2 hours`), parse directly from cache with zero network calls.
3. **Network Fetch & Failure Cooldown:** If stale or missing, fetch `https://celestrak.org/NORAD/elements/gp.php?GROUP=<group>&FORMAT=json` with an 8-second `AbortController` timeout. On error or HTTP 403/429, record `lastFailedAt` in `localStorage` and apply a cooldown backoff (e.g., 15–30 minutes) so page refreshes don't hammer CelesTrak.
4. **Offline & Stale-Epoch Fallback:** Fall back to stale `localStorage` cache if present, or to a lightweight bundled fallback OMM JSON snapshot (ISS, Tiangong, Hubble, NOAA-20). Always display an epoch freshness badge, and show a **prominent stale-epoch warning** whenever the loaded element epoch is older than ~7 days (since LEO drag and reboosts make predictions illustrative only).
5. **Optional Zero-Backend Static Mirror:** Because the app hosts on GitHub Pages, an optional GitHub Actions cron (every 3–6 hours) can pull the 3 CelesTrak groups into static `data/*.json` files in the repo—eliminating per-visitor CelesTrak rate-limit and outage risk while staying 100% static.
6. **XSS Hygiene:** Sanitize all rendered external strings (`OBJECT_NAME`, custom TLE/OMM names, error messages) by assigning via `textContent` only—never `innerHTML`.

### 2. Coordinate Frames, Units & Telemetry Loop
Explicit unit conventions (matching `satellite.js` v7):
- **`observerGd`:** `{ longitude: lonDeg * DEG2RAD, latitude: latDeg * DEG2RAD, height: altMeters / 1000 }` (radians and **kilometers**).
- **Propagated State:** For each active `SatRec` at `simDate`:
  1. `posVel = satellite.propagate(satrec, simDate)` → guard against `null`, `satrec.error !== 0`, or `NaN` components.
  2. `gmst = satellite.gstime(simDate)`.
  3. **Geodetic Map Position:** `geodetic = satellite.eciToGeodetic(posVel.position, gmst)` → convert `latitude`/`longitude` from radians to degrees; `height` is altitude in `km`.
  4. **Inertial Orbital Speed:** Compute scalar speed from ECI velocity vector: `orbitalSpeedKmS = Math.hypot(vx, vy, vz)` (explicitly labeled **Orbital Speed**, distinct from ground-track speed).
  5. **Observer Look Angles & Range Rate:** Convert ECI → ECF (`positionEcf = satellite.eciToEcf(posVel.position, gmst)`) and call `lookAngles = satellite.ecfToLookAngles(observerGd, positionEcf)` → `azimuth` (rad), `elevation` (rad), `rangeSat` (`km`). Compute **Range Rate** (`km/s`) via centered finite difference `(range(t + 0.5s) - range(t - 0.5s))` (or `dopplerFactor`, noting v7 `dopplerFactor` expects `eciToEcf(posVel.velocity, gmst)`, not `eciToEcfVelocity`), displaying negative values as approaching and positive as receding without assuming a fixed radio frequency.

### 3. Update Cadences (Performance & Battery Budget)
Keep rendering at 60 fps during interactions while avoiding unnecessary heavy math:
- **Markers, Sky Dot & HUD Telemetry:** `1–2 Hz` when running at `1×` real time; `requestAnimationFrame` when scrubbing or running in time-warp (`10×`/`60×`/`300×`).
- **Ground Track & Geodesic Footprint:** Recompute on satellite selection, throttled during time-scrubbing, or every `30–60 s` in real time.
- **Solar Terminator Polygon:** Recompute every `60 s` of simulated time (or on scrub).
- **72-Hour Pass Prediction Table:** Recompute only when the selected satellite or observer location changes (debounced ~300 ms on manual coordinate edits), always anchored to real time `Date.now()` so clicking a pass to scrub doesn't wipe out the table.

### 4. Ground Tracks, Footprint & Terminator Geometry
- **Period-Scaled Antimeridian-Safe Ground Tracks:** Sample from `simDate - 0.5 * T` to `simDate + 1.0 * T` (where `T = 1440 / MEAN_MOTION` minutes, capped to e.g. `±12 h` for MEO/HEO/GEO) at `15–30 s` intervals. Whenever `Math.abs(lon[i] - lon[i - 1]) > 180`, linearly interpolate the crossing latitude at `±180°` and split into a new polyline segment so tracks meet map edges cleanly.
- **Spherical Horizon Footprint:** Compute angular radius `psi = Math.acos(R_e / (R_e + altitudeKm))` around the sub-satellite point using spherical trigonometry (with `N = 90–120` perimeter points). Handle `±180°` antimeridian splits and **polar-cap wrap polygons** (when `|lat| + psi > 90°`, route the polygon perimeter across the enclosed pole at `±90°` rather than closing across the map).
- **Solar Terminator Polygon:** Derive sub-solar latitude/longitude from `satellite.sunPos(jday)` (`rsun` `{ x, y, z }` scaled from AU to km and passed to `eciToGeodetic`, or directly via `decl` and `rtasc - gmst`), compute the `90°` terminator great circle, and apply the same antimeridian split and winter/summer pole closure logic.

### 5. Overhead Pass Prediction Algorithm
For the selected satellite over the next 72 hours (starting from `t0 = Date.now()`):
1. **Orbit Screening:**
   - **Geostationary Check:** Flag true GEO objects using `Math.abs(MEAN_MOTION - 1.0027) < 0.05 && ECCENTRICITY < 0.05 && INCLINATION < 5` (avoiding false positives on IGSO, Molniya, or GTO orbits) and display fixed azimuth/elevation instead of scanning 72 hours.
   - **Never-Visible Inclination Check:** If a near-circular LEO satellite's inclination and altitude mean its maximum possible elevation never clears `0°` at the observer's latitude, display a clear "Orbit never rises above horizon at this latitude" message rather than an empty table.
2. **Coarse Scan & In-Progress Handling:**
   - Check `elevation(t0)` first: if `>= 0°`, the satellite is **already overhead**—back-scan in 30-second steps to find its recent **AOS** before scanning forward for **LOS**.
   - Step forward every `30 s` for 72 hours (`8,640` steps), detecting horizon crossings (`< 0° → >= 0°` for AOS, `>= 0° → < 0°` for LOS).
3. **Root & Peak Refinement (to `~1 s` precision):**
   - Refine **AOS** and **LOS** roots (`elevation === 0°`) using **binary search** (`5–6` iterations on the 30-second bracket).
   - Refine **TCA** (maximum elevation) using **golden-section / ternary search** (NOT binary search) across `[AOS, LOS]` or the coarse peak's `[t_peak - 30s, t_peak + 30s]` bracket.
4. **Full-Arc Illumination & Visibility Classification:**
   - Compute Sun ECI vector via `satellite.sunPos(jday)` (`rsun` as `{ x, y, z }` in AU) and observer solar elevation at timestamps along the pass (every `5–10 s` from AOS to LOS).
   - Check `satellite.shadowFraction(rsun, posVel.position)` (`sunEciAU`, `satelliteEciKm`) across segments above the minimum elevation threshold (`shadowFraction < 1` indicates sunlit/penumbra; `=== 1` indicates umbra).
   - Record shadow entry/exit timestamps along the pass arc and classify the pass as **Visible** if any segment above min elevation is sunlit while the observer has solar elevation `< -6°`.

---

## 5. UI Layout & Visual Design

### Visual Direction
- **Palette:** Deep space obsidian (`#070B14`), slate surface panels (`#0F172A`), crisp cyan orbital tracks (`#38BDF8`), amber/gold sunlit visible-pass highlights (`#F59E0B`), muted slate dashed eclipsed-pass arcs (`#64748B`), emerald live-horizon indicator (`#10B981`), and muted steel gridlines (`#1E293B`).
- **Typography:** Clean geometric sans-serif (`Inter` / system sans) for labels paired with tabular monospace (`JetBrains Mono` / `ui-monospace`) for coordinates, countdowns, range rate, and telemetry so numbers never jitter as they tick.

### Responsive Layout
- **Desktop (Split Mission-Control View):**
  - **Top Bar:** App title, satellite group pills (`Stations`, `Visual`, `Weather`, `Custom`), search box, observer location badge, **Visible Tonight** trigger, and epoch freshness indicator.
  - **Left (~65% width):** Full-height dark-mode vector world map (`<canvas>` + Natural Earth) with projection toggle (`2D Equirectangular` / optional `3D Globe`), floating telemetry pill (Lat, Lon, Alt, Orbital Speed, Range Rate, Sunlit/Eclipsed), and bottom time-scrubber bar.
  - **Right (~35% width):** Stacked panel with the sky-oriented **Polar Sky Chart** (North top, East left, West right) on top and the scrollable **Upcoming Passes** list (with click-to-preview) below.
- **Mobile (Stacked Tabs):**
  - Compact telemetry strip at top, followed by tab switcher (`Map` / `Sky Radar` / `Passes`) so every view stays uncluttered on small screens.

---

## 6. Phased Build Roadmap

| Phase | Milestone | Key Deliverables |
| :--- | :--- | :--- |
| **Phase 1** | **Core Engine & Vector Map MVP** | Modular zero-build static scaffold (`index.html`, `styles.css`, `js/` ES modules), `satellite.js` v7 ESM integration, lazy per-group CelesTrak OMM JSON fetch + `localStorage` TTL/cooldown cache, Natural Earth `<canvas>` dark-mode map, live ISS/Hubble/weather markers, period-scaled antimeridian-safe ground tracks, and basic telemetry HUD (Orbital Speed, Range Rate, XSS-safe rendering). |
| **Phase 2** | **Observer, Polar Sky Chart & Math Tests** | Geolocation + preset city / manual coordinate picker (rad/km unit conversion), real-time azimuth/elevation/range/range-rate math, `<canvas>` sky-view polar radar (East left / West right), 72-hour pass predictor (in-progress passes, binary-search AOS/LOS, golden-section TCA, tight GEO + never-visible detection), and a lightweight `node --test` orbital math verification suite. |
| **Phase 3** | **Full-Arc Visibility, Overlays & Time Warp** | `satellite.js` v7 `sunPos` + `shadowFraction` along full pass arcs, sunlit/eclipsed pass arc rendering + shadow entry/exit ticks, geodesic horizon footprint + solar terminator with polar-cap wrap handling, **Visible Tonight** multi-target summary, click-pass-to-preview, and time-scrubber / playback speed controls. |
| **Phase 4** | **Polish, Offline & GitHub Pages PWA** | Custom TLE/OMM paste modal, bundled fallback elements with >7-day stale-epoch warning, next-visible-pass countdown banner, responsive mobile tabs, optional GitHub Actions data snapshot workflow, and GitHub Pages `manifest.json` + `sw.js` PWA support. |

---

## 7. Key Edge Cases & Verification Checklist

- **6-Digit NORAD IDs (`100000+`):** Confirm `json2satrec` parses modern CelesTrak OMM objects with `NORAD_CAT_ID >= 100000` cleanly without touching TLE text parsers.
- **Geostationary & Never-Visible Orbits:** Verify true GEO check (`Math.abs(MEAN_MOTION - 1.0027) < 0.05 && ECCENTRICITY < 0.05 && INCLINATION < 5`) flags GOES without misclassifying IGSO/Molniya/GTO orbits, and verify low-inclination orbits at high-latitude observers report "never rises" clearly.
- **In-Progress Passes & Partial Eclipses:** Verify a satellite already above `0°` at `t0` detects its past AOS, TCA uses golden-section/ternary search (never binary search), and passes that enter/exit Earth's shadow mid-arc are tagged **Visible** when any segment above min elevation is sunlit under twilight/night skies.
- **Sky-View Orientation:** Confirm the Polar Sky Chart places North at `0°` top, **East at `90°` on the left**, South at `180°` bottom, and **West at `270°` on the right**, matching an observer looking upward.
- **Antimeridian & Polar-Cap Wrapping:** Verify polar-orbiting weather satellites (e.g., NOAA-20) split ground tracks cleanly with interpolated `±180°` crossings, and verify geodesic horizon footprints and the solar terminator wrap across the North/South Poles without polygon inversions.
- **Decayed / Bad Propagation:** Guard against `satellite.propagate()` returning `null`, `satrec.error !== 0`, or `NaN`, skipping cleanly with a status note.
- **Location Permission Denied:** Ensure the app loads immediately with a clear "Set Location" prompt and preset city picker so pass prediction still works without browser GPS permission.
- **Rate-Limit Safety & Stale Fallback:** Verify repeated reloads trigger zero redundant CelesTrak calls inside the TTL or failure-cooldown window, and confirm >7-day-old fallback elements show a visible stale-epoch notice.
- **Automated Math Verification (`node --test`):** Validate look angles (`azimuth`, `elevation`, `rangeSat`), `shadowFraction`, GEO detection, and 72-hour pass AOS/TCA/LOS times against saved OMM JSON fixtures and an independent reference (e.g., Heavens-Above / CelesTrak).
