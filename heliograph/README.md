# Heliograph · 3D Sun, Shadow & Weather Explorer

A mobile-first web app (installable PWA) for exploring any place on Earth in 3D and simulating **where the sunlight falls**: the Sun's real position, terrain and building shadows, and hour-by-hour weather, for any date and time.

There's no build step. It's plain HTML, CSS and JavaScript modules, so GitHub Pages can host it as-is.

---

## 1. Put it on GitHub and open it on your phone

1. Create a GitHub account if you don't have one, then make a **new public repository** (for example `heliograph`).
2. On the repository page, click **Add file → Upload files**. Drag in **everything inside this folder** (`index.html`, `css/`, `js/`, `icons/`, `sw.js`, `manifest.webmanifest`, `config.js`, `.nojekyll`, `README.md`, `tests/`). Click **Commit changes**.
   *Uploading folders from a desktop browser is easiest. Phone browsers usually can't upload folders.*
3. Go to **Settings → Pages**. Under *Build and deployment*, set **Source: Deploy from a branch**, **Branch: `main`**, folder **`/ (root)`**, then click **Save**.
4. Wait about 1 minute. Your app is live at
   `https://<your-username>.github.io/<repository-name>/`

### Install it on your phone as an app (PWA)

- **iPhone / iPad (Safari):** open the URL → **Share** button → **Add to Home Screen** → **Add**.
- **Android (Chrome):** open the URL → **⋮ menu** → **Install app** (or *Add to Home screen*).

It then opens full-screen, without browser bars, and keeps your saved locations. The app shell, the 3D engine and recently viewed map and terrain tiles are cached for faster starts and limited offline use. Weather, search and building data need a connection.

> Allow **Location** when the app asks, to use the GPS button. GitHub Pages serves over HTTPS, which browsers require for geolocation.

---

## 2. Optional: better 3D data (free keys)

The app works **without any keys** using open data. Two optional upgrades go in **Settings** (stored only on that device) or in `config.js` (applies to every device):

| Key | What it adds | Where to get it |
|---|---|---|
| **Cesium ion token** (free) | *Cesium World Terrain* (high-resolution, with proper slope shading) and *Cesium OSM Buildings*, a global 3D-tile layer of all OpenStreetMap buildings | [ion.cesium.com](https://ion.cesium.com/signup) → Access Tokens. Restrict it to your Pages URL in the ion dashboard. |
| **Google Map Tiles API key** | *Photorealistic 3D Tiles*: measured meshes of real buildings, trees and terrain. These give the most realistic shadows in cities. | Google Cloud Console → enable **Map Tiles API** → create an API key, restricted to your site |

The Photorealistic tiles can also come through your Cesium ion account, without a Google key.

---

## 3. What it does

- **3D map:** satellite, dark, light and OSM base maps; 3D terrain; 3D buildings; rotate, tilt and zoom; a top-down toggle and a reset-north compass.
- **Location tools:** GPS location, tap anywhere to select, and up to **8 analysis points** at once (📍+ button). Shows coordinates (decimal and DMS), ground elevation and time zone.
- **Search:** cities, addresses, peaks, landmarks and points of interest (Photon type-ahead and OSM Nominatim on Enter). You can also paste coordinates (`46.02, 7.75`, `45°58'35"N 7°39'31"E`) or a Google Maps URL.
- **Sun:** altitude, azimuth, shadow direction and length ratio. Sunrise, solar noon and sunset; golden hour and blue hour; civil, nautical and astronomical twilight; equation of time and declination. Handles polar day and polar night.
- **Shadows:**
  - *3D view:* real GPU shadow mapping on terrain and buildings, lit from the computed Sun direction.
  - *Point analysis:* an exact line-of-sight test toward the Sun against a 360° terrain horizon (to 30–60 km, with Earth curvature) and OSM building volumes. It tells you **if and why** a point is shaded (which ridge, which building, how far away). It also gives a day timeline of direct-sun windows and the total hours of direct sun.
- **Sun dial (on the map):** the day's sun path on a compass that turns with the map. Drag the sun around it to move through the day.
- **Sun view (👁 button):** stand at the point at eye height and look toward the Sun, to see what blocks it. Tap again to return.
- **Horizon chart:** a polar sky diagram with the terrain skyline, building skyline, the day's sun path and hour marks.
- **Date & time:** any date from 1600 to 2400, to the minute. Presets for solstices and equinoxes (computed exactly). Time zone is detected from the location and handles daylight saving time.
- **Timeline:** a 24-hour slider with coloured bands for night, twilight, blue hour, golden hour and day. It also shows the direct-sun strip for the selected point and the hourly cloud cover. Controls: play/pause, speeds 1× to 60× (simulated minutes per second), ±1 hour, and jumps to sunrise, golden hour, noon and sunset.
- **Weather (Open-Meteo):** cloud cover (total, low, mid and high), sky condition, rain probability, rain amount and intensity, temperature, wind, gusts, visibility, humidity and direct irradiance. It's synced to the timeline. Clouds appear in 3D, and rain, snow and fog as overlays. Clouds soften the lighting and shadows. If the Sun is geometrically up but clouds probably block it, the app says so.
- **Saved locations:** names, notes, collections (folders), search, edit and delete, and JSON export/import for backup. They're stored on the device (IndexedDB).
- **Share links:** the URL encodes the point, date and time.

---

## 4. Accuracy and honesty

Results are labelled **Calculated** (astronomy), **Simulated** (geometry-based shadows) and **Model** (weather).

| Part | Method | Accuracy / limits |
|---|---|---|
| Sun position | Meeus *Astronomical Algorithms* (ch. 22, 25), apparent sidereal time, NREL SPA topocentric parallax and refraction (refraction uses the forecast pressure and temperature when available) | Within 0.006° of the NREL SPA reference case. Cross-checked live against Cesium's own ephemeris (Sun tab). |
| Time | Browser IANA time-zone database. The zone for each location comes from Open-Meteo's lookup. | DST and historical offset changes are handled. Offline, it falls back to the device's time zone and says so. |
| Elevation decoding | Elevation tiles are decoded straight from the PNG bytes, without a canvas | Exact on every browser. Safari/iOS, Brave and Firefox add anti-fingerprinting noise to canvas pixel reads, which would otherwise create ±256 m terrain spikes. |
| Terrain horizon | AWS Terrain Tiles (SRTM / USGS NED / EU-DEM blend) sampled every 1° of azimuth, 40 m to 30 km (adjustable to 60 km), with Earth curvature and refraction (k = 0.13) | About 10–30 m resolution. Cliffs smaller than that, trees and forest are not in this DEM. |
| Buildings | OpenStreetMap footprints and heights (`height`, `building:levels`, `min_height`, `building:part`) via Overpass, with exact 3D ray casting | Only as complete as OSM. Buildings with no height data get an estimate, which is flagged and tinted blue-grey. Roof shapes, trees and balconies are not modelled. |
| 3D shadows | Cesium shadow map driven by the computed, refracted Sun vector | Visual only: resolution depends on the quality setting and camera distance. Use the point analysis for exact answers. |
| Weather | Open-Meteo forecast (about 16 days ahead, plus the last ~3 months of analysis) and ERA5 reanalysis (1940 to ~5 days ago) | Model data on a 1–25 km grid, not station observations. **Outside these ranges the app shows "No weather data" and invents nothing.** Clouds in 3D are illustrative: the amount and height of each layer come from the model, but the positions of individual clouds don't. |

---

## 5. Package it as a native app (optional)

The PWA is the recommended path. For an App Store or Play Store build:

**Easiest:** go to [pwabuilder.com](https://www.pwabuilder.com) and enter your GitHub Pages URL. It generates an Android package (TWA, ready for Play Store) and an iOS Xcode project that wraps your site.

**With Capacitor (bundles the files inside the app):**
```bash
npm init -y
npm i @capacitor/core @capacitor/cli @capacitor/android @capacitor/ios
mkdir www && cp -r index.html config.js manifest.webmanifest sw.js css js icons www/
npx cap init Heliograph com.yourname.heliograph --web-dir www
npx cap add android && npx cap add ios
npx cap sync
npx cap open android   # build in Android Studio
npx cap open ios       # build in Xcode (macOS)
```
For a native build, add location permission strings: `NSLocationWhenInUseUsageDescription` in `ios/App/App/Info.plist`, and `ACCESS_FINE_LOCATION` in the Android manifest.

---

## 6. Run locally / develop

```bash
python3 -m http.server 8000      # then open http://localhost:8000
node tests/run.mjs               # 37 tests: solar algorithm, time zones/DST, horizon, building ray casting
python3 tests/e2e.py             # headless UI test with mocked services (needs Playwright + Chrome)
```

**Project layout**

```
index.html          app shell + icon sprite
css/app.css         dark glass UI, mobile-first, desktop layout ≥ 900 px
js/main.js          app controller: state, timeline, panels, modals, search, session
js/scene.js         CesiumJS scene: imagery, terrain, buildings, light/shadows, sun dome, clouds
js/solar.js         solar position & events (Meeus + NREL SPA steps)
js/tz.js            time-zone / DST conversions
js/dem.js           Terrarium elevation tile sampler
js/horizon.js       360° terrain horizon
js/buildings.js     Overpass OSM buildings + ray casting
js/analysis.js      per-point light state & day profile
js/weather.js       Open-Meteo forecast / ERA5 with caching
js/search.js        Photon / Nominatim / coordinate parser
js/storage.js       IndexedDB saved locations, folders, settings
js/fx.js            rain / snow / fog overlay
js/chart.js         polar horizon & sun-path chart
sw.js               offline cache (app shell, CesiumJS, tiles)
```

Data & services: CesiumJS 1.120 (Apache-2.0) · Esri World Imagery · CARTO basemaps · © OpenStreetMap contributors (ODbL) · AWS Terrain Tiles (Mapzen) · Open-Meteo (CC BY 4.0) · Photon by komoot · Nominatim · Overpass API. Please respect their fair-use policies. The app caches results and rate-limits search.
