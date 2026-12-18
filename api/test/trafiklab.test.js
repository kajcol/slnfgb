const test = require('node:test');
const assert = require('node:assert');
const { createDepartures, corsHeaders } = require('../src/trafiklab');

const sample = {
  timestamp: '2026-12-18T22:00:00',
  departures: [
    { scheduled: '2026-12-18T22:05:00', realtime: '2026-12-18T22:07:00', delay: 120, canceled: false, is_realtime: true,
      route: { name: 'Gröna linjen', designation: '17', transport_mode: 'METRO', transport_mode_code: 401, direction: 'Åkeshov', destination: { id: '740021665', name: 'Åkeshov' } },
      scheduled_platform: { id: '1', designation: '3' }, realtime_platform: null,
      alerts: [{ type: 'OTHER_CAUSE', title: 'Hissen ur funktion', text: '…' }] },
    { scheduled: '2026-12-18T22:10:00', realtime: '2026-12-18T22:10:00', canceled: true, is_realtime: false,
      route: { name: 'Pendelbåt', designation: '80', transport_mode: 'BOAT', transport_mode_code: 1000, direction: 'Saltsjöqvarn' }, alerts: [] },
  ],
};

function fake(status = 200) {
  const f = async url => { f.calls.push(url); return { ok: status === 200, status, json: async () => sample }; };
  f.calls = [];
  return f;
}

test('converts Trafiklab departures to the SL shape', async () => {
  const get = createDepartures({ key: 'k', fetch: fake() });
  const r = await get('740020749');
  assert.equal(r.status, 200);
  const [a, b] = JSON.parse(r.body).departures;
  assert.deepEqual(a.line, { id: 'METRO|17', designation: '17', transport_mode: 'METRO' });
  assert.equal(a.destination, 'Åkeshov');
  assert.equal(a.expected, '2026-12-18T22:07:00');
  assert.equal(a.stop_point.designation, '3');
  assert.equal(a.deviations[0].message, 'Hissen ur funktion');
  assert.equal(b.line.transport_mode, 'SHIP');
  assert.equal(b.state, 'CANCELLED');
});

test('caches per stop, shares simultaneous calls, and keeps the key out of replies', async () => {
  let t = 0;
  const f = fake();
  const get = createDepartures({ key: 'secret', fetch: f, now: () => t });
  await Promise.all([get('740020749'), get('740020749')]);
  assert.equal(f.calls.length, 1);
  t = 59000; await get('740020749'); assert.equal(f.calls.length, 1);
  t = 61000; const r = await get('740020749'); assert.equal(f.calls.length, 2);
  assert.ok(!r.body.includes('secret'));
});

test('caps upstream calls per minute, serving stale data when it can', async () => {
  let t = 0;
  const f = fake();
  const get = createDepartures({ key: 'k', fetch: f, now: () => t, maxPerMinute: 2 });
  await get('740000001'); await get('740000002');
  assert.equal((await get('740000003')).status, 503);      // over the cap, nothing cached
  t = 61000;                                               // cache expired, cap reset
  await get('740000001'); await get('740000002');
  const r = await get('740000001');                        // cached
  assert.equal(r.status, 200);
  t = 125000; await get('740000003'); await get('740000004');
  const s = await get('740000001');                        // expired, over cap -> stale
  assert.equal(s.status, 200); assert.equal(JSON.parse(s.body).stale, true);
  assert.equal(f.calls.length, 6);
});

test('Trafiklab errors serve stale data, else 502', async () => {
  let t = 0, status = 200;
  const f = async () => ({ ok: status === 200, status, json: async () => sample });
  const get = createDepartures({ key: 'k', fetch: f, now: () => t });
  await get('740020749');
  status = 429; t = 70000;
  assert.equal(JSON.parse((await get('740020749')).body).stale, true);
  assert.equal((await get('740099999')).status, 502);
});

test('rejects bad ids and a missing key', async () => {
  assert.equal((await createDepartures({ key: 'k', fetch: fake() })('../x')).status, 400);
  assert.equal((await createDepartures({ key: '', fetch: fake() })('740020749')).status, 503);
});

test('CORS only for listed origins', () => {
  assert.equal(corsHeaders('https://a.se', 'https://a.se, http://localhost:8080')['Access-Control-Allow-Origin'], 'https://a.se');
  assert.deepEqual(corsHeaders('https://evil.example', 'https://a.se'), {});
  assert.deepEqual(corsHeaders(undefined, 'https://a.se'), {});
});

test('merges several stop areas in time order', async () => {
  const byStop = {
    '740000001': { departures: [{ scheduled: '2026-12-18T22:09:00', trip: { trip_id: 'a' }, route: { designation: '17', transport_mode: 'METRO' } }] },
    '740000002': { departures: [{ scheduled: '2026-12-18T22:03:00', trip: { trip_id: 'b' }, route: { designation: '7', transport_mode: 'TRAM' } }] },
  };
  const f = async url => ({ ok: true, status: 200, json: async () => byStop[url.match(/departures\/(\d+)/)[1]] });
  const r = await createDepartures({ key: 'k', fetch: f })('740000001,740000002');
  assert.deepEqual(JSON.parse(r.body).departures.map(d => d.line.designation), ['7', '17']);
  assert.equal((await createDepartures({ key: 'k', fetch: f })(Array(9).fill(0).map((_, i) => 740000001 + i).join(','))).status, 400);
});

test('partial results when one stop area fails', async () => {
  const f = async url => (url.includes('740000002') ? { ok: false, status: 500 } : { ok: true, status: 200, json: async () => sample });
  const body = JSON.parse((await createDepartures({ key: 'k', fetch: f })('740000001,740000002')).body);
  assert.equal(body.partial, true);
  assert.equal(body.departures.length, 2);
});

test('daily cap', async () => {
  let t = Date.UTC(2026, 11, 18, 10);
  const f = fake();
  const get = createDepartures({ key: 'k', fetch: f, now: () => t, maxPerDay: 2 });
  await get('740000001'); t += 61000; await get('740000001'); t += 61000;
  assert.equal(JSON.parse((await get('740000001')).body).stale, true);   // capped: stale
  assert.equal((await get('740000009')).status, 503);
  t = Date.UTC(2026, 11, 19, 0, 1);                                      // next day
  assert.equal((await get('740000009')).status, 200);
  assert.equal(f.calls.length, 3);
});
