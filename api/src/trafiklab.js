// Departures from the Trafiklab Realtime API, cached per stop and converted to the
// shape the site already uses for SL's Transport API, so the page needs no changes.
//
// One SL stop can be several Trafiklab stop areas (T-Centralen: T-bana, Spårv, City
// station…), so a request names up to 8 ids, comma-separated; their departures are
// merged.
//
// Trafiklab caches departure lists for 60 s, so asking more often gains nothing. The
// free (Bronze) key allows 25 calls a minute and 100 000 a month. Calls beyond
// maxPerMinute or maxPerDay are refused here (stale data is served when there is
// some, else 503 and the site falls back to SL's API), so the key can't be used up.
// The limits count per running instance.

const API = 'https://realtime-api.trafiklab.se/v1';
const STOP_ID = /^\d{6,12}$/;   // Trafiklab stop-area ids, e.g. 740020749
const MAX_IDS = 8;

// Trafiklab transport_mode -> SL's transport_mode, which the site's line filters use.
function mode(route) {
  switch (route.transport_mode) {
    case 'METRO': case 'TRAIN': case 'TRAM': case 'BUS': case 'TAXI': return route.transport_mode;
    case 'BOAT': return route.transport_mode_code === 1200 ? 'FERRY' : 'SHIP';
    default: return route.transport_mode || null;
  }
}

function convert(d) {
  const route = d.route || {};
  const transport_mode = mode(route);
  const designation = route.designation ?? route.name ?? '';
  const platform = d.realtime_platform || d.scheduled_platform;
  return {
    line: { id: `${transport_mode}|${designation}`, designation, transport_mode },
    journey: { id: d.trip?.trip_id ?? null },
    destination: route.direction || route.destination?.name || '',
    direction_code: route.destination?.id ?? null,
    scheduled: d.scheduled,
    expected: d.realtime || d.scheduled,
    state: d.canceled === true || d.canceled === 'true' ? 'CANCELLED' : (d.is_realtime ? 'EXPECTED' : 'NOTEXPECTED'),
    stop_point: { designation: platform?.designation || '' },
    deviations: (d.alerts || []).map(a => ({ message: a.title || a.text || '', importance_level: 5 })).filter(a => a.message),
  };
}

// Returns get("id" or "id,id,…") -> {status, body, headers}.
function createDepartures({ key, fetch = globalThis.fetch, now = Date.now, ttlMs = 60000,
  maxPerMinute = 20, maxPerDay = 3000, staleMs = 15 * 60000 } = {}) {
  const cache = new Map();     // stop id -> {at, departures}
  const inflight = new Map();  // stop id -> promise, so simultaneous requests share one call
  let minute = [];             // times of upstream calls in the last minute
  let day = { date: '', count: 0 };

  const reply = (status, body, maxAge) => ({
    status, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
  });

  function allowCall() {
    const t = now(), date = new Date(t).toISOString().slice(0, 10);
    if (day.date !== date) day = { date, count: 0 };
    minute = minute.filter(x => t - x < 60000);
    if (minute.length >= maxPerMinute || day.count >= maxPerDay) return false;
    minute.push(t); day.count++;
    return true;
  }

  async function upstream(id) {
    const res = await fetch(`${API}/departures/${id}?key=${encodeURIComponent(key)}`, { headers: { 'Accept-Encoding': 'gzip, deflate' } });
    if (!res.ok) throw new Error(`Trafiklab: HTTP ${res.status}`);
    const data = await res.json();
    const entry = { at: now(), departures: (data.departures || []).map(convert) };
    cache.set(id, entry);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);   // the oldest
    return entry;
  }

  // One stop area: {departures, fresh} from cache or Trafiklab, or {error, status}.
  async function one(id) {
    const hit = cache.get(id);
    const age = hit ? now() - hit.at : Infinity;
    if (age < ttlMs) return { departures: hit.departures, at: hit.at };
    const stale = () => (age < staleMs ? { departures: hit.departures, at: hit.at, stale: true } : null);
    if (!inflight.has(id)) {
      if (!allowCall()) return stale() || { error: 'Busy, try again shortly', status: 503 };
      inflight.set(id, upstream(id).finally(() => inflight.delete(id)));
    }
    try {
      const e = await inflight.get(id);
      return { departures: e.departures, at: e.at };
    } catch (e) {
      return stale() || { error: e.message, status: 502 };
    }
  }

  return async function get(param) {
    if (!key) return reply(503, { error: 'Not configured' });
    const ids = [...new Set(String(param).split(','))];
    if (!ids.length || ids.length > MAX_IDS || !ids.every(id => STOP_ID.test(id))) return reply(400, { error: 'Bad stop id' });

    const parts = await Promise.all(ids.map(one));
    const ok = parts.filter(p => p.departures);
    if (!ok.length) return reply(parts[0].status, { error: parts[0].error });
    const seen = new Set();
    const departures = ok.flatMap(p => p.departures)
      .filter(d => { const k = `${d.journey.id}|${d.scheduled}|${d.line.id}`; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => (a.expected || a.scheduled).localeCompare(b.expected || b.scheduled));
    const oldest = Math.min(...ok.map(p => p.at));
    const body = { source: 'trafiklab', departures };
    if (ok.some(p => p.stale)) body.stale = true;
    if (ok.length < parts.length) body.partial = true;
    return reply(200, body, body.stale || body.partial ? 15 : Math.max(1, Math.ceil((ttlMs - (now() - oldest)) / 1000)));
  };
}

// CORS for the browser pages allowed to call the function: ALLOWED_ORIGINS is a
// comma-separated list of origins, e.g. "https://example.se,http://localhost:8080".
function corsHeaders(origin, allowed = process.env.ALLOWED_ORIGINS || '') {
  const list = allowed.split(',').map(s => s.trim()).filter(Boolean);
  if (!origin || !list.includes(origin)) return {};
  return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
}

module.exports = { createDepartures, corsHeaders, convert };
