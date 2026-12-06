// Optional repository-wide defaults. Values entered in the app's Settings override these.
//
// ionToken  – free Cesium ion access token (https://ion.cesium.com/tokens). Enables
//             Cesium World Terrain and global Cesium OSM Buildings 3D tiles.
//             Tip: in the ion dashboard, restrict the token to your GitHub Pages URL.
// googleKey – optional Google Maps Platform key with the "Map Tiles API" enabled, for
//             Google Photorealistic 3D Tiles (real building and tree shapes).
//
// Leave empty to run fully on open data (AWS terrain tiles + OpenStreetMap buildings).
window.HELIOGRAPH_CONFIG = {
  ionToken: '',
  googleKey: '',
};
