// Shared browser code for both pages: the stop list, calls to SL's open Transport API
// (no key needed, CORS allowed), N/S/E/W direction classification, and the 4 favourites,
// which are kept in this browser's localStorage.
const SL = (() => {
  const API = 'https://transport.integration.sl.se/v1';
  const MODE_ORDER = ['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP', 'FERRY'];
  const norm = s => (s || '').toLowerCase().normalize('NFC').replace(/[^a-zåäöéü0-9]/g, '');

  // ---------- stops (built by build.js) ----------
  let sites = [];            // [{id,name,note,lat,lon,modes,alias}]
  let byName = new Map();    // normalised name -> best site
  let byId = new Map();
  let stopsLoading = null;

  function loadStops() {
    stopsLoading ||= fetch('stops.json')
      .then(r => { if (!r.ok) throw new Error(`Could not load the stop list (HTTP ${r.status})`); return r.json(); })
      .then(rows => {
        sites = rows.map(([id, name, note, lat, lon, modes, alias = []]) => ({ id, name, note, lat, lon, modes, alias }));
        for (const s of sites) {
          byId.set(s.id, s);
          for (const n of [s.name, ...s.alias]) {
            const k = norm(n);
            const cur = byName.get(k);
            // prefer "real" sites over e.g. "ersättningstrafik" variants
            if (!cur || (cur.note && !s.note)) byName.set(k, s);
          }
        }
      })
      .catch(e => { stopsLoading = null; throw e; });   // allow a retry
    return stopsLoading;
  }

  function findSite(name) {
    if (!name) return null;
    const k = norm(name);
    if (byName.has(k)) return byName.get(k);
    // "Mörby centrum via ..." / "Ropsten (T-bana)" etc.
    return byName.get(norm(name.split(/[(,]| via /i)[0])) || null;
  }

  async function search(query) {
    const q = norm(query);
    if (q.length < 2) return [];
    await loadStops();
    return sites
      .filter(s => norm(s.name).includes(q) || s.alias.some(a => norm(a).includes(q)))
      .sort((a, b) => (norm(b.name).startsWith(q) - norm(a.name).startsWith(q)) || a.name.length - b.name.length)
      .slice(0, 20);
  }

  async function availableModes(id) {
    await loadStops();
    return byId.get(id)?.modes || [];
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
  const depCache = new Map(); // id -> {at, data}; short cache so the lines list and departures share calls

  async function rawDepartures(id) {
    const c = depCache.get(id);
    if (c && Date.now() - c.at < 15000) return structuredClone(c.data);
    const r = await fetch(`${API}/sites/${id}/departures?forecast=1200`);
    if (!r.ok) throw new Error(`SL API: HTTP ${r.status}`);
    const data = await r.json();
    depCache.set(id, { at: Date.now(), data });
    return structuredClone(data);
  }

  // Departures for a favourite, filtered by its modes and lines, each with a compass direction.
  async function departures(fav) {
    const [data] = await Promise.all([rawDepartures(fav.id), loadStops().catch(() => {})]);
    const deps = (data.departures || [])
      .filter(d => !fav.modes?.length || fav.modes.includes(d.line?.transport_mode))
      .filter(d => !fav.lines?.length || fav.lines.includes(lineKey(d)))
      .sort((a, b) => (a.expected || a.scheduled).localeCompare(b.expected || b.scheduled));
    const forced = ['NS', 'EW'].includes(fav.axis) ? fav.axis : null;
    const site = byId.get(fav.id);
    const axis = site ? classify(site, deps, forced) : (forced || 'NS');
    return { axis, departures: deps, stop_deviations: data.stop_deviations || [] };
  }

  // Every line that stops at a site on any day of the timetable, from lines.json (built
  // by build.js); missing or failed -> {} so the live departures still fill the list.
  let timetableLoading = null;
  const timetable = () => timetableLoading ||= fetch('lines.json')
    .then(r => r.ok ? r.json() : {})
    .catch(() => ({}));

  // Lines at a stop: all from the timetable, plus any seen in the live departures
  // (in case the timetable file is a few days old): [{key, mode, designation}].
  // Throws only if both sources fail.
  async function lines(id) {
    const [tt, live] = await Promise.all([timetable(), rawDepartures(id).catch(e => e)]);
    const keys = [...(tt[id] || [])];
    if (live instanceof Error) { if (!keys.length) throw live; }
    else for (const d of live.departures || []) if (d.line?.transport_mode && d.line?.designation) keys.push(lineKey(d));
    const found = new Map();
    for (const k of keys) { const [mode, designation] = k.split('|'); found.set(k, { key: k, mode, designation }); }
    const rank = m => MODE_ORDER.indexOf(m);
    return [...found.values()].sort((a, b) =>
      rank(a.mode) - rank(b.mode) || String(a.designation).localeCompare(String(b.designation), 'sv', { numeric: true }));
  }

  // ---------- favourites ----------
  const FAV_KEY = 'favourites';
  const MODE_SET = new Set(MODE_ORDER);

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

  function getFavs() {
    try { return sanitize(JSON.parse(localStorage.getItem(FAV_KEY))) || [null, null, null, null]; }
    catch { return [null, null, null, null]; }
  }

  function saveFavs(favs) {
    const clean = sanitize(favs);
    if (!clean) throw new Error('Need exactly 4 slots');
    localStorage.setItem(FAV_KEY, JSON.stringify(clean));
    return clean;
  }

  return { MODE_ORDER, search, availableModes, departures, lines, getFavs, saveFavs };
})();
