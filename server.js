// SL Departures – tiny zero-dependency server.
// Serves the static UI, stores the 4 favourites in favourites.json and proxies
// SL's open Transport API (no API key needed), adding a compass direction
// (N/S/E/W) to every departure.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const API = 'https://transport.integration.sl.se/v1';
const PUBLIC = path.join(__dirname, 'public');
const LEGACY_FAV_FILE = path.join(__dirname, 'favourites.json'); // pre-cookie storage, read once to seed the cookie
const COOKIE = 'sl_favs';
const COOKIE_MAX_AGE = 400 * 24 * 3600; // 400 days, the longest browsers allow
const SITES_CACHE = path.join(__dirname, 'sites-cache.json');
const AREAS_CACHE = path.join(__dirname, 'stop-areas-cache.json');

// ---------- sites (all SL stops/stations, with coordinates) ----------
let sites = [];            // [{id,name,note,lat,lon,alias}]
let byName = new Map();    // normalised name -> best site
let byId = new Map();
let sitesLoadedAt = 0;

const norm = s => (s || '').toLowerCase().normalize('NFC').replace(/[^a-zåäöéü0-9]/g, '');

// Fetch a reference list from SL, falling back to a disk cache (SL rate-limits these).
async function fetchCached(endpoint, file, shrink) {
  try {
    const res = await fetch(`${API}/${endpoint}`);
    if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
    const data = shrink(await res.json());
    fs.writeFileSync(file, JSON.stringify(data));
    return data;
  } catch (e) {
    if (!fs.existsSync(file)) throw e;
    console.warn(`${e.message} – using ${path.basename(file)}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
}

// Stop-area type -> the transport_mode departures use.
const AREA_MODE = { METROSTN: 'METRO', TRAMSTN: 'TRAM', RAILWSTN: 'TRAIN', BUSTERM: 'BUS', SHIPBER: 'SHIP', FERRYBER: 'FERRY' };
const MODE_ORDER = ['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP', 'FERRY'];

async function loadSites() {
  if (sites.length && Date.now() - sitesLoadedAt < 24 * 3600e3) return;
  const data = await fetchCached('sites?expand=true', SITES_CACHE, d => d);
  const areaType = await fetchCached('stop-points', AREAS_CACHE, d => {
    const m = {}; for (const p of d) if (p.stop_area) m[p.stop_area.id] = p.stop_area.type; return m;
  });
  sites = data.filter(s => s.lat && s.lon).map(s => ({
    id: s.id, name: s.name, note: s.note || '', lat: s.lat, lon: s.lon,
    alias: s.alias || [], abbreviation: s.abbreviation || '',
    modes: MODE_ORDER.filter(m => (s.stop_areas || []).some(a => AREA_MODE[areaType[a]] === m)),
  }));
  byName = new Map(); byId = new Map();
  for (const s of sites) {
    byId.set(s.id, s);
    for (const n of [s.name, ...s.alias]) {
      const k = norm(n);
      const cur = byName.get(k);
      // prefer "real" sites over e.g. "ersättningstrafik" variants
      if (!cur || (cur.note && !s.note)) byName.set(k, s);
    }
  }
  sitesLoadedAt = Date.now();
  console.log(`Loaded ${sites.length} sites`);
}

function findSite(name) {
  if (!name) return null;
  const k = norm(name);
  if (byName.has(k)) return byName.get(k);
  // "Mörby centrum via ..." / "Ropsten (T-bana)" etc.
  const stripped = norm(name.split(/[(,]| via /i)[0]);
  return byName.get(stripped) || null;
}

// ---------- direction classification ----------
// For each departure: vector from this station to its destination.
// Station axis = dominant axis over all departures (N/S or E/W).
function classify(site, departures, forcedAxis) {
  const cosLat = Math.cos(site.lat * Math.PI / 180);
  const vec = d => {
    const t = findSite(d.destination) || findSite(d.direction);
    if (!t || t.id === site.id) return null;
    const dx = (t.lon - site.lon) * cosLat, dy = t.lat - site.lat;
    if (Math.hypot(dx, dy) < 0.002) return null; // destination ~ here
    return { dx, dy };
  };
  const vecs = departures.map(vec);

  // Fill gaps using other departures of the same line + direction_code.
  const groups = new Map();
  departures.forEach((d, i) => {
    if (!vecs[i]) return;
    const k = `${d.line?.id}|${d.direction_code}`;
    const g = groups.get(k) || { dx: 0, dy: 0 };
    g.dx += vecs[i].dx; g.dy += vecs[i].dy; groups.set(k, g);
  });
  departures.forEach((d, i) => {
    if (!vecs[i]) vecs[i] = groups.get(`${d.line?.id}|${d.direction_code}`) || null;
  });

  // Rail (metro/train/tram) decides the axis at mixed stations; buses count less.
  let sx = 0, sy = 0;
  vecs.forEach((v, i) => {
    if (!v) return;
    const w = departures[i].line?.transport_mode === 'BUS' ? 1 : 10;
    const l = Math.hypot(v.dx, v.dy) || 1;
    sx += w * Math.abs(v.dx) / l; sy += w * Math.abs(v.dy) / l;
  });
  const axis = forcedAxis || (sx > sy ? 'EW' : 'NS');

  departures.forEach((d, i) => {
    const v = vecs[i];
    d.compass = !v ? null : axis === 'NS' ? (v.dy >= 0 ? 'N' : 'S') : (v.dx >= 0 ? 'E' : 'W');
  });
  return axis;
}

// ---------- departures ----------
// forecast=1200 (SL's max) returns all near departures plus the next few of rarer lines.
const lineKey = d => `${d.line?.transport_mode}|${d.line?.designation}`;
const depCache = new Map(); // id -> {at, data}; short cache so several tabs/devices share calls
async function departuresFor(id) {
  const c = depCache.get(id);
  if (c && Date.now() - c.at < 15000) return structuredClone(c.data);
  const r = await fetch(`${API}/sites/${id}/departures?forecast=1200`);
  if (!r.ok) throw Object.assign(new Error(`SL API: HTTP ${r.status}`), { status: 502 });
  const data = await r.json();
  depCache.set(id, { at: Date.now(), data });
  return structuredClone(data);
}

// ---------- favourites ----------
// Favourites live in a cookie in each browser, so the server keeps no state.
// Compact form: [id, name, note, axis, modes, lines] per slot, JSON, base64url.
const EMPTY = [null, null, null, null];
const MODE_SET = new Set(['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP', 'FERRY']);

function sanitize(favs) {
  if (!Array.isArray(favs) || favs.length !== 4) return null;
  return favs.map(f => f && Number.isInteger(f.id) ? {
    id: f.id, name: String(f.name || '').slice(0, 80), note: String(f.note || '').slice(0, 80),
    axis: ['NS', 'EW'].includes(f.axis) ? f.axis : 'auto',
    modes: Array.isArray(f.modes) ? MODE_ORDER.filter(m => f.modes.includes(m)) : [],        // empty = all
    lines: Array.isArray(f.lines) ? f.lines.filter(l => typeof l === 'string' && /^[A-Z]+\|[^,|]{1,20}$/.test(l)
      && MODE_SET.has(l.split('|')[0])).slice(0, 200) : [],                                 // "MODE|designation"; empty = all
  } : null);
}

const encodeFavs = favs => Buffer.from(JSON.stringify(
  favs.map(f => f && [f.id, f.name, f.note, f.axis, f.modes, f.lines]))).toString('base64url');

function decodeFavs(value) {
  try {
    const raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return sanitize(raw.map(f => f && { id: f[0], name: f[1], note: f[2], axis: f[3], modes: f[4], lines: f[5] }));
  } catch { return null; }
}

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

function favCookie(req, favs) {
  const https = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  return `${COOKIE}=${encodeFavs(favs)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax; HttpOnly${https ? '; Secure' : ''}`;
}

function readLegacyFavs() {
  try { return sanitize(JSON.parse(fs.readFileSync(LEGACY_FAV_FILE, 'utf8'))); } catch { return null; }
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise((ok, fail) => { let b = ''; req.on('data', c => b += c); req.on('end', () => ok(b)); req.on('error', fail); });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/search') {
      await loadSites();
      const q = norm(url.searchParams.get('q'));
      if (q.length < 2) return json(res, 200, []);
      const hits = sites
        .filter(s => norm(s.name).includes(q) || s.alias.some(a => norm(a).includes(q)))
        .sort((a, b) => (norm(b.name).startsWith(q) - norm(a.name).startsWith(q)) || a.name.length - b.name.length)
        .slice(0, 20)
        .map(({ id, name, note, modes }) => ({ id, name, note, modes }));
      return json(res, 200, hits);
    }

    if (url.pathname === '/api/favourites') {
      if (req.method === 'GET') {
        await loadSites().catch(() => {});
        const cookie = getCookie(req, COOKIE);
        let favs = cookie && decodeFavs(cookie);
        if (!favs) {
          // No cookie yet: carry over the old shared favourites.json once, if there is one.
          favs = readLegacyFavs() || EMPTY;
          if (favs !== EMPTY) res.setHeader('Set-Cookie', favCookie(req, favs));
        }
        return json(res, 200, favs.map(f => f && { ...f, available: byId.get(f.id)?.modes || [] }));
      }
      if (req.method === 'PUT') {
        const body = await readBody(req);
        if (body.length > 20000) return json(res, 413, { error: 'Too large' });
        const clean = sanitize(JSON.parse(body));
        if (!clean) return json(res, 400, { error: 'Need exactly 4 slots' });
        const cookie = favCookie(req, clean);
        if (cookie.length > 4000) return json(res, 413, { error: 'Too many lines selected to fit in a cookie – pick fewer lines' });
        res.setHeader('Set-Cookie', cookie);
        return json(res, 200, clean);
      }
    }

    const lm = url.pathname.match(/^\/api\/lines\/(\d+)$/);
    if (lm) {
      const data = await departuresFor(Number(lm[1]));
      const lines = new Map();
      for (const d of data.departures || []) lines.set(lineKey(d), { key: lineKey(d), mode: d.line?.transport_mode, designation: d.line?.designation });
      const rank = m => MODE_ORDER.indexOf(m);
      return json(res, 200, [...lines.values()].sort((a, b) =>
        rank(a.mode) - rank(b.mode) || String(a.designation).localeCompare(String(b.designation), 'sv', { numeric: true })));
    }

    const m = url.pathname.match(/^\/api\/departures\/(\d+)$/);
    if (m) {
      await loadSites();
      const id = Number(m[1]);
      const site = byId.get(id);
      const data = await departuresFor(id);
      const wanted = (url.searchParams.get('modes') || '').split(',').filter(Boolean);
      const wantedLines = (url.searchParams.get('lines') || '').split(',').filter(Boolean);
      const deps = (data.departures || [])
        .filter(d => !wanted.length || wanted.includes(d.line?.transport_mode))
        .filter(d => !wantedLines.length || wantedLines.includes(lineKey(d)))
        .sort((a, b) => (a.expected || a.scheduled).localeCompare(b.expected || b.scheduled));
      const forced = ['NS', 'EW'].includes(url.searchParams.get('axis')) ? url.searchParams.get('axis') : null;
      const axis = site ? classify(site, deps, forced) : (forced || 'NS');
      return json(res, 200, { axis, departures: deps, stop_deviations: data.stop_deviations || [] });
    }

    // static files
    let file = url.pathname === '/' ? '/index.html' : url.pathname === '/admin' ? '/admin.html' : url.pathname;
    file = path.normalize(path.join(PUBLIC, file));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    console.error(e);
    json(res, e.status || 500, { error: e.message });
  }
}).listen(PORT, () => {
  console.log(`SL departures on http://localhost:${PORT}  (admin: /admin)`);
  loadSites().catch(e => console.error('Could not preload sites:', e.message));
});
