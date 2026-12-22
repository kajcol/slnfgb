// Builds the data files the browser loads:
//
//   public/stops.json  every SL stop with its coordinates and transport modes, for stop
//                      search and N/S/E/W directions. From SL's open Transport API.
//                      Each stop also gets its Trafiklab Realtime API stop id, for the
//                      departures function in api/; that lookup needs the key
//                      TRAFIKLAB_REALTIME_KEY, and without it the ids are kept from the
//                      existing stops.json.
//   public/lines.json  every line that stops at each stop on any day in the timetable,
//                      for the line picker on the admin page. From Trafiklab's GTFS
//                      Regional timetable for SL, which needs an API key: set
//                      TRAFIKLAB_KEY. Without it lines.json is left as it is.
//
//   node build.js
//   TRAFIKLAB_KEY=... TRAFIKLAB_REALTIME_KEY=... node build.js
//
// SL rate-limits its endpoints, and the Trafiklab key allows few downloads a month, so if
// a download fails the committed file is kept as it is.
//
// stops.json row format: [id, name, note, lat, lon, modes, aliases, Trafiklab ids or null]
//                        (Trafiklab ids: comma-separated stop-area ids, e.g. "740020749,740035997")
// lines.json format:     {"<site id>": ["MODE|designation", ...], ...}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Readable } = require('stream');

const API = 'https://transport.integration.sl.se/v1';
const GTFS_URL = 'https://opendata.samtrafiken.se/gtfs/sl/sl.zip?key=';
const REALTIME_API = 'https://realtime-api.trafiklab.se/v1';
const STOPS_OUT = path.join(__dirname, 'public', 'stops.json');
const LINES_OUT = path.join(__dirname, 'public', 'lines.json');
const rel = f => path.relative(__dirname, f);

// Stop-area type -> the transport_mode departures use.
const AREA_MODE = { METROSTN: 'METRO', TRAMSTN: 'TRAM', RAILWSTN: 'TRAIN', BUSTERM: 'BUS', SHIPBER: 'SHIP', FERRYBER: 'FERRY' };
const MODE_ORDER = ['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP', 'FERRY'];

async function get(endpoint) {
  const res = await fetch(`${API}/${endpoint}`);
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
  // gids are 16-digit numbers, too big for a JS number: keep them as strings
  return JSON.parse((await res.text()).replace(/"gid":\s*(\d+)/g, '"gid":"$1"'));
}

const round = n => Math.round(n * 1e5) / 1e5; // ~1 m

function compactStops(sites, stopPoints, trafiklabIds) {
  const areaType = {};
  for (const p of stopPoints) if (p.stop_area) areaType[p.stop_area.id] = p.stop_area.type;
  return sites.filter(s => s.lat && s.lon).map(s => {
    const modes = MODE_ORDER.filter(m => (s.stop_areas || []).some(a => AREA_MODE[areaType[a]] === m));
    return [s.id, s.name, s.note || '', round(s.lat), round(s.lon), modes, s.alias || [], trafiklabIds.get(s.id) ?? null];
  });
}

// ---------- Trafiklab stop ids ----------

// Trafiklab often splits an SL stop by mode ("T-Centralen T-bana", "T-Centralen Spårv",
// "Stockholm Odenplan station"), sometimes with a combined META_STOP ("Odenplan").
// Names are compared without such additions.
const MODE_WORDS = /\s+(t-bana|spårv|station|buss|pendeltåg|tvärbana|båt|brygga|bryggan)$/;
function stopName(s) {
  s = (s || '').toLowerCase().normalize('NFC').replace(/\(.*?\)/g, '').trim();
  for (let i = 0; i < 2; i++) s = s.replace(MODE_WORDS, '').trim();
  s = s.replace(/^stockholms?\s+(?=\S)/, '').replace(/^centralstation$/, 'central');
  return s.replace(/[^a-zåäöéü0-9]/g, '');
}
const metres = (a, b) => Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180));
const TL_MODE = { BOAT: 'SHIP' };

// SL site id -> Trafiklab stop-area ids, comma-separated ("740020749,740035997").
// Each of the site's SL stop areas (named, e.g. T-Centralen's pendeltåg area is
// "Stockholm City") is matched, by the area's own position, to the Trafiklab area of the
// same name within 250 m that serves its mode, else the nearest serving its mode within
// 250 m, else the nearest of the same name. A META_STOP covering all of them
// replaces them (one call instead of several). A site with an unmatched area gets no
// id, so the site uses SL's API for it rather than miss some of its lines.
async function trafiklabIds(key, sites, stopPoints) {
  const res = await fetch(`${REALTIME_API}/stops/list/?key=${encodeURIComponent(key)}`, { headers: { 'Accept-Encoding': 'gzip, deflate' } });
  if (!res.ok) throw new Error(`Trafiklab stop list: HTTP ${res.status}`);
  return matchTrafiklab((await res.json()).stop_groups || [], sites, stopPoints);
}

function matchTrafiklab(stopGroups, sites, stopPoints) {
  const inArea = s => s.lat > 58.6 && s.lat < 60.4 && s.lon > 17 && s.lon < 19.8;   // Stockholm county
  const rail = m => (m === 'TRAM' ? 'TRAIN' : m);                                   // Roslagsbanan etc. differ
  const groups = stopGroups
    .map(g => ({ id: String(g.id), meta: g.area_type === 'META_STOP', name: stopName(g.name),
      modes: new Set((g.transport_modes || []).map(m => rail(TL_MODE[m] || m))),
      stops: (g.stops || []).filter(s => s.lat && s.lon) }))
    .filter(g => g.stops.some(inArea));
  const byName = new Map();
  for (const g of groups.filter(g => !g.meta)) byName.set(g.name, [...(byName.get(g.name) || []), g]);
  const metas = groups.filter(g => g.meta);
  const dist = (p, g) => Math.min(...g.stops.map(s => metres(p, s)));

  // SL stop areas: name, mode and position (their first stop point)
  const areas = new Map();
  for (const p of stopPoints) {
    if (!p.stop_area || areas.has(p.stop_area.id) || !p.lat) continue;
    areas.set(p.stop_area.id, { name: stopName(p.stop_area.name), mode: rail(AREA_MODE[p.stop_area.type]), lat: p.lat, lon: p.lon });
  }
  const areaGroup = new Map();   // SL stop area id -> Trafiklab group, or null
  const plain = groups.filter(g => !g.meta);
  const matchArea = a => {
    const serves = g => g.modes.has(a.mode) || !g.modes.size;
    const named = (byName.get(a.name) || []).map(g => [g, dist(a, g)]).filter(([, d]) => d < 250).sort((x, y) => x[1] - y[1]);
    const namedServing = named.find(([g]) => serves(g));
    if (namedServing) return namedServing[0];
    // named differently (SL's pier "Slussen" is Trafiklab's "Stockholm Slussen kajen",
    // "Kista centrum" is "Kista T-bana"): the nearest serving the mode within 250 m
    let best = null, d = 250;
    for (const g of plain) { if (!serves(g)) continue; const x = dist(a, g); if (x < d) { d = x; best = g; } }
    return best || named[0]?.[0] || null;
  };

  const ids = new Map();
  for (const site of sites) {
    const own = (site.stop_areas || []).map(id => areas.get(id)).filter(Boolean);
    if (!own.length) continue;
    const pick = [];
    let complete = true;
    for (const id of site.stop_areas) {
      const a = areas.get(id);
      if (!a) continue;
      if (!areaGroup.has(id)) areaGroup.set(id, matchArea(a));
      const g = areaGroup.get(id);
      if (!g) { complete = false; break; }
      if (!pick.includes(g)) pick.push(g);
    }
    if (!complete || !pick.length) continue;
    const childIds = new Set(pick.flatMap(g => g.stops.map(s => s.id)));
    const meta = pick.length > 1 && metas.find(m => [...childIds].every(c => m.stops.some(s => s.id === c)) && m.stops.length <= childIds.size + 2);
    const final = meta ? [meta] : pick;
    if (final.length > 8) continue;   // the function takes at most 8
    ids.set(site.id, final.map(g => g.id).join(','));
  }
  return ids;
}

// The ids in the existing stops.json, kept when the lookup can't run.
function previousTrafiklabIds() {
  try { return new Map(JSON.parse(fs.readFileSync(STOPS_OUT, 'utf8')).filter(r => r[7]).map(r => [r[0], r[7]])); }
  catch { return new Map(); }
}

// ---------- GTFS ----------

// The entries of a zip file held in memory: name -> () => readable stream of its contents.
function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('GTFS download is not a zip file');
  let count = buf.readUInt16LE(eocd + 10), at = buf.readUInt32LE(eocd + 16);
  if (at === 0xffffffff || count === 0xffff) {            // zip64
    const loc = buf.readUInt32LE(eocd - 20) === 0x07064b50 ? Number(buf.readBigUInt64LE(eocd - 12)) : -1;
    if (loc < 0 || buf.readUInt32LE(loc) !== 0x06064b50) throw new Error('Unsupported zip file');
    count = Number(buf.readBigUInt64LE(loc + 32));
    at = Number(buf.readBigUInt64LE(loc + 48));
  }
  const entries = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('Broken zip directory');
    const method = buf.readUInt16LE(at + 10);
    let size = buf.readUInt32LE(at + 20), offset = buf.readUInt32LE(at + 42);
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), commentLen = buf.readUInt16LE(at + 32);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    // zip64 sizes and offsets live in an extra field
    for (let e = at + 46 + nameLen, end = e + extraLen; e < end; e += 4 + buf.readUInt16LE(e + 2)) {
      if (buf.readUInt16LE(e) !== 1) continue;
      let p = e + 4;
      if (buf.readUInt32LE(at + 24) === 0xffffffff) p += 8;  // uncompressed size
      if (size === 0xffffffff) { size = Number(buf.readBigUInt64LE(p)); p += 8; }
      if (offset === 0xffffffff) offset = Number(buf.readBigUInt64LE(p));
    }
    entries[name] = () => {
      const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
      const data = Readable.from([buf.subarray(start, start + size)]);
      if (method === 0) return data;
      if (method === 8) return data.pipe(zlib.createInflateRaw());
      throw new Error(`${name}: unsupported zip compression ${method}`);
    };
    at += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function csvLine(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Calls row(fields) for each row of a GTFS file, with fields as {column: value}
// restricted to the columns asked for.
async function eachRow(entries, file, columns, row) {
  if (!entries[file]) throw new Error(`GTFS has no ${file}`);
  const lines = readline.createInterface({ input: entries[file](), crlfDelay: Infinity });
  let idx = null;
  for await (const line of lines) {
    if (!line) continue;
    const f = csvLine(line);
    if (!idx) {
      f[0] = f[0].replace(/^\uFEFF/, '');
      idx = columns.map(c => f.indexOf(c));
      const missing = columns.filter((c, i) => idx[i] < 0);
      if (missing.length) throw new Error(`${file} lacks ${missing.join(', ')}`);
      continue;
    }
    row(Object.fromEntries(columns.map((c, i) => [c, f[idx[i]]])));
  }
}

// GTFS (extended) route_type -> transport_mode, for routes SL's line list doesn't know.
function gtfsMode(type) {
  const t = +type;
  if (t === 1 || t === 401 || t === 402) return 'METRO';
  if (t === 0 || t === 900 || (t > 900 && t < 1000)) return 'TRAM';
  if (t === 2 || (t >= 100 && t < 200)) return 'TRAIN';
  if (t === 4 || t === 1000 || (t > 1000 && t < 1200)) return 'SHIP';
  if (t === 1200) return 'FERRY';
  if (t === 3 || (t >= 200 && t < 300) || (t >= 700 && t < 800)) return 'BUS';
  return null;
}

async function buildLines(key, sites, stopPoints) {
  // GTFS stop ids are SL stop-point gids; stop point -> stop area -> sites (a stop area
  // can belong to several sites, e.g. T-Centralen's platforms also to Stockholm City).
  const areaSites = new Map();
  for (const s of sites) for (const a of s.stop_areas || []) {
    if (!areaSites.has(a)) areaSites.set(a, []);
    areaSites.get(a).push(s.id);
  }
  const pointSites = new Map();
  for (const p of stopPoints) {
    const ids = p.stop_area && areaSites.get(p.stop_area.id);
    if (ids) pointSites.set(String(p.gid), ids);
  }

  // GTFS route ids are SL line gids; the line list gives the mode departures use.
  // Lines from both of SL's transport authorities.
  const slLines = new Map();
  for (const auth of [1, 8]) {
    try {
      for (const group of Object.values(await get(`lines?transport_authority_id=${auth}`)))
        for (const l of group) slLines.set(String(l.gid), `${l.transport_mode}|${l.designation}`);
    } catch (e) { console.warn(`${e.message} – using GTFS route types for those lines`); }
  }

  console.log('Downloading the SL timetable from Trafiklab…');
  const res = await fetch(GTFS_URL + encodeURIComponent(key));
  if (!res.ok) throw new Error(`GTFS download: HTTP ${res.status}`);
  const entries = unzip(Buffer.from(await res.arrayBuffer()));

  const routeLine = new Map();   // route_id -> "MODE|designation"
  let unknownRoutes = 0;
  await eachRow(entries, 'routes.txt', ['route_id', 'route_short_name', 'route_type'], r => {
    let line = slLines.get(r.route_id);
    // the mode comes from SL's line list, but the name from the timetable: SL's list calls
    // e.g. 818C just "818", while departures (SL's and Trafiklab's) say "818C"
    if (line && r.route_short_name) line = `${line.split('|')[0]}|${r.route_short_name}`;
    if (!line) {
      // variants such as "<gid of 27>-27S" take the mode of their line
      const mode = slLines.get(r.route_id.split('-')[0])?.split('|')[0] || gtfsMode(r.route_type);
      if (mode && r.route_short_name) line = `${mode}|${r.route_short_name}`;
      unknownRoutes++;
    }
    if (line && MODE_ORDER.includes(line.split('|')[0])) routeLine.set(r.route_id, line);   // not e.g. TAXI
  });
  const tripLine = new Map();
  await eachRow(entries, 'trips.txt', ['trip_id', 'route_id'], t => {
    const line = routeLine.get(t.route_id);
    if (line) tripLine.set(t.trip_id, line);
  });

  const bySite = new Map();      // site id -> Set of lines
  const unmatched = new Set();
  await eachRow(entries, 'stop_times.txt', ['trip_id', 'stop_id'], st => {
    const line = tripLine.get(st.trip_id);
    if (!line) return;
    const ids = pointSites.get(st.stop_id);
    if (!ids) { unmatched.add(st.stop_id); return; }
    for (const site of ids) {
      let set = bySite.get(site);
      if (!set) bySite.set(site, set = new Set());
      set.add(line);
    }
  });
  if (unknownRoutes) console.warn(`${unknownRoutes} GTFS routes not in SL's line list (mode taken from route_type)`);
  if (unmatched.size) console.warn(`${unmatched.size} GTFS stops not matched to an SL stop`);

  const rank = l => MODE_ORDER.indexOf(l.split('|')[0]);
  const out = {};
  for (const [site, set] of [...bySite].sort((a, b) => a[0] - b[0]))
    out[site] = [...set].sort((a, b) => rank(a) - rank(b) || a.split('|')[1].localeCompare(b.split('|')[1], 'sv', { numeric: true }));
  return out;
}

// ---------- main ----------

async function main() {
  let sites, stopPoints;
  try {
    [sites, stopPoints] = [await get('sites?expand=true'), await get('stop-points')];
  } catch (e) {
    if (!fs.existsSync(STOPS_OUT)) throw e;
    console.warn(`${e.message} – keeping the existing ${rel(STOPS_OUT)} and ${rel(LINES_OUT)}`);
    return;
  }

  let tlIds;
  const realtimeKey = process.env.TRAFIKLAB_REALTIME_KEY;
  try {
    if (!realtimeKey) throw new Error('TRAFIKLAB_REALTIME_KEY not set');
    tlIds = await trafiklabIds(realtimeKey, sites, stopPoints);
    console.log(`Matched ${tlIds.size} of ${sites.length} stops to Trafiklab stop ids`);
  } catch (e) {
    tlIds = previousTrafiklabIds();
    console.warn(`${e.message} – keeping the ${tlIds.size} Trafiklab stop ids in ${rel(STOPS_OUT)}`);
  }
  const rows = compactStops(sites, stopPoints, tlIds);
  if (rows.length < 1000) throw new Error(`Only ${rows.length} stops from SL – refusing to overwrite`);
  fs.writeFileSync(STOPS_OUT, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  console.log(`Wrote ${rows.length} stops to ${rel(STOPS_OUT)}`);

  const key = process.env.TRAFIKLAB_KEY;
  if (!key) { console.log(`TRAFIKLAB_KEY not set – keeping the existing ${rel(LINES_OUT)}`); return; }
  let lines;
  try {
    lines = await buildLines(key, sites, stopPoints);
  } catch (e) {
    if (!fs.existsSync(LINES_OUT)) throw e;
    console.warn(`${e.message} – keeping the existing ${rel(LINES_OUT)}`);
    return;
  }
  const n = Object.keys(lines).length;
  if (n < 1000) throw new Error(`Lines for only ${n} stops – refusing to overwrite`);
  fs.writeFileSync(LINES_OUT, '{\n' + Object.entries(lines).map(([s, l]) => `${JSON.stringify(s)}:${JSON.stringify(l)}`).join(',\n') + '\n}\n');
  console.log(`Wrote lines for ${n} stops to ${rel(LINES_OUT)}`);
}

const hideKeys = s => [process.env.TRAFIKLAB_KEY, process.env.TRAFIKLAB_REALTIME_KEY].filter(Boolean).reduce((t, k) => t.replaceAll(k, '***'), s);
if (require.main === module) main().catch(e => { console.error(hideKeys(e.message)); process.exit(1); });
module.exports = { matchTrafiklab, stopName };
