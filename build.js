// Builds public/stops.json: every SL stop with its coordinates and transport modes,
// in a compact form the browser loads for stop search and N/S/E/W directions.
// Downloads from SL's open Transport API. SL rate-limits these endpoints, so if the
// download fails the committed public/stops.json is kept as it is.
//
//   node build.js
//
// Row format: [id, name, note, lat, lon, modes, alias?]
const fs = require('fs');
const path = require('path');

const API = 'https://transport.integration.sl.se/v1';
const OUT = path.join(__dirname, 'public', 'stops.json');

// Stop-area type -> the transport_mode departures use.
const AREA_MODE = { METROSTN: 'METRO', TRAMSTN: 'TRAM', RAILWSTN: 'TRAIN', BUSTERM: 'BUS', SHIPBER: 'SHIP', FERRYBER: 'FERRY' };
const MODE_ORDER = ['METRO', 'TRAIN', 'TRAM', 'BUS', 'SHIP', 'FERRY'];

async function get(endpoint) {
  const res = await fetch(`${API}/${endpoint}`);
  if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
  return res.json();
}

const round = n => Math.round(n * 1e5) / 1e5; // ~1 m

function compact(sites, stopPoints) {
  const areaType = {};
  for (const p of stopPoints) if (p.stop_area) areaType[p.stop_area.id] = p.stop_area.type;
  return sites.filter(s => s.lat && s.lon).map(s => {
    const modes = MODE_ORDER.filter(m => (s.stop_areas || []).some(a => AREA_MODE[areaType[a]] === m));
    const row = [s.id, s.name, s.note || '', round(s.lat), round(s.lon), modes];
    if (s.alias?.length) row.push(s.alias);
    return row;
  });
}

async function main() {
  let rows;
  try {
    rows = compact(await get('sites?expand=true'), await get('stop-points'));
  } catch (e) {
    if (!fs.existsSync(OUT)) throw e;
    console.warn(`${e.message} – keeping the existing ${path.relative(__dirname, OUT)}`);
    return;
  }
  if (rows.length < 1000) throw new Error(`Only ${rows.length} stops from SL – refusing to overwrite`);
  fs.writeFileSync(OUT, '[\n' + rows.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  console.log(`Wrote ${rows.length} stops to ${path.relative(__dirname, OUT)}`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
