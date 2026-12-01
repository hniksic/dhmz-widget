/**
 * Shared helpers for the browser tests: fixture builders for both data sources, a network
 * mock that covers every host the app talks to, and stubs for storage and geolocation.
 */

import { fileURLToPath, pathToFileURL } from 'url';
import path from 'path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The built app, loaded over file:// like in manual debugging. */
export const APP_URL = pathToFileURL(path.join(ROOT, 'dist', 'index.html')).href;

// =============================================================================
// FIXTURES
// =============================================================================

/** Europe/Zagreb wall-clock fields of a Date, whatever the Node process timezone is. */
export function zagrebParts(date = new Date()) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Zagreb', hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).formatToParts(date).map(p => [p.type, p.value])
    );
    return {
        year: parts.year, month: parts.month, day: parts.day,
        hour: parts.hour, minute: parts.minute, second: parts.second,
    };
}

/** Formats a Date as the HH:MM:SS Zagreb wall-clock string that pljusak.com uses. */
export function zagrebTime(date = new Date()) {
    const p = zagrebParts(date);
    return `${p.hour}:${p.minute}:${p.second}`;
}

/** Default DHMZ stations; two in Zagreb (close together) and one far away. */
export const DHMZ_STATIONS = [
    { name: 'Zagreb-Grič', lat: 45.814, lon: 15.972, temp: 5.2, humidity: 80,
      pressure: 1015.2, trend: '+0.5', windDir: 'NE', wind: 2.1, condition: 'pretežno oblačno' },
    { name: 'Zagreb-Maksimir', lat: 45.822, lon: 16.034, temp: 4.8, humidity: 84,
      pressure: 1015.6, trend: '-0.3', windDir: 'N', wind: 1.4, condition: 'oblačno' },
    { name: 'Split-Marjan', lat: 43.508, lon: 16.426, temp: 14.1, humidity: 61,
      pressure: 1012.9, trend: '+0.1', windDir: 'SE', wind: 4.5, condition: 'vedro' },
];

/**
 * Builds a DHMZ XML document.
 * @param {Object} [opts]
 * @param {Array} [opts.stations] - Station objects shaped like DHMZ_STATIONS entries
 * @param {Date} [opts.time] - Measurement time (date and hour are taken in Zagreb time)
 */
export function dhmzXml({ stations = DHMZ_STATIONS, time = new Date() } = {}) {
    const p = zagrebParts(time);
    const grad = stations.map(s => `
  <Grad autom="1">
    <GradIme>${s.name}</GradIme><Lat>${s.lat}</Lat><Lon>${s.lon}</Lon>
    <Podatci>
      <Temp>${s.temp}</Temp><Vlaga>${s.humidity}</Vlaga><Tlak>${s.pressure}</Tlak>
      <TlakTend>${s.trend}</TlakTend><VjetarSmjer>${s.windDir}</VjetarSmjer>
      <VjetarBrzina>${s.wind}</VjetarBrzina><Vrijeme>${s.condition}</Vrijeme>
    </Podatci>
  </Grad>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Hrvatska>
  <DatumTermin><Datum>${p.day}.${p.month}.${p.year}</Datum><Termin>${Number(p.hour)}</Termin></DatumTermin>${grad}
</Hrvatska>`;
}

/** Default pljusak stations; two in Zagreb (close together) and one far away. */
export const PLJUSAK_STATIONS = [
    { name: 'Zagreb, Trešnjevka', lat: 45.801, lon: 15.951, temp: 5.6, humidity: 78,
      pressure: 1015.0, trend: 0.4, windDir: 'NE', wind: 1.8 },
    { name: 'Zagreb, Dubrava', lat: 45.829, lon: 16.052, temp: 4.9, humidity: 83,
      pressure: 1015.4, trend: -0.2, windDir: 'N', wind: 1.1 },
    { name: 'Split, Žnjan', lat: 43.502, lon: 16.478, temp: 14.4, humidity: 60,
      pressure: 1012.7, trend: 0.1, windDir: 'SE', wind: 4.2 },
];

/**
 * Builds a pljusak.com page containing the `var podaci = [...]` array.
 * @param {Object} [opts]
 * @param {Array} [opts.stations] - Station objects shaped like PLJUSAK_STATIONS entries.
 *        A station may carry its own `time` (HH:MM:SS string) to override the default.
 * @param {Date} [opts.time] - Measurement time for stations without their own `time`
 *        (default: two minutes ago)
 */
export function pljusakHtml({ stations = PLJUSAK_STATIONS, time } = {}) {
    const defaultTime = zagrebTime(time ?? new Date(Date.now() - 2 * 60 * 1000));
    const podaci = stations.map((s, i) => [
        'lokalna', s.name, String(s.lat), String(s.lon), '120', String(i),
        'https://example.invalid/', 'Davis Vantage Pro2', 'WeatherLink', '',
        s.time ?? defaultTime, '',
        String(s.temp), '0.1', String(s.pressure), String(s.trend), String(s.humidity),
        s.windDir, String(s.wind),
    ]);
    return `<html><head><script>
var podaci = ${JSON.stringify(podaci)};
</script></head><body></body></html>`;
}

// =============================================================================
// NETWORK MOCK
// =============================================================================

const PROXY_HOSTS = {
    'morestina.net:8080': 'morestina',
    'api.cors.lol': 'cors.lol',
    'api.codetabs.com': 'codetabs',
    'corsproxy-8uo5.onrender.com': 'corsproxy.dev',
};

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };

/**
 * Intercepts every request the page makes. Local files pass through; requests to the
 * known upstreams (directly or through any of the CORS proxies) are answered by the
 * matching handler; everything else is aborted.
 *
 * Each handler is either a static reply or a (possibly async) function called with
 * `{ proxy, url, n }` (proxy name or 'direct', decoded request URL, 1-based call count
 * for that upstream) and returning a reply. A reply is one of:
 * - a string: the response body, sent with status 200
 * - `{ status, body, contentType, delayMs }`: all fields optional
 * - `'abort'`: fail the request at the network level
 *
 * Handlers that need behavior a reply cannot express (such as a body that stalls
 * mid-transfer) should stub `fetch` in the page with `page.addInitScript` instead.
 *
 * @param {import('@playwright/test').Page} page
 * @param {Object} [handlers] - Keys: dhmz, pljusak, openMeteo, yrno, nominatim
 * @returns {Promise<Array<{upstream: string, proxy: string, url: string}>>} Live log of
 *          the upstream requests seen so far
 */
export async function mockNetwork(page, handlers = {}) {
    const defaults = {
        dhmz: () => dhmzXml(),
        pljusak: () => pljusakHtml(),
        openMeteo: () => ({
            contentType: 'application/json',
            body: JSON.stringify({ current: { weather_code: 3 } }),
        }),
        yrno: () => ({
            contentType: 'application/json',
            body: JSON.stringify({ _embedded: { location: [] } }),
        }),
        nominatim: () => ({ contentType: 'application/json', body: '{}' }),
    };
    const all = { ...defaults, ...handlers };
    const counts = {};
    const requests = [];

    await page.route('**/*', async route => {
        const request = route.request();
        const raw = request.url();
        if (raw.startsWith('file:')) return route.continue();

        let url;
        try { url = decodeURIComponent(raw); } catch { url = raw; }
        const upstream =
            url.includes('vrijeme.hr') ? 'dhmz' :
            url.includes('pljusak.com') ? 'pljusak' :
            url.includes('open-meteo.com') ? 'openMeteo' :
            url.includes('yr.no') ? 'yrno' :
            url.includes('nominatim') ? 'nominatim' : null;
        if (!upstream) return route.abort();

        if (request.method() === 'OPTIONS') {
            return route.fulfill({ status: 204, headers: CORS });
        }

        const proxy = PROXY_HOSTS[new URL(raw).host] ?? 'direct';
        counts[upstream] = (counts[upstream] ?? 0) + 1;
        requests.push({ upstream, proxy, url });

        const handler = all[upstream];
        let reply = typeof handler === 'function'
            ? await handler({ proxy, url, n: counts[upstream] })
            : handler;
        if (reply === 'abort') return route.abort();
        if (typeof reply === 'string') reply = { body: reply };
        if (reply.delayMs) await new Promise(r => setTimeout(r, reply.delayMs));
        try {
            await route.fulfill({
                status: reply.status ?? 200,
                contentType: reply.contentType ?? 'text/html; charset=utf-8',
                headers: CORS,
                body: reply.body ?? '',
            });
        } catch {
            // The page aborted the request (e.g. proxy timeout) or was closed meanwhile.
        }
    });

    return requests;
}

// =============================================================================
// PAGE STUBS
// =============================================================================

/**
 * Seeds localStorage before the app loads. Applied only on the first load in a context,
 * so choices the app saves later survive a reload.
 * @param {import('@playwright/test').Page} page
 * @param {Object} opts
 * @param {'dhmz'|'pljusak'} [opts.source]
 * @param {string} [opts.location] - Station name or 'Najbliža'
 */
export async function seedStorage(page, { source, location } = {}) {
    await page.addInitScript(({ source, location }) => {
        if (localStorage.getItem('__test_seeded')) return;
        localStorage.setItem('__test_seeded', '1');
        if (source) localStorage.setItem('weather-source', source);
        if (location) localStorage.setItem('selected-location', location);
    }, { source, location });
}

/**
 * Replaces navigator.geolocation.getCurrentPosition with a deterministic stub.
 * @param {import('@playwright/test').Page} page
 * @param {'pending'|'denied'|'unavailable'|{lat: number, lon: number}} mode - 'pending'
 *        never calls back; 'denied' and 'unavailable' fail with error codes 1 and 2
 */
export async function stubGeolocation(page, mode) {
    await page.addInitScript(mode => {
        const getCurrentPosition = (success, failure) => {
            if (mode === 'pending') return;
            setTimeout(() => {
                if (mode === 'denied') failure({ code: 1, message: 'denied' });
                else if (mode === 'unavailable') failure({ code: 2, message: 'unavailable' });
                else success({ coords: { latitude: mode.lat, longitude: mode.lon } });
            }, 0);
        };
        Object.defineProperty(navigator, 'geolocation', {
            configurable: true,
            value: { getCurrentPosition },
        });
    }, mode);
}

/**
 * Collects the page's console output.
 * @param {import('@playwright/test').Page} page
 * @returns {string[]} Live array of console message texts
 */
export function collectConsole(page) {
    const lines = [];
    page.on('console', msg => lines.push(msg.text()));
    page.on('pageerror', err => lines.push(`PAGEERROR: ${err.message}`));
    return lines;
}
