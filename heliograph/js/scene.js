// @ts-check
/* global Cesium */
/**
 * CesiumJS 3D scene: imagery, terrain (Cesium World Terrain or open AWS terrain),
 * buildings (Cesium OSM Buildings, Google Photorealistic 3D Tiles, or OSM footprints
 * from Overpass), GPU shadow mapping driven by our own solar position, sun path
 * dome, point markers and cloud layer.
 */
import { Dem } from './dem.js';
import { sunVectorENU } from './solar.js';

/** @type {any} */
const C = /** @type {any} */ (window).Cesium;

const isMobile = matchMedia('(pointer:coarse)').matches || /Android|iPhone|iPad/i.test(navigator.userAgent);

const BASEMAPS = {
  satellite: () => new C.UrlTemplateImageryProvider({
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maximumLevel: 19, credit: new C.Credit('Imagery © Esri, Maxar, Earthstar Geographics, GIS User Community'),
  }),
  // Clean, label-free monochrome map (lets terrain, buildings and light read clearly)
  dark: () => new C.UrlTemplateImageryProvider({
    url: 'https://{s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}@2x.png', subdomains: 'abcd', maximumLevel: 19,
    credit: new C.Credit('© OpenStreetMap contributors © CARTO'),
  }),
  light: () => new C.UrlTemplateImageryProvider({
    url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager_nolabels/{z}/{x}/{y}@2x.png', subdomains: 'abcd', maximumLevel: 19,
    credit: new C.Credit('© OpenStreetMap contributors © CARTO'),
  }),
  osm: () => new C.UrlTemplateImageryProvider({
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', maximumLevel: 19,
    credit: new C.Credit('© OpenStreetMap contributors'),
  }),
};

const SHADOW_QUALITY = {
  low: { size: 1024, soft: false, distance: 4000 },
  medium: { size: 2048, soft: false, distance: 10000 },
  high: { size: 4096, soft: true, distance: 25000 },
};

/** Seeded PRNG (mulberry32) for stable illustrative cloud placement. */
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export class Scene3D {
  /**
   * @param {HTMLElement} container
   * @param {HTMLElement} creditContainer
   * @param {any} settings
   */
  constructor(container, creditContainer, settings) {
    this.container = container;
    this.creditContainer = creditContainer;
    this.settings = settings;
    this.terrainDem = new Dem(undefined, 200);
    this.terrainMode = 'none';
    this.buildingMode = 'none';
    this.osmTileset = null;
    this.googleTileset = null;
    this.analysisBuildings = new Map(); // pointId -> primitive
    this.pointEntities = new Map();
    this.sunPathEntities = [];
    this.cloudCollection = null;
    this.clouds = [];
    this.observer = null; // {lon, lat, height}
    this.domeRadius = 300;
    this.onPick = (_p) => {};
    this.onRenderError = (_msg) => {};
    this.cloudsDisabled = false;
    this.renderErrors = 0;
    this.onCamera = () => {};
    this.status = { terrain: '', buildings: '', imagery: '' };
  }

  async init() {
    const s = this.settings;
    if (s.ionToken) C.Ion.defaultAccessToken = s.ionToken;
    const v = new C.Viewer(this.container, {
      baseLayer: false,
      animation: false, timeline: false, baseLayerPicker: false, geocoder: false, homeButton: false,
      sceneModePicker: false, navigationHelpButton: false, fullscreenButton: false, infoBox: false,
      selectionIndicator: false, vrButton: false, creditContainer: this.creditContainer,
      shadows: true, terrainShadows: C.ShadowMode.ENABLED,
      requestRenderMode: true, maximumRenderTimeChange: Infinity,
      msaaSamples: isMobile ? 1 : 4,
      showRenderLoopErrors: false,
      contextOptions: { webgl: { powerPreference: 'high-performance' } },
    });
    this.viewer = v;
    const scene = v.scene;
    this.scene = scene;
    v.clock.shouldAnimate = false;
    // Recover from render errors instead of freezing the map: drop the optional
    // cloud layer (the usual culprit on GPUs without order-independent translucency)
    // and restart the render loop.
    scene.renderError.addEventListener((_s, err) => {
      console.error('Cesium render error', err);
      this.renderErrors++;
      if (this.cloudCollection) {
        try { scene.primitives.remove(this.cloudCollection); } catch { /* ignore */ }
        this.cloudCollection = null; this.clouds = []; this._cloudKey = null;
        this.cloudsDisabled = true;
        this.onRenderError('3D clouds were turned off because this device could not render them.');
      } else {
        this.onRenderError(`3D rendering problem: ${err?.message || err}`);
      }
      if (this.renderErrors <= 5) setTimeout(() => { v.useDefaultRenderLoop = true; scene.requestRender(); }, 50);
    });
    scene.globe.enableLighting = true;
    scene.globe.depthTestAgainstTerrain = true;
    scene.globe.showGroundAtmosphere = true;
    scene.globe.dynamicAtmosphereLighting = true;
    scene.globe.dynamicAtmosphereLightingFromSun = false;
    scene.globe.maximumScreenSpaceError = isMobile ? 2.2 : 1.6;
    scene.globe.tileCacheSize = isMobile ? 150 : 300;
    scene.globe.baseColor = C.Color.fromCssColorString('#0b0f17');
    scene.highDynamicRange = false;
    scene.fog.enabled = true;
    scene.backgroundColor = C.Color.fromCssColorString('#05070c');
    scene.screenSpaceCameraController.enableCollisionDetection = true;
    scene.screenSpaceCameraController.minimumZoomDistance = 5;
    v.cesiumWidget.screenSpaceEventHandler.removeInputAction(C.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

    this.light = new C.DirectionalLight({ direction: new C.Cartesian3(0, 0, -1), intensity: 2.0 });
    scene.light = this.light;
    this.applyShadowQuality();

    this.setBasemap(s.basemap);
    await this.configureData();

    // Picking
    const handler = new C.ScreenSpaceEventHandler(scene.canvas);
    handler.setInputAction((e) => this.handleClick(e.position), C.ScreenSpaceEventType.LEFT_CLICK);
    this.handler = handler;
    v.camera.moveEnd.addEventListener(() => { this.updateDomeRadius(); this.onCamera(); });
    v.camera.changed.addEventListener(() => this.onCamera());
    v.camera.percentageChanged = 0.01;

    // Initial view (Earth overview)
    v.camera.setView({ destination: C.Cartesian3.fromDegrees(10, 30, 20000000) });
    return this;
  }

  // ---------------------------------------------------------------- data sources
  applyShadowQuality() {
    const q = SHADOW_QUALITY[this.settings.shadowQuality] || SHADOW_QUALITY.medium;
    const sm = this.scene.shadowMap;
    sm.size = q.size;
    sm.softShadows = q.soft;
    sm.maximumDistance = q.distance;
    sm.darkness = 0.3;
    sm.normalOffset = true;
    this.scene.requestRender();
  }

  setBasemap(name) {
    const layers = this.viewer.imageryLayers;
    if (this.baseLayer) layers.remove(this.baseLayer, true);
    const make = BASEMAPS[name] || BASEMAPS.satellite;
    this.baseLayer = layers.addImageryProvider(make(), 0);
    if (name === 'dark') { this.baseLayer.brightness = 1.15; }
    this.status.imagery = name;
    this.scene.requestRender();
  }

  hasIon() { return !!this.settings.ionToken; }

  /** (Re)configure terrain and building sources from settings. */
  async configureData() {
    const s = this.settings;
    const v = this.viewer;
    C.Ion.defaultAccessToken = s.ionToken || C.Ion.defaultAccessToken;

    // Photorealistic 3D tiles replace terrain+buildings entirely
    if (s.photorealistic && (s.googleKey || s.ionToken)) {
      try {
        if (s.googleKey) C.GoogleMaps.defaultApiKey = s.googleKey;
        if (!this.googleTileset) {
          this.googleTileset = await C.createGooglePhotorealistic3DTileset(s.googleKey || undefined, { maximumScreenSpaceError: isMobile ? 24 : 12 });
          this.googleTileset.shadows = C.ShadowMode.ENABLED;
          this.scene.primitives.add(this.googleTileset);
        }
        this.googleTileset.show = true;
        this.scene.globe.show = false;
        if (this.osmTileset) this.osmTileset.show = false;
        this.setAnalysisBuildingsVisible(false);
        this.terrainMode = 'photorealistic';
        this.buildingMode = 'photorealistic';
        this.status.terrain = 'Google Photorealistic 3D Tiles (terrain, buildings & trees as measured meshes)';
        this.status.buildings = 'Google Photorealistic 3D Tiles';
        this.scene.requestRender();
        return;
      } catch (e) {
        console.warn('Photorealistic tiles failed', e);
        this.status.photorealisticError = String(e?.message || e);
      }
    }
    if (this.googleTileset) this.googleTileset.show = false;
    this.scene.globe.show = true;

    // Terrain
    let wantTerrain = s.terrain === 'auto' ? (s.ionToken ? 'ion' : 'open') : s.terrain;
    if (wantTerrain === 'ion' && !s.ionToken) wantTerrain = 'open';
    if (wantTerrain !== this.terrainMode) {
      try {
        if (wantTerrain === 'ion') {
          v.terrainProvider = await C.createWorldTerrainAsync({ requestVertexNormals: true, requestWaterMask: false });
          this.status.terrain = 'Cesium World Terrain (multi-source, up to ~1 m in some regions, typically 30 m)';
        } else if (wantTerrain === 'open') {
          v.terrainProvider = this.makeOpenTerrain();
          this.status.terrain = 'AWS Terrain Tiles (SRTM / NED / EU-DEM blend, ~10–30 m)';
        } else {
          v.terrainProvider = new C.EllipsoidTerrainProvider();
          this.status.terrain = 'Terrain off (flat ellipsoid)';
        }
        this.terrainMode = wantTerrain;
      } catch (e) {
        console.warn('Terrain failed, falling back to open terrain', e);
        v.terrainProvider = this.makeOpenTerrain();
        this.terrainMode = 'open';
        this.status.terrain = 'AWS Terrain Tiles (fallback – Cesium ion terrain could not be loaded)';
      }
    }

    // Buildings
    let wantB = s.buildings === 'auto' ? (s.ionToken && this.terrainMode === 'ion' ? 'osm3d' : 'analysis') : s.buildings;
    if (wantB === 'osm3d' && (!s.ionToken || this.terrainMode !== 'ion')) wantB = 'analysis';
    if (wantB === 'osm3d') {
      try {
        if (!this.osmTileset) {
          this.osmTileset = await C.createOsmBuildingsAsync({
            style: new C.Cesium3DTileStyle({ color: "color('#ece9e2')" }),
          });
          this.osmTileset.shadows = C.ShadowMode.ENABLED;
          this.osmTileset.maximumScreenSpaceError = isMobile ? 24 : 16;
          this.scene.primitives.add(this.osmTileset);
        }
        this.osmTileset.show = true;
        this.status.buildings = 'Cesium OSM Buildings (global 3D tiles from OpenStreetMap)';
      } catch (e) {
        console.warn('OSM Buildings failed', e);
        wantB = 'analysis';
      }
    } else if (this.osmTileset) this.osmTileset.show = false;
    if (wantB === 'analysis') this.status.buildings = 'OSM footprints near selected points (Overpass API)';
    if (wantB === 'none') this.status.buildings = 'Buildings hidden';
    this.buildingMode = wantB;
    this.setAnalysisBuildingsVisible(wantB === 'analysis');
    this.scene.requestRender();
  }

  /** Terrain provider fed by the open AWS Terrarium tiles. */
  makeOpenTerrain() {
    const dem = this.terrainDem;
    const tiling = new C.GeographicTilingScheme();
    const W = 65;
    const provider = new C.CustomHeightmapTerrainProvider({
      width: W, height: W, tilingScheme: tiling,
      credit: new C.Credit('Terrain: AWS Terrain Tiles (Mapzen/Tilezen; SRTM, USGS NED, EU-DEM, ETOPO1)'),
      callback: (x, y, level) => {
        const r = tiling.tileXYToRectangle(x, y, level);
        const D = 180 / Math.PI;
        const z = Math.max(0, Math.min(15, level));
        if (Math.abs(r.north * D) > 85 && Math.abs(r.south * D) > 85) return new Float32Array(W * W);
        // Terrarium includes ocean bathymetry; show the sea surface instead of the sea floor.
        return dem.grid(r.west * D, r.south * D, r.east * D, r.north * D, W, W, z).then((g) => { for (let i = 0; i < g.length; i++) if (g[i] < 0) g[i] = 0; return g; });
      },
    });
    // No new detail beyond z15: let Cesium upsample deeper tiles from parents.
    provider.getTileDataAvailable = (_x, _y, level) => level <= 15;
    return provider;
  }

  // ---------------------------------------------------------------- analysis buildings
  /**
   * Render OSM footprint buildings for a point (used when no 3D building tiles are shown).
   * Buildings are placed RELATIVE TO THE RENDERED TERRAIN, so they always stand on the
   * ground that is actually drawn – whatever the terrain source or level of detail.
   */
  setAnalysisBuildings(pointId, model) {
    this.removeAnalysisBuildings(pointId);
    if (!model || !model.buildings.length) return;
    if (!this.renderedBuildingIds) this.renderedBuildingIds = new Map();
    const ds = new C.CustomDataSource(`buildings-${pointId}`);
    const colKnown = C.Color.fromCssColorString('#ebe7df');
    const colEst = C.Color.fromCssColorString('#b7c1d4');
    const REL = C.HeightReference.RELATIVE_TO_GROUND;
    // nearest first, capped for phone performance
    const list = [...model.buildings].sort((a, b) => Math.hypot(a.cx, a.cy) - Math.hypot(b.cx, b.cy)).slice(0, 1500);
    const ids = [];
    for (const b of list) {
      if (this.renderedBuildingIds.has(b.id)) continue; // already drawn for another point
      for (const ring of b.rings) {
        if (ring.length < 4) continue;
        const f = ring[0], l = ring[ring.length - 1];
        if (Math.abs(f[0] - l[0]) > 1e-9 || Math.abs(f[1] - l[1]) > 1e-9) continue; // only closed rings
        const flat = [];
        for (let i = 0; i < ring.length - 1; i++) flat.push(ring[i][0], ring[i][1]);
        // sink the base a little so buildings on slopes do not show a gap on the downhill side
        const sink = Math.min(25, 2 + b.radius * 0.25);
        const e = ds.entities.add({
          polygon: {
            hierarchy: new C.PolygonHierarchy(C.Cartesian3.fromDegreesArray(flat)),
            height: b.minHeight > 0 ? b.minHeight : -sink,
            heightReference: REL,
            extrudedHeight: b.height,
            extrudedHeightReference: REL,
            material: b.heightSource === 'estimated' ? colEst : colKnown,
            outline: false,
            shadows: C.ShadowMode.ENABLED,
          },
        });
        e.hgBuilding = b;
      }
      this.renderedBuildingIds.set(b.id, pointId);
      ids.push(b.id);
    }
    ds.show = this.buildingMode === 'analysis';
    this.viewer.dataSources.add(ds);
    this.analysisBuildings.set(pointId, { ds, ids });
    this.scene.requestRender();
  }

  removeAnalysisBuildings(pointId) {
    const p = this.analysisBuildings.get(pointId);
    if (!p) return;
    this.viewer.dataSources.remove(p.ds, true);
    for (const id of p.ids) this.renderedBuildingIds?.delete(id);
    this.analysisBuildings.delete(pointId);
    this.scene.requestRender();
  }

  setAnalysisBuildingsVisible(v) {
    for (const p of this.analysisBuildings.values()) p.ds.show = v;
    this.scene?.requestRender();
  }

  // ---------------------------------------------------------------- picking
  handleClick(pos) {
    const scene = this.scene;
    const picked = scene.pick(pos);
    if (picked?.id?.hgPointId) { this.onPick({ selectPointId: picked.id.hgPointId }); return; }
    let cart;
    if (scene.pickPositionSupported) {
      try { cart = scene.pickPosition(pos); } catch { cart = undefined; }
    }
    if (!cart || !Number.isFinite(cart.x)) {
      const ray = this.viewer.camera.getPickRay(pos);
      cart = ray && scene.globe.pick(ray, scene);
    }
    if (!cart) return;
    const c = C.Cartographic.fromCartesian(cart);
    if (!c) return;
    const lon = C.Math.toDegrees(c.longitude), lat = C.Math.toDegrees(c.latitude);
    let onBuilding = false, name = null;
    if (picked) {
      if (picked instanceof C.Cesium3DTileFeature) {
        onBuilding = this.buildingMode === 'osm3d';
        try { name = picked.getProperty('name') || null; } catch { /* ignore */ }
      } else if (picked.id?.hgBuilding) { onBuilding = true; name = picked.id.hgBuilding.name; }
    }
    let groundH = scene.globe.getHeight(c);
    const agl = onBuilding && Number.isFinite(groundH) ? Math.max(0, c.height - groundH) : 0;
    this.onPick({ lon, lat, height: c.height, onBuilding, agl, featureName: name });
  }

  /** Absolute (ellipsoid) ground height in the scene's own terrain frame. */
  async groundHeight(lon, lat) {
    const carto = C.Cartographic.fromDegrees(lon, lat);
    const h = this.scene.globe.getHeight(carto);
    if (this.terrainMode === 'ion') {
      try { const [r] = await C.sampleTerrainMostDetailed(this.viewer.terrainProvider, [carto]); if (Number.isFinite(r.height)) return r.height; } catch { /* ignore */ }
    } else if (this.terrainMode === 'open') {
      const v = await this.terrainDem.heightAtAsync(lon, lat, 15);
      if (Number.isFinite(v)) return Math.max(0, v);
    } else if (this.terrainMode === 'photorealistic') {
      try { const [r] = await this.scene.sampleHeightMostDetailed([carto]); if (Number.isFinite(r.height)) return r.height; } catch { /* ignore */ }
    }
    return Number.isFinite(h) ? h : 0;
  }

  // ---------------------------------------------------------------- camera
  flyTo(lon, lat, range = 1500, opts = {}) {
    const height = opts.height ?? 0;
    const center = C.Cartesian3.fromDegrees(lon, lat, height);
    const heading = this.viewer.camera.heading;
    this.viewer.camera.flyToBoundingSphere(new C.BoundingSphere(center, 1), {
      offset: new C.HeadingPitchRange(opts.keepHeading ? heading : 0, C.Math.toRadians(opts.pitch ?? -32), range),
      duration: opts.duration ?? 2.2,
    });
  }

  resetNorth() {
    const cam = this.viewer.camera;
    const target = this.observer ? C.Cartesian3.fromDegrees(this.observer.lon, this.observer.lat, this.observer.height ?? 0) : null;
    if (target) {
      const range = C.Cartesian3.distance(cam.position, target);
      cam.flyToBoundingSphere(new C.BoundingSphere(target, 1), { offset: new C.HeadingPitchRange(0, cam.pitch, range), duration: 0.8 });
    } else cam.flyTo({ destination: cam.position, orientation: { heading: 0, pitch: cam.pitch }, duration: 0.8 });
  }

  toggleTopDown() {
    const cam = this.viewer.camera;
    const target = this.observer ? C.Cartesian3.fromDegrees(this.observer.lon, this.observer.lat, this.observer.height ?? 0) : null;
    if (!target) return;
    const range = C.Cartesian3.distance(cam.position, target);
    const top = cam.pitch < C.Math.toRadians(-75);
    cam.flyToBoundingSphere(new C.BoundingSphere(target, 1), { offset: new C.HeadingPitchRange(cam.heading, C.Math.toRadians(top ? -32 : -89.5), range), duration: 0.9 });
  }

  /**
   * First-person "photographer" view: stand at the point (eye height) and look toward the
   * Sun's azimuth. Calling it again returns to the previous camera.
   */
  toggleSunView(sun, eye = 1.7) {
    const cam = this.viewer.camera;
    if (this._savedCam) {
      const s = this._savedCam; this._savedCam = null;
      cam.flyTo({ destination: s.position, orientation: { heading: s.heading, pitch: s.pitch, roll: 0 }, duration: 1.2 });
      return false;
    }
    if (!this.observer) return false;
    this._savedCam = { position: C.Cartesian3.clone(cam.positionWC), heading: cam.heading, pitch: cam.pitch };
    const base = Number.isFinite(this.observer.height) ? this.observer.height : 0;
    const pitch = Math.max(-15, Math.min(60, (sun?.altitude ?? 5) - 2));
    cam.flyTo({
      destination: C.Cartesian3.fromDegrees(this.observer.lon, this.observer.lat, base + eye),
      orientation: { heading: C.Math.toRadians(sun?.azimuth ?? 180), pitch: C.Math.toRadians(pitch), roll: 0 },
      duration: 1.6,
    });
    return true;
  }

  get inSunView() { return !!this._savedCam; }

  get heading() { return C.Math.toDegrees(this.viewer.camera.heading); }
  get cameraHeight() { return this.viewer.camera.positionCartographic.height; }

  // ---------------------------------------------------------------- sun & light
  /**
   * Point the scene light along the computed (refracted) Sun direction.
   * @param {number} utc
   * @param {{altitude:number, azimuth:number}} sun  topocentric sun at the observer
   * @param {{cloud:number|null, overcastFactor?:number}|null} wx
   */
  updateSun(utc, sun, wx) {
    const v = this.viewer, scene = this.scene;
    v.clock.currentTime = C.JulianDate.fromDate(new Date(utc));
    const obs = this.observer;
    const camH = this.cameraHeight;
    if (!obs || camH > 400000) {
      // Global view: use Cesium's own ephemeris so the whole globe is lit correctly
      if (!(scene.light instanceof C.SunLight)) scene.light = new C.SunLight({ intensity: 2.0 });
    } else {
      if (scene.light !== this.light) scene.light = this.light;
      const enu = sunVectorENU(sun.altitude, sun.azimuth);
      const m = C.Transforms.eastNorthUpToFixedFrame(C.Cartesian3.fromDegrees(obs.lon, obs.lat, 0));
      const toSun = C.Matrix4.multiplyByPointAsVector(m, new C.Cartesian3(enu.e, enu.n, enu.u), new C.Cartesian3());
      C.Cartesian3.normalize(toSun, toSun);
      this.light.direction = C.Cartesian3.negate(toSun, new C.Cartesian3());
      const alt = sun.altitude;
      const day = Math.max(0, Math.min(1, (alt + 0.5) / 8));
      let intensity = 0.15 + 2.1 * day;
      const warm = Math.max(0, Math.min(1, 1 - (alt - 1) / 12));
      this.light.color = new C.Color(1.0, 1.0 - 0.28 * warm, 1.0 - 0.55 * warm, 1);
      let darkness = 0.3;
      if (this.settings.weatherLighting && wx && wx.cloud != null) {
        const c = wx.cloud; // 0..1 effective sun-blocking cloud fraction
        intensity *= 1 - 0.55 * c;
        darkness = 0.3 + 0.45 * c;
      }
      this.light.intensity = intensity;
      scene.shadowMap.darkness = darkness;
    }
    scene.shadowMap.enabled = sun.altitude > -0.3;
    scene.requestRender();
  }

  /**
   * Cross-check our solar azimuth/altitude against Cesium's independent ephemeris
   * (Simon 1994 planetary positions + IAU 2006 ICRF→ITRF transform).
   */
  crossCheck(utc, lon, lat) {
    try {
      const jd = C.JulianDate.fromDate(new Date(utc));
      const icrfToFixed = C.Transforms.computeIcrfToFixedMatrix(jd);
      if (!icrfToFixed) {
        const span = new C.TimeInterval({ start: C.JulianDate.addDays(jd, -2, new C.JulianDate()), stop: C.JulianDate.addDays(jd, 2, new C.JulianDate()) });
        C.Transforms.preloadIcrfFixed(span).then(() => this.scene.requestRender()).catch(() => {});
        return null;
      }
      const sunI = C.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd);
      const sunF = C.Matrix3.multiplyByVector(icrfToFixed, sunI, new C.Cartesian3());
      const obs = C.Cartesian3.fromDegrees(lon, lat, 0);
      const d = C.Cartesian3.subtract(sunF, obs, new C.Cartesian3());
      const m = C.Transforms.eastNorthUpToFixedFrame(obs);
      const inv = C.Matrix4.inverseTransformation(m, new C.Matrix4());
      const l = C.Matrix4.multiplyByPointAsVector(inv, d, new C.Cartesian3());
      C.Cartesian3.normalize(l, l);
      const alt = Math.asin(l.z) * 180 / Math.PI;
      const az = (Math.atan2(l.x, l.y) * 180 / Math.PI + 360) % 360;
      return { alt, az };
    } catch { return null; }
  }

  // ---------------------------------------------------------------- markers & sun path
  setObserver(obs) { this.observer = obs; this.updateDomeRadius(true); }

  updateDomeRadius(force = false) {
    if (!this.observer) return;
    const target = C.Cartesian3.fromDegrees(this.observer.lon, this.observer.lat, this.observer.height ?? 0);
    const d = C.Cartesian3.distance(this.viewer.camera.position, target);
    const r = Math.max(25, Math.min(8000, d * 0.2));
    if (force || Math.abs(r - this.domeRadius) / this.domeRadius > 0.35) {
      this.domeRadius = r;
      if (this._lastPath) this.drawSunPath(this._lastPath.path, this._lastPath.hours, this._lastPath.current);
    }
  }

  /** @param {{id:string, lon:number, lat:number, height?:number|null, name?:string, active?:boolean, lit?:string}[]} points */
  syncPoints(points) {
    const ents = this.viewer.entities;
    const keep = new Set(points.map((p) => p.id));
    for (const [id, e] of this.pointEntities) if (!keep.has(id)) { ents.remove(e); this.pointEntities.delete(id); }
    for (const p of points) {
      const color = p.lit === 'sun' ? C.Color.fromCssColorString('#ffc94d') : p.lit === 'night' ? C.Color.fromCssColorString('#5a6a8a') : p.lit ? C.Color.fromCssColorString('#7f8ea8') : C.Color.WHITE;
      // Markers follow the drawn terrain (+ roof height for points picked on a building).
      // Only photorealistic mode (no terrain globe) needs an absolute height.
      const absolute = this.terrainMode === 'photorealistic' && Number.isFinite(p.height);
      const pos = C.Cartesian3.fromDegrees(p.lon, p.lat, absolute ? p.height : (p.agl || 0));
      let e = this.pointEntities.get(p.id);
      if (!e) {
        e = ents.add({
          position: pos,
          point: { pixelSize: 15, outlineWidth: 3, disableDepthTestDistance: Number.POSITIVE_INFINITY },
          label: { text: '', font: '600 13px Inter, system-ui, sans-serif', pixelOffset: new C.Cartesian2(0, -22), showBackground: true, backgroundColor: C.Color.fromCssColorString('rgba(10,14,22,0.75)'), disableDepthTestDistance: Number.POSITIVE_INFINITY, scale: 0.9 },
        });
        e.hgPointId = p.id;
        this.pointEntities.set(p.id, e);
      }
      e.position = pos;
      e.point.heightReference = absolute ? C.HeightReference.NONE : (C.HeightReference.RELATIVE_TO_TERRAIN ?? C.HeightReference.RELATIVE_TO_GROUND);
      e.label.heightReference = e.point.heightReference;
      e.point.color = color;
      e.point.outlineColor = p.active ? C.Color.fromCssColorString('#ffffff') : C.Color.fromCssColorString('rgba(255,255,255,0.45)');
      e.point.pixelSize = p.active ? 17 : 12;
      e.label.text = p.name || '';
      e.label.show = !!p.name;
    }
    this.scene.requestRender();
  }

  /**
   * Draw the day's sun path as a dome around the observer.
   * @param {{t:number, alt:number, az:number}[]} path
   * @param {{label:string, alt:number, az:number}[]} hours
   * @param {{alt:number, az:number, state:string}|null} current
   */
  drawSunPath(path, hours, current) {
    this._lastPath = { path, hours, current };
    const ents = this.viewer.entities;
    for (const e of this.sunPathEntities) ents.remove(e);
    this.sunPathEntities = [];
    this.sunMarker = null; this.sunRay = null;
    if (!this.observer || !this.settings.showSunPath) { this.scene.requestRender(); return; }
    const obs = this.observer;
    const base = C.Cartesian3.fromDegrees(obs.lon, obs.lat, (obs.height ?? 0) + 1);
    const m = C.Transforms.eastNorthUpToFixedFrame(base);
    const R = this.domeRadius;
    const at = (alt, az, r = R) => {
      const v = sunVectorENU(alt, az);
      return C.Matrix4.multiplyByPoint(m, new C.Cartesian3(v.e * r, v.n * r, v.u * r), new C.Cartesian3());
    };
    // Path segments above the horizon
    let seg = [];
    const flush = () => {
      if (seg.length > 1) this.sunPathEntities.push(ents.add({ polyline: { positions: seg, width: 3, material: new C.PolylineGlowMaterialProperty({ glowPower: 0.25, color: C.Color.fromCssColorString('#ffb547').withAlpha(0.9) }), arcType: C.ArcType.NONE } }));
      seg = [];
    };
    for (const p of path) { if (p.alt > -0.5) seg.push(at(p.alt, p.az)); else flush(); }
    flush();
    // Hour ticks
    for (const h of hours) {
      if (h.alt < 0) continue;
      this.sunPathEntities.push(ents.add({
        position: at(h.alt, h.az),
        point: { pixelSize: 6, color: C.Color.fromCssColorString('#ffd68a') },
        label: { text: h.label, font: '600 11px Inter, system-ui, sans-serif', fillColor: C.Color.fromCssColorString('#ffe2a8'), pixelOffset: new C.Cartesian2(0, -12), outlineColor: C.Color.BLACK, outlineWidth: 3, style: C.LabelStyle.FILL_AND_OUTLINE },
      }));
    }
    // Compass ring on the ground
    const ring = [];
    for (let a = 0; a <= 360; a += 6) ring.push(at(0, a, R));
    this.sunPathEntities.push(ents.add({ polyline: { positions: ring, width: 1.5, material: C.Color.WHITE.withAlpha(0.35), arcType: C.ArcType.NONE } }));
    for (const [lbl, a] of [['N', 0], ['E', 90], ['S', 180], ['W', 270]]) {
      this.sunPathEntities.push(ents.add({ position: at(0, a, R * 1.06), label: { text: lbl, font: '700 12px Inter, system-ui, sans-serif', fillColor: lbl === 'N' ? C.Color.fromCssColorString('#ff7a6b') : C.Color.WHITE, outlineColor: C.Color.BLACK, outlineWidth: 3, style: C.LabelStyle.FILL_AND_OUTLINE } }));
    }
    // Current sun marker + ray
    this.sunMarker = ents.add({ position: base, point: { pixelSize: 16, color: C.Color.fromCssColorString('#ffcf4a'), outlineColor: C.Color.fromCssColorString('#fff3cf'), outlineWidth: 2 } });
    this.sunRay = ents.add({ polyline: { positions: [base, base], width: 2.5, material: new C.PolylineDashMaterialProperty({ color: C.Color.fromCssColorString('#ffcf4a'), dashLength: 12 }), arcType: C.ArcType.NONE } });
    this.sunPathEntities.push(this.sunMarker, this.sunRay);
    this._domeAt = at; this._domeBase = base;
    if (current) this.updateSunMarker(current);
    this.scene.requestRender();
  }

  updateSunMarker(cur) {
    if (!this.sunMarker || !this._domeAt) return;
    if (this._lastPath) this._lastPath.current = cur;
    const show = cur.alt > -0.5;
    const p = this._domeAt(cur.alt, cur.az);
    this.sunMarker.position = p;
    this.sunMarker.show = show;
    this.sunRay.show = show;
    this.sunRay.polyline.positions = [this._domeBase, p];
    if (this._rayState !== cur.state || this._rayEntity !== this.sunRay) {
      this._rayState = cur.state; this._rayEntity = this.sunRay;
      const col = cur.state === 'sun' ? '#ffcf4a' : cur.state === 'terrain' ? '#ff7a6b' : cur.state === 'building' ? '#ff9f6b' : '#8a9bb8';
      this.sunRay.polyline.material = cur.state === 'sun'
        ? new C.ColorMaterialProperty(C.Color.fromCssColorString(col))
        : new C.PolylineDashMaterialProperty({ color: C.Color.fromCssColorString(col), dashLength: 12 });
    }
    this.scene.requestRender();
  }

  // ---------------------------------------------------------------- clouds
  /**
   * Illustrative cumulus clouds around the observer. Cloud *amount* per layer comes from
   * the weather model; positions are not real cloud positions (models give grid-cell
   * fractions, not individual clouds).
   */
  setClouds(w, secondsOfDay) {
    // CloudCollection draw commands carry no bounding volume, so they are only safe when the
    // scene uses order-independent translucency (no back-to-front sort of translucent commands).
    const oitOk = this.scene && this.scene.orderIndependentTranslucency !== false;
    const show = this.settings.showClouds && !this.cloudsDisabled && oitOk && this.observer && w && this.terrainMode !== 'photorealistic';
    if (!show) { if (this.cloudCollection) this.cloudCollection.show = false; this.scene?.requestRender(); return; }
    if (!this.cloudCollection) {
      try {
        this.cloudCollection = this.scene.primitives.add(new C.CloudCollection({ noiseDetail: 16.0 }));
      } catch (e) { console.warn('Clouds unsupported', e); this.settings.showClouds = false; return; }
    }
    const cc = this.cloudCollection;
    cc.show = true;
    const key = `${this.observer.lon.toFixed(3)},${this.observer.lat.toFixed(3)}|${Math.round(w.cloud_cover_low ?? -1)}|${Math.round(w.cloud_cover_mid ?? -1)}|${Math.round(w.cloud_cover_high ?? -1)}|${Math.round(w.cloud_cover ?? -1)}`;
    if (key !== this._cloudKey) {
      this._cloudKey = key;
      cc.removeAll();
      this.clouds = [];
      const seed = Math.round(this.observer.lon * 1000) * 31 + Math.round(this.observer.lat * 1000);
      const rand = rng(seed);
      const base = this.observer.height ?? 0;
      const hasLayers = w.cloud_cover_low != null || w.cloud_cover_mid != null;
      const layers = hasLayers
        ? [{ c: w.cloud_cover_low ?? 0, n: 70, h: [900, 2000], s: [700, 1600], t: [260, 520] }, { c: w.cloud_cover_mid ?? 0, n: 45, h: [3000, 5200], s: [1200, 2400], t: [300, 600] }, { c: w.cloud_cover_high ?? 0, n: 25, h: [7000, 9500], s: [2500, 4500], t: [150, 260] }]
        : [{ c: w.cloud_cover ?? 0, n: 80, h: [1200, 3500], s: [800, 2000], t: [260, 560] }];
      const AREA = 14000;
      for (const L of layers) {
        const n = Math.round((L.c / 100) * L.n);
        for (let i = 0; i < n; i++) {
          const w0 = L.s[0] + rand() * (L.s[1] - L.s[0]);
          const h0 = L.t[0] + rand() * (L.t[1] - L.t[0]);
          this.clouds.push({ x: (rand() * 2 - 1) * AREA, y: (rand() * 2 - 1) * AREA, z: base + L.h[0] + rand() * (L.h[1] - L.h[0]), w: w0, h: h0, high: L === layers[2] });
        }
      }
      const darkness = Math.max(0, ((w.cloud_cover ?? 0) - 60) / 40) * 0.45 + ((w.precipitation ?? 0) > 0.2 ? 0.2 : 0);
      for (const c of this.clouds) {
        c.prim = cc.add({ position: C.Cartesian3.ZERO, scale: new C.Cartesian2(c.w, c.h), slice: c.high ? 0.25 : 0.36 + rand() * 0.1, brightness: Math.max(0.35, (c.high ? 0.95 : 1) - darkness) });
      }
    }
    // Drift with the wind (direction FROM → clouds move toward opposite side)
    const ws = (w.wind_speed_10m ?? 0) / 3.6 * 1.8; // m/s, upper-level enhancement (illustrative)
    const wd = ((w.wind_direction_10m ?? 0) + 180) * Math.PI / 180;
    const dx = Math.sin(wd) * ws * secondsOfDay, dy = Math.cos(wd) * ws * secondsOfDay;
    const m = C.Transforms.eastNorthUpToFixedFrame(C.Cartesian3.fromDegrees(this.observer.lon, this.observer.lat, 0));
    const AREA = 14000, SPAN = AREA * 2;
    const wrap = (v) => ((((v + AREA) % SPAN) + SPAN) % SPAN) - AREA;
    for (const c of this.clouds) {
      c.prim.position = C.Matrix4.multiplyByPoint(m, new C.Cartesian3(wrap(c.x + dx), wrap(c.y + dy), c.z), new C.Cartesian3());
    }
    this.scene.requestRender();
  }

  requestRender() { this.scene?.requestRender(); }
}
