// GET /api/departures/{stops}: live departures for 1-8 Trafiklab stop-area ids,
// comma-separated. App settings: TRAFIKLAB_REALTIME_KEY (the key), ALLOWED_ORIGINS (see
// trafiklab.js), and optionally TRAFIKLAB_DAILY_LIMIT (Trafiklab calls a day, default 3000).
const { app } = require('@azure/functions');
const { createDepartures, corsHeaders } = require('../trafiklab');

const get = createDepartures({ key: process.env.TRAFIKLAB_REALTIME_KEY, maxPerDay: +process.env.TRAFIKLAB_DAILY_LIMIT || 3000 });

app.http('departures', {
  route: 'departures/{stop}',
  methods: ['GET', 'OPTIONS'],
  authLevel: 'anonymous',
  handler: async request => {
    const cors = corsHeaders(request.headers.get('origin'));
    if (request.method === 'OPTIONS') return { status: 204, headers: cors };
    const r = await get(request.params.stop);
    return { status: r.status, body: r.body, headers: { ...r.headers, ...cors } };
  },
});
