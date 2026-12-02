# Weather Widget

A PWA that displays current measured weather data from either:
- **DHMZ** (Croatian Meteorological Service) - official weather stations
- **pljusak.com** - amateur weather station network

## Data Sources

Switchable via UI toggle in the top-left corner:

**DHMZ**:
- Endpoint: `https://vrijeme.hr/hrvatska1_n.xml`
- Official Croatian meteorological stations
- Updates hourly

**pljusak.com (default)**:
- Endpoint: `https://pljusak.com/karta.php`
- Amateur weather stations from Croatia, Slovenia, Bosnia, and surrounding regions
- Updates every 5-15 minutes

Both sources:
- Auto-select nearest station using GPS, or manual selection
- Data is actual measured values, not forecasts

## Project Structure

```
├── src/                  # Source modules (ES modules)
│   ├── app.js            # Main entry point, module wiring, initialization
│   ├── config.js         # Configuration, data source settings, shared state
│   ├── current-weather.js # Weather conditions via Open-Meteo API (with cache)
│   ├── geo.js            # Geolocation, distance calc, station finding
│   ├── log.js            # Timestamped logging utility
│   ├── map.js            # Interactive station selection map
│   ├── nlg.js            # Croatian NLG for weather descriptions
│   ├── parsers.js        # DHMZ and pljusak.com data parsers
│   ├── render.js         # Weather data rendering
│   ├── safety-net.js     # Last-resort global error handlers (first import in app.js)
│   └── ui.js             # UI components (picker, switcher, toast, overlay history)
├── public/               # Static assets (copied to dist/)
│   ├── index.html        # HTML shell
│   ├── style.css         # All styling
│   ├── sw.js             # Service worker (caches static assets)
│   ├── manifest.json     # PWA manifest
│   └── icon.svg, icon-*.png  # App icons
├── dist/                 # Build output (deployed to GitHub Pages)
├── proxy/                # HAProxy configuration for the self-hosted CORS proxy
├── test/                 # Tests, all run in Node except one browser smoke check
│   ├── app/              # App tests: the whole app in jsdom (harness.js, fixtures.js)
│   ├── unit/             # Tests of single modules (pljusak parser, service worker)
│   └── baseline.spec.js  # Playwright smoke check, run on demand (uses helpers.js)
├── build.js              # esbuild bundler script
└── package.json          # npm scripts and dependencies
```

## Build System

Uses **esbuild** for bundling ES modules. Node.js is managed via nvm:

```bash
source ~/.nvm/nvm.sh && npm run build    # Build dist/bundle.js (minified)
source ~/.nvm/nvm.sh && npm run watch    # Watch mode for development
```

The build script (`build.js`):
- Bundles `src/app.js` and all imports into `dist/bundle.js`
- Copies static assets from `public/` to `dist/`

## CORS Issue

Neither vrijeme.hr nor pljusak.com send CORS headers, so browser fetch is blocked. Requests go through a CORS proxy: the self-hosted one at `https://morestina.net:8080/` is preferred, with third-party proxies as fallback. The list is `CORS_PROXIES` in `src/config.js`, next to `fetchViaProxy`, which documents the selection strategy.

`proxy/haproxy.cfg` is the HAProxy configuration for the self-hosted proxy.

## Testing

```bash
source ~/.nvm/nvm.sh && npm test                   # all Node tests, about 2.5 seconds
source ~/.nvm/nvm.sh && npm run test:browser       # browser smoke check, on demand
```

`npm test` is the suite to run after a change. It needs no build and no browser:

- `test/app/` runs the whole app in jsdom. `test/app/harness.js` loads
  `public/index.html` with a bundle built in memory from `src/`, mocks `fetch`, and
  replaces timers and `Date` with a virtual clock, so no test waits on real time. Its
  header comment describes how to write a test.
- `test/unit/` tests single modules directly.

`npm run test:browser` builds `dist/` and loads it over `file://` in Chromium
(`test/baseline.spec.js`, network mocked by `test/helpers.js`). It only checks that the
built app starts in a real browser and is not part of the per-change run.

**The test suite must stay fast: a couple of seconds for the whole of `npm test`.** It
runs on every change, so every added test slows down all later work.

- New tests go into the Node suite. A browser test is acceptable only for something
  that cannot be checked without a real browser.
- No test may wait on real time: use the harness's virtual clock (`app.advance()`,
  `app.jump()`) and gates, never sleeps or real timeouts.
- Add a test when it guards logic worth guarding, not for every small thing.
- Do not start a long-running verification (per-commit test runs, repeated suites)
  without first saying how long it will take and getting agreement.

## Deployment

- GitHub Pages: `https://hniksic.github.io/dhmz-widget/`
- Installable as PWA on mobile (tested on Android/Pixel)

## Code Documentation

Some complex flows are documented in comments near the relevant code. When modifying these flows, **update the comments too**:

- `Geolocation` object in `geo.js` - documents the geolocation flow and all its states
- `CITY_STATION_PREFIXES` in `render.js` - documents which stations display as "City" + subtitle
- `PODACI` object in `parsers.js` - documents the array indices for the pljusak.com data format

## Instructions

- After a significant task is complete, build the bundle with
  `source ~/.nvm/nvm.sh && npm run build`.
- All changes should keep working with file://. I use it for
  debugging. (However, you can rely on the build steps.)
