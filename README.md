# SL departures

Live departures for your 4 favourite SL stops (bus, tunnelbana, pendeltåg,
spårväg/lokalbana, boats). Node.js 18+, no dependencies.

    npm start            # http://localhost:8080   (PORT=xxxx npm start to change)

## Pages

- **`/admin`**: pick 4 favourite stops. Per stop you can choose:
  - which transport types to show,
  - which lines to show,
  - whether the direction dropdown offers North/South or East/West (default: auto).

  Saved in a cookie in your browser (kept for 400 days), so each browser/device
  has its own favourites and the server stores nothing.
- **`/`**: 4 tabs, the next 10 departures per stop, refreshed every 30 s, with a
  line filter and a direction dropdown (default: both). The dropdown choices are
  remembered per stop in the browser.

## Data

[SL Transport API](https://www.trafiklab.se/api/our-apis/sl/transport/)
(`transport.integration.sl.se`, open, no key). The stop list and stop-area types
are cached on disk (`*-cache.json`) because SL rate-limits those endpoints.

Directions (N/S/E/W) are computed from where each departure's destination lies
relative to the stop.

Known limit: the API returns at most 3 departures per line and direction per
stop, so a tab filtered to a few lines can show fewer than 10 departures.

## Deploying on Render

`render.yaml` describes a free web service (Frankfurt). On render.com:
New → Blueprint → choose this repo → Apply. Render sets `PORT`; the server reads it.

Free services sleep after 15 min without visitors; the next visit takes about a minute.

The committed `*-cache.json` files are fallback stop data, used if SL rate-limits
the download on a fresh start.

## Before deploying publicly

The server is stateless (favourites are in cookies), so any Node host works.
Serve it over HTTPS; the cookie is marked `Secure` when the request arrives via HTTPS
(`X-Forwarded-Proto: https` is honoured).
