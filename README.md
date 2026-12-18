# SL departures

Live departures for your 4 favourite SL stops (bus, tunnelbana, pendeltåg,
spårväg/lokalbana, boats). A static site with no server: the browser calls
SL's API directly. Hosted on GitHub Pages.

    python3 -m http.server 8080 --directory public   # http://localhost:8080
    node build.js                                     # refresh public/stops.json from SL (Node 18+)
    TRAFIKLAB_KEY=... node build.js                   # ...and public/lines.json from the timetable

## Pages

- **`admin.html`**: pick 4 favourite stops. Per stop you can choose:
  - which transport types to show,
  - which lines to show,
  - whether the direction dropdown offers North/South or East/West (default: auto).

  Saved in this browser's `localStorage`, so each browser/device has its own favourites.
- **`index.html`**: 4 tabs, the next 10 departures per stop, refreshed every 30 s, with a
  line filter and a direction dropdown (default: both). The dropdown choices are
  remembered per stop in the browser.

## Files

- `public/`: the whole site. `sl.js` holds the shared code (stop search, SL calls,
  direction classification, favourites).
- `public/stops.json`: every SL stop with coordinates and transport modes, made by
  `build.js`. It is committed because SL rate-limits the stop-list download.
- `public/lines.json`: every line that stops at each stop on any day in the timetable, for
  the line picker on the admin page (which also adds lines seen in live departures). Made
  by `build.js` from Trafiklab's GTFS Regional timetable for SL, which needs a free API key
  (GitHub repository secret `TRAFIKLAB_KEY`). Committed so it exists without the key.
- `.github/workflows/pages.yml`: deploys `public/` on every push to `main`, and every
  Monday with a fresh stop list and line list. Run it by hand from the Actions tab if needed.

## Data

[SL Transport API](https://www.trafiklab.se/api/our-apis/sl/transport/)
(`transport.integration.sl.se`, open, no key, allows calls from browsers).

Directions (N/S/E/W) are computed from where each departure's destination lies
relative to the stop.

Known limit: the API returns at most 3 departures per line and direction per
stop, so a tab filtered to a few lines can show fewer than 10 departures.
