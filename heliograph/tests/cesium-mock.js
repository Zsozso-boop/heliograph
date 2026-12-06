// Test-only stand-in for CesiumJS: an auto-mocking proxy so the application logic
// can run in a headless browser without network access to the real 3D engine.
(function () {
  window.__cesiumCalls = [];
  const handler = (path) => ({
    get(t, k) {
      if (k === 'then') return undefined;
      if (k === Symbol.toPrimitive) return () => 0;
      if (typeof k === 'symbol') return undefined;
      if (k === 'valueOf') return () => 0;
      if (k === 'toString') return () => '';
      if (Object.prototype.hasOwnProperty.call(t.__store, k)) return t.__store[k];
      const child = mk(`${path}.${String(k)}`);
      t.__store[k] = child;
      return child;
    },
    set(t, k, v) { t.__store[k] = v; return true; },
    apply(t, self, args) { window.__cesiumCalls.push(path); return mk(`${path}()`); },
    construct(t, args) { window.__cesiumCalls.push(`new ${path}`); return mk(`new ${path}`); },
  });
  function mk(path) { const f = function () {}; f.__store = {}; return new Proxy(f, handler(path)); }

  const C = mk('Cesium');
  C.Math = { toDegrees: (r) => (r * 180) / Math.PI, toRadians: (d) => (d * Math.PI) / 180 };
  C.Viewer = function () {
    const v = mk('viewer');
    const cam = mk('camera');
    cam.heading = 0; cam.pitch = -0.6; cam.positionCartographic = { height: 3000 };
    cam.moveEnd = { addEventListener() {} }; cam.changed = { addEventListener() {} };
    cam.flyToBoundingSphere = (...a) => window.__cesiumCalls.push('flyToBoundingSphere');
    const scene = mk('scene');
    scene.pickPositionSupported = false;
    scene.canvas = document.createElement('canvas');
    scene.requestRender = () => {};
    v.camera = cam; v.scene = scene;
    window.__viewer = v;
    return v;
  };
  window.Cesium = C;
})();
