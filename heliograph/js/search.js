// @ts-check
/**
 * Location search: coordinates (decimal / DMS / map URLs), Photon (type-ahead,
 * OSM-based, komoot) and Nominatim (OSM full search on submit).
 */

const PHOTON = 'https://photon.komoot.io/api/';
const PHOTON_REVERSE = 'https://photon.komoot.io/reverse';
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';

function dmsToDeg(deg, min, sec, hemi) {
  let v = Math.abs(parseFloat(deg)) + (parseFloat(min || '0') / 60) + (parseFloat(sec || '0') / 3600);
  if (String(deg).trim().startsWith('-')) v = -v;
  if (hemi && /[SWsw]/.test(hemi)) v = -Math.abs(v);
  return v;
}

/** Parse coordinates typed by the user. Returns {lat, lon} or null. */
export function parseCoordinates(input) {
  const q = input.trim();
  // Map URLs: ...@47.49,19.04,... or ?q=47.49,19.04 or #lat=..&lon=..
  let m = q.match(/@(-?\d+\.\d+),\s*(-?\d+\.\d+)/) || q.match(/[?&](?:q|ll|query)=(-?\d+\.?\d*)(?:,|%2C)\s*(-?\d+\.?\d*)/i);
  if (m) return valid(+m[1], +m[2]);
  // Decimal with optional hemisphere letters: "47.5 N, 19.04 E", "N47.5 E19.04", "47.5, 19.04"
  const dec = /^([NS])?\s*(-?\d+(?:\.\d+)?)\s*°?\s*([NS])?[\s,;/]+([EW])?\s*(-?\d+(?:\.\d+)?)\s*°?\s*([EW])?$/i;
  m = q.match(dec);
  if (m) {
    let lat = +m[2], lon = +m[5];
    if (/s/i.test(m[1] || m[3] || '')) lat = -Math.abs(lat);
    if (/w/i.test(m[4] || m[6] || '')) lon = -Math.abs(lon);
    return valid(lat, lon);
  }
  // DMS: 47°29'52.4"N 19°02'25.3"E   (also with spaces / unicode primes)
  const norm = q.replace(/[′’]/g, "'").replace(/[″”]/g, '"').replace(/''/g, '"');
  const dms = /(-?\d+(?:\.\d+)?)\s*[°d:\s]\s*(\d+(?:\.\d+)?)?\s*['m:]?\s*(\d+(?:\.\d+)?)?\s*"?\s*([NSEW])/gi;
  const parts = [...norm.matchAll(dms)];
  if (parts.length === 2) {
    const a = parts.map((p) => ({ v: dmsToDeg(p[1], p[2], p[3], p[4]), h: p[4].toUpperCase() }));
    const latP = a.find((x) => x.h === 'N' || x.h === 'S'), lonP = a.find((x) => x.h === 'E' || x.h === 'W');
    if (latP && lonP) return valid(latP.v, lonP.v);
  }
  return null;
}

function valid(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

const TYPE_LABELS = {
  peak: 'Mountain peak', volcano: 'Volcano', ridge: 'Ridge', saddle: 'Mountain pass', cliff: 'Cliff', valley: 'Valley', glacier: 'Glacier',
  water: 'Water', lake: 'Lake', bay: 'Bay', beach: 'Beach', island: 'Island', wood: 'Forest', forest: 'Forest',
  city: 'City', town: 'Town', village: 'Village', hamlet: 'Hamlet', suburb: 'District', house: 'Address', street: 'Street',
  attraction: 'Attraction', viewpoint: 'Viewpoint', museum: 'Museum', castle: 'Castle', monument: 'Monument', building: 'Building',
  park: 'Park', country: 'Country', state: 'Region', county: 'County',
};

export function labelForType(key, value) {
  return TYPE_LABELS[value] || TYPE_LABELS[key] || (value ? value.replace(/_/g, ' ') : 'Place');
}

/** Type-ahead suggestions (Photon). */
export async function photonSearch(q, bias, signal) {
  const p = new URLSearchParams({ q, limit: '8' });
  const lang = (navigator.language || 'en').slice(0, 2);
  if (['en', 'de', 'fr', 'it'].includes(lang)) p.set('lang', lang);
  if (bias) { p.set('lat', bias.lat.toFixed(3)); p.set('lon', bias.lon.toFixed(3)); }
  const res = await fetch(`${PHOTON}?${p}`, { signal });
  if (!res.ok) throw new Error('Search failed');
  const j = await res.json();
  return (j.features || []).map((f) => {
    const pr = f.properties || {};
    const [lon, lat] = f.geometry.coordinates;
    const detail = [pr.street && `${pr.street} ${pr.housenumber || ''}`.trim(), pr.city || pr.town || pr.village, pr.state, pr.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i && v !== pr.name).join(', ');
    return {
      name: pr.name || [pr.street, pr.housenumber].filter(Boolean).join(' ') || pr.city || 'Unnamed place',
      detail, lat, lon,
      type: labelForType(pr.osm_key, pr.osm_value),
      elevation: pr.ele ? parseFloat(pr.ele) : null,
      extent: pr.extent || null, // [west, north, east, south]
      source: 'photon',
    };
  });
}

/** Full search (Nominatim, max 1 request/second per usage policy). */
let lastNominatim = 0;
export async function nominatimSearch(q, signal) {
  const wait = 1100 - (Date.now() - lastNominatim);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastNominatim = Date.now();
  const p = new URLSearchParams({ q, format: 'jsonv2', limit: '8', extratags: '1', 'accept-language': navigator.language || 'en' });
  const res = await fetch(`${NOMINATIM}?${p}`, { signal });
  if (!res.ok) throw new Error('Search failed');
  const j = await res.json();
  return j.map((r) => {
    const [name, ...rest] = String(r.display_name).split(', ');
    const bb = r.boundingbox?.map(Number); // [south, north, west, east]
    return {
      name: r.name || name, detail: rest.slice(0, 3).join(', '), lat: +r.lat, lon: +r.lon,
      type: labelForType(r.category, r.type),
      elevation: r.extratags?.ele ? parseFloat(r.extratags.ele) : null,
      extent: bb ? [bb[2], bb[1], bb[3], bb[0]] : null,
      source: 'nominatim',
    };
  });
}

/** Reverse geocode a point to a short place name. */
export async function reverseName(lat, lon, signal) {
  try {
    const res = await fetch(`${PHOTON_REVERSE}?lat=${lat}&lon=${lon}&limit=1`, { signal });
    if (!res.ok) return null;
    const j = await res.json();
    const pr = j.features?.[0]?.properties;
    if (!pr) return null;
    const main = pr.name || [pr.street, pr.housenumber].filter(Boolean).join(' ');
    const place = pr.city || pr.town || pr.village || pr.county || pr.state;
    return [main, place, pr.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).slice(0, 3).join(', ');
  } catch { return null; }
}
