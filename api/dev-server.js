// Runs the departures function locally without Azure tools, for testing the site:
//   TRAFIKLAB_REALTIME_KEY=... node api/dev-server.js     -> http://localhost:7071/api/departures/<stop>
// Allows the local site (http://localhost:8080 and http://<this machine's LAN address>:8080)
// unless ALLOWED_ORIGINS says otherwise.
const http = require('http');
const { createDepartures, corsHeaders } = require('./src/trafiklab');

const PORT = +process.env.PORT || 7071;
const lan = Object.values(require('os').networkInterfaces()).flat()
  .filter(i => i.family === 'IPv4' && !i.internal).map(i => `http://${i.address}:8080`);
const allowed = process.env.ALLOWED_ORIGINS || ['http://localhost:8080', ...lan].join(',');
const get = createDepartures({ key: process.env.TRAFIKLAB_REALTIME_KEY, maxPerDay: +process.env.TRAFIKLAB_DAILY_LIMIT || 3000 });

http.createServer(async (req, res) => {
  const cors = corsHeaders(req.headers.origin, allowed);
  const m = req.url.match(/^\/api\/departures\/([^/?]+)/);
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (!m || req.method !== 'GET') { res.writeHead(404, cors); return res.end(); }
  const r = await get(decodeURIComponent(m[1]));
  res.writeHead(r.status, { ...r.headers, ...cors });
  res.end(r.body);
  console.log(`${new Date().toISOString()} ${m[1]} ${r.status}`);
}).listen(PORT, () => console.log(`Departures function on http://localhost:${PORT}/api/departures/<stop>`));
