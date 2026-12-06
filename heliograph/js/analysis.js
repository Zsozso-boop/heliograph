// @ts-check
/**
 * Point sunlight analysis: combines the astronomical Sun position with the terrain
 * horizon profile and OSM building geometry to decide whether direct sunlight
 * reaches a point, and builds a minute-resolution sunlight timeline for a day.
 */
import { sunPosition } from './solar.js';
import { computeHorizon, horizonAt, horizonDistanceAt } from './horizon.js';
import { fetchOverpass, buildModel, prepareForObserver, castToSun, buildingSkyline } from './buildings.js';

export const STATE = { NIGHT: 'night', TERRAIN: 'terrain', BUILDING: 'building', SUN: 'sun' };

export class PointAnalysis {
  /**
   * @param {{id:string, lon:number, lat:number, agl?:number}} point
   * @param {import('./dem.js').Dem} dem
   */
  constructor(point, dem, settings) {
    this.point = point;
    this.dem = dem;
    this.settings = settings;
    this.horizon = null;
    this.model = null;
    this.skyline = null;
    this.ground = null;
    this.h0 = null;
    this.status = { terrain: 'pending', buildings: 'pending' };
    this.errors = {};
    this.abort = new AbortController();
  }

  /** Eye height above the terrain surface (m): explicit override, or roof height + eye height. */
  get observerHeight() {
    if (Number.isFinite(this.point.eye)) return /** @type {number} */ (this.point.eye);
    return (this.point.agl ?? 0) + (this.settings.observerHeight ?? 1.6);
  }

  /** Run terrain + building analysis. Calls onUpdate after each stage. */
  async run(onUpdate = () => {}) {
    const { lon, lat } = this.point;
    const terrainJob = (async () => {
      try {
        this.ground = await this.dem.heightAtAsync(lon, lat, 15);
        this.horizon = await computeHorizon(this.dem, lon, lat, {
          observerHeight: this.observerHeight,
          maxDistance: this.settings.horizonDistance ?? 30000,
          groundElevation: this.ground,
        });
        if (!this.horizon.ok) throw new Error('No elevation data');
        this.status.terrain = 'ok';
      } catch (e) {
        this.status.terrain = 'error'; this.errors.terrain = String(e?.message || e);
      }
      this.h0 = (Number.isFinite(this.ground) ? this.ground : 0) + this.observerHeight;
      onUpdate(this);
    })();
    const buildingJob = (async () => {
      if (!this.settings.buildingAnalysis) { this.status.buildings = 'off'; return; }
      try {
        const json = await fetchOverpass(lat, lon, this.settings.buildingRadius ?? 400, this.abort.signal);
        this.model = buildModel(json, lon, lat, this.settings.defaultBuildingHeight ?? 9);
        this.status.buildings = 'loaded';
      } catch (e) {
        if (this.abort.signal.aborted) return;
        this.status.buildings = 'error'; this.errors.buildings = String(e?.message || e);
      }
    })();
    await Promise.all([terrainJob, buildingJob]);
    if (this.model) {
      // building base heights from the DEM (tiles at z15 around point)
      try {
        await this.dem.ensure(/** @type {any} */(this.dem.tilesForRadius(lon, lat, (this.settings.buildingRadius ?? 400) + 50, 15)));
      } catch { /* ignore */ }
      prepareForObserver(this.model, (lo, la) => this.dem.heightAt(lo, la, 15));
      this.skyline = buildingSkyline(this.model, this.h0 ?? this.observerHeight, Number.isFinite(this.ground) ? this.ground : 0);
      this.status.buildings = 'ok';
    }
    onUpdate(this);
    return this;
  }

  cancel() { this.abort.abort(); }

  /** Light state for a given sun position. */
  stateFor(sun) {
    if (sun.altitude < 0) return { state: STATE.NIGHT };
    if (this.horizon) {
      const hz = horizonAt(this.horizon, sun.azimuth);
      if (sun.altitude < hz) return { state: STATE.TERRAIN, angle: hz, distance: horizonDistanceAt(this.horizon, sun.azimuth) };
    }
    if (this.model) {
      const hit = castToSun(this.model, sun.azimuth, sun.altitude, this.h0 ?? this.observerHeight, Number.isFinite(this.ground) ? this.ground : 0);
      if (hit) return { state: STATE.BUILDING, building: hit.building, distance: hit.distance, angle: hit.angle };
    }
    return { state: STATE.SUN };
  }

  /**
   * Sunlight timeline across [t0, t1).
   * @returns {{samples:{t:number,state:string}[], intervals:[number,number][], sunMinutes:number, first:number|null, last:number|null}}
   */
  dayProfile(t0, t1, stepMs = 120000) {
    const { lon, lat } = this.point;
    const samples = [];
    for (let t = t0; t < t1; t += stepMs) {
      const s = sunPosition(t, lat, lon, { elevation: this.ground ?? 0 });
      samples.push({ t, state: this.stateFor(s).state });
    }
    const intervals = [];
    let start = null;
    for (const s of samples) {
      if (s.state === STATE.SUN && start == null) start = s.t;
      if (s.state !== STATE.SUN && start != null) { intervals.push([start, s.t]); start = null; }
    }
    if (start != null) intervals.push([start, t1]);
    const sunMinutes = intervals.reduce((a, [a0, a1]) => a + (a1 - a0), 0) / 60000;
    return { samples, intervals, sunMinutes, first: intervals[0]?.[0] ?? null, last: intervals.length ? intervals[intervals.length - 1][1] : null };
  }
}
