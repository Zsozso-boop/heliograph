// @ts-check
/**
 * Persistent storage for saved locations and collections (IndexedDB, with a
 * localStorage fallback for browsers/private modes where IndexedDB is unavailable).
 */

const DB_NAME = 'heliograph';
const DB_VERSION = 1;

/** @type {Promise<IDBDatabase|null>|null} */
let dbp = null;

function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('locations')) db.createObjectStore('locations', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('folders')) db.createObjectStore('folders', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbp;
}

const lsKey = (store) => `hg.store.${store}`;
function lsAll(store) { try { return JSON.parse(localStorage.getItem(lsKey(store)) || '[]'); } catch { return []; } }
function lsWrite(store, arr) { localStorage.setItem(lsKey(store), JSON.stringify(arr)); }

async function all(store) {
  const db = await openDb();
  if (!db) return lsAll(store);
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function put(store, value) {
  const db = await openDb();
  if (!db) { const a = lsAll(store).filter((x) => x.id !== value.id); a.push(value); lsWrite(store, a); return value; }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error);
  });
}

async function del(store, id) {
  const db = await openDb();
  if (!db) { lsWrite(store, lsAll(store).filter((x) => x.id !== id)); return; }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(id);
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => reject(tx.error);
  });
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export const DEFAULT_FOLDERS = [
  { id: 'f-photo', name: 'Photography spots', color: '#f5b84b' },
  { id: 'f-mountains', name: 'Mountains', color: '#7dd3a7' },
  { id: 'f-buildings', name: 'Buildings', color: '#8ab4ff' },
  { id: 'f-hiking', name: 'Hiking', color: '#f08a6b' },
  { id: 'f-landscapes', name: 'Landscapes', color: '#c39bff' },
];

export const Store = {
  async locations() { return (await all('locations')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); },
  async saveLocation(loc) {
    const now = Date.now();
    return put('locations', { createdAt: now, ...loc, id: loc.id || uid(), updatedAt: now });
  },
  async deleteLocation(id) { return del('locations', id); },

  async folders() {
    let f = await all('folders');
    if (!f.length && !localStorage.getItem('hg.foldersSeeded')) {
      for (const d of DEFAULT_FOLDERS) await put('folders', { ...d, createdAt: Date.now() });
      localStorage.setItem('hg.foldersSeeded', '1');
      f = await all('folders');
    }
    return f.sort((a, b) => a.name.localeCompare(b.name));
  },
  async saveFolder(folder) { return put('folders', { createdAt: Date.now(), ...folder, id: folder.id || uid() }); },
  async deleteFolder(id) {
    for (const l of await all('locations')) if (l.folderId === id) await put('locations', { ...l, folderId: null });
    return del('folders', id);
  },

  async exportJSON() {
    return JSON.stringify({ app: 'heliograph', version: 1, exportedAt: new Date().toISOString(), folders: await all('folders'), locations: await all('locations') }, null, 2);
  },
  async importJSON(text) {
    const j = JSON.parse(text);
    if (!j || !Array.isArray(j.locations)) throw new Error('Not a Heliograph export file');
    for (const f of j.folders || []) if (f.id && f.name) await put('folders', f);
    let n = 0;
    for (const l of j.locations) if (l.id && Number.isFinite(l.lat) && Number.isFinite(l.lon)) { await put('locations', l); n++; }
    return n;
  },
};

// ---------------- Settings ----------------
export const DEFAULT_SETTINGS = {
  ionToken: '',
  googleKey: '',
  basemap: 'satellite',        // satellite | dark | light | osm
  terrain: 'auto',             // auto | ion | open | none
  buildings: 'auto',           // auto | osm3d | analysis | none
  photorealistic: false,
  shadowQuality: 'medium',     // low | medium | high
  observerHeight: 1.6,
  buildingAnalysis: true,
  buildingRadius: 400,
  defaultBuildingHeight: 9,
  horizonDistance: 30000,
  weatherLighting: true,
  showClouds: true,
  showRain: true,
  showSunPath: true,
  showDial: true,
  units: 'metric',             // metric | imperial
  playbackSpeed: 10,
};

export function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('hg.settings') || '{}') }; } catch { return { ...DEFAULT_SETTINGS }; }
}
export function saveSettings(s) { try { localStorage.setItem('hg.settings', JSON.stringify(s)); } catch { /* ignore */ } }
