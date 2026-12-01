/**
 * The service worker's caching (public/sw.js). Service workers do not run over file://,
 * so this spec serves dist/ from a local HTTP server started in the spec itself and
 * allows service workers, unlike the rest of the suite. A second server on another port
 * plays a cross-origin host. The app's own cross-origin fetches are stubbed out in the
 * page, so nothing leaves the machine.
 */

import { test, expect } from '@playwright/test';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const CACHE_NAME = 'app-cache';

test.use({ serviceWorkers: 'allow' });

// =============================================================================
// LOCAL SERVERS
// =============================================================================

/**
 * Behavior of the app server, reset before each test:
 * - down: every request fails at the network level (the device is offline)
 * - failing: paths answered with HTTP 500
 */
const server = { down: false, failing: new Set() };

const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
};

/** Serves dist/; a missing file is a 404. */
function serveDist(req, res) {
    if (server.down) {
        req.socket.destroy();
        return;
    }
    let pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/') pathname = '/index.html';
    const headers = { 'cache-control': 'no-store' };
    if (server.failing.has(pathname)) {
        res.writeHead(500, { ...headers, 'content-type': 'text/plain' });
        res.end('Internal Server Error');
        return;
    }
    const file = path.join(DIST, path.normalize(pathname));
    if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404, { ...headers, 'content-type': 'text/plain' });
        res.end('Not Found');
        return;
    }
    res.writeHead(200, {
        ...headers, 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    });
    res.end(fs.readFileSync(file));
}

/** A cross-origin host, shaped like a CORS proxy answering with JSON. */
function serveOther(req, res) {
    res.writeHead(200, {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({ path: req.url }));
}

function listen(handler) {
    return new Promise(resolve => {
        const s = http.createServer(handler);
        s.listen(0, '127.0.0.1', () => resolve(s));
    });
}

let appServer, otherServer, ORIGIN, OTHER_ORIGIN;

test.beforeAll(async () => {
    appServer = await listen(serveDist);
    otherServer = await listen(serveOther);
    ORIGIN = `http://127.0.0.1:${appServer.address().port}`;
    OTHER_ORIGIN = `http://127.0.0.1:${otherServer.address().port}`;
});

test.afterAll(async () => {
    appServer.closeAllConnections();
    otherServer.closeAllConnections();
    await Promise.all([appServer, otherServer].map(s => new Promise(r => s.close(r))));
});

test.beforeEach(() => {
    server.down = false;
    server.failing.clear();
});

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * Loads the app from the local server and waits until the service worker controls the
 * page, so that the page's later requests go through it.
 */
async function loadControlled(page) {
    await page.addInitScript(allowed => {
        // Keep the app's own weather, geocoding and forecast requests off the network.
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url, location.href);
            if (!allowed.includes(url.origin)) {
                return Promise.reject(new TypeError('blocked by test'));
            }
            return realFetch(input, init);
        };
        Object.defineProperty(navigator, 'geolocation', {
            configurable: true,
            value: { getCurrentPosition: (ok, fail) => fail({ code: 1, message: 'denied' }) },
        });
    }, [ORIGIN, OTHER_ORIGIN]);
    await page.goto(`${ORIGIN}/index.html`);
    await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
            await new Promise(r => navigator.serviceWorker.addEventListener(
                'controllerchange', r, { once: true }));
        }
    });
}

/** Fetches `url` from the page (through the service worker). */
function pageFetch(page, url) {
    return page.evaluate(async url => {
        try {
            const res = await fetch(url);
            return { status: res.status, body: await res.text() };
        } catch (e) {
            return { error: e.message };
        }
    }, url);
}

/** URLs stored in the service worker's cache. */
function cachedUrls(page) {
    return page.evaluate(async name => {
        const cache = await caches.open(name);
        return (await cache.keys()).map(r => r.url);
    }, CACHE_NAME);
}

/**
 * Fetches a known-good asset and waits until it is cached. The service worker starts a
 * cache write before the response reaches the page, and writes to one cache complete in
 * order, so any write caused by an earlier request has finished by then.
 */
async function syncCache(page) {
    const marker = `${ORIGIN}/icon.svg`;
    expect((await pageFetch(page, marker)).status).toBe(200);
    await expect.poll(() => cachedUrls(page)).toContain(marker);
}

const STYLE = () => `${ORIGIN}/style.css`;

/** Fetches style.css and reports whether the body is the real stylesheet. */
async function fetchStyle(page) {
    const { status, body } = await pageFetch(page, STYLE());
    const good = fs.readFileSync(path.join(DIST, 'style.css'), 'utf8');
    return { status, isGoodCopy: body === good };
}

// =============================================================================
// TESTS
// =============================================================================

test('control: a fetched asset is cached and served from the cache offline',
    async ({ page }) => {
        await loadControlled(page);
        expect((await pageFetch(page, STYLE())).status).toBe(200);
        await expect.poll(() => cachedUrls(page)).toContain(STYLE());

        server.down = true;
        expect(await fetchStyle(page)).toEqual({ status: 200, isGoodCopy: true });
    });

test('an error response does not replace the offline copy', async ({ page }) => {
    await loadControlled(page);
    expect((await pageFetch(page, STYLE())).status).toBe(200);
    await expect.poll(() => cachedUrls(page)).toContain(STYLE());

    // Online, the error is passed through to the page as it is.
    server.failing.add('/style.css');
    expect((await pageFetch(page, STYLE())).status).toBe(500);
    await syncCache(page);

    // Offline, the last good copy is served.
    server.down = true;
    expect(await fetchStyle(page)).toEqual({ status: 200, isGoodCopy: true });
});

test('a 404 is not cached', async ({ page }) => {
    await loadControlled(page);
    const missing = `${ORIGIN}/missing.json`;
    expect((await pageFetch(page, missing)).status).toBe(404);
    await syncCache(page);
    expect(await cachedUrls(page)).not.toContain(missing);
});

test('a page opened with a query string loads offline', async ({ page }) => {
    await loadControlled(page);
    // The app puts ?source=dhmz in the URL when DHMZ is selected.
    const url = `${ORIGIN}/index.html?source=dhmz`;
    expect((await page.goto(url)).ok()).toBe(true);
    await syncCache(page);

    server.down = true;
    const res = await page.goto(url);
    expect(res.ok()).toBe(true);
    await expect(page.locator('#widget')).toBeAttached();
});

test('the offline copy of a page is found whatever its query string', async ({ page }) => {
    await loadControlled(page);
    expect((await pageFetch(page, `${ORIGIN}/index.html`)).status).toBe(200);
    await syncCache(page);

    server.down = true;
    const res = await pageFetch(page, `${ORIGIN}/index.html?source=dhmz`);
    const good = fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
    expect({ status: res.status, isGoodCopy: res.body === good })
        .toEqual({ status: 200, isGoodCopy: true });
});

test('an error response for a URL with a query string does not replace the offline copy',
    async ({ page }) => {
        await loadControlled(page);
        expect((await pageFetch(page, `${STYLE()}?v=1`)).status).toBe(200);
        await syncCache(page);

        server.failing.add('/style.css');
        expect((await pageFetch(page, `${STYLE()}?v=2`)).status).toBe(500);
        await syncCache(page);

        server.down = true;
        const { status, body } = await pageFetch(page, `${STYLE()}?v=3`);
        const good = fs.readFileSync(path.join(DIST, 'style.css'), 'utf8');
        expect({ status, isGoodCopy: body === good })
            .toEqual({ status: 200, isGoodCopy: true });
    });

test('cross-origin responses are never cached', async ({ page }) => {
    await loadControlled(page);
    // Shaped like a request through a CORS proxy, with a path that looks like an asset.
    const url = `${OTHER_ORIGIN}/https://example.invalid/data.json`;
    const res = await pageFetch(page, url);
    expect(res.status).toBe(200);
    await syncCache(page);
    const cached = await cachedUrls(page);
    expect(cached.filter(u => !u.startsWith(ORIGIN + '/'))).toEqual([]);
});
