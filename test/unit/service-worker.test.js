/**
 * The service worker's caching (public/sw.js), run in Node against a fake network and a
 * fake cache. This checks the worker's decisions: what it stores, under which key, and
 * what it serves when the network is down. It does not check that a browser installs the
 * worker or really serves a page offline.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://widget.test';
const OTHER_ORIGIN = 'https://proxy.test';

/** What the app's server has; any other path is a 404. */
const FILES = {
    '/index.html': '<!DOCTYPE html><title>app</title>',
    '/style.css': 'body { color: black; }',
    '/icon.svg': '<svg/>',
};

/**
 * Loads the service worker into a fresh scope.
 * @returns {{fetch: (url: string) => Promise<{status?: number, body?: string, error?: string}>,
 *            cached: () => string[], server: {down: boolean, failing: Set<string>}}}
 *          `fetch` is a request from the page, which goes through the worker; `server`
 *          controls the network: `down` fails every request, `failing` holds paths
 *          answered with HTTP 500.
 */
function startWorker() {
    const server = { down: false, failing: new Set() };
    const cache = new Map();
    const listeners = {};

    /** The network: the app's own server, and another origin that answers anything. */
    const network = async request => {
        if (server.down) throw new TypeError('Failed to fetch');
        const url = new URL(request.url);
        if (url.origin !== ORIGIN) return new Response(JSON.stringify({ path: url.pathname }));
        if (server.failing.has(url.pathname)) {
            return new Response('Internal Server Error', { status: 500 });
        }
        if (!(url.pathname in FILES)) return new Response('Not Found', { status: 404 });
        return new Response(FILES[url.pathname]);
    };

    const scope = {
        URL,
        location: new URL(`${ORIGIN}/sw.js`),
        addEventListener: (type, listener) => { listeners[type] = listener; },
        skipWaiting() {},
        clients: { claim() {} },
        fetch: network,
        caches: {
            open: async () => ({ put: async (key, response) => { cache.set(key, response); } }),
            match: async key => cache.get(key)?.clone(),
        },
    };
    scope.self = scope;
    vm.runInNewContext(SOURCE, scope, { filename: 'sw.js' });

    return {
        server,
        cached: () => [...cache.keys()],
        async fetch(url) {
            const request = new Request(url);
            let answer;
            const writes = [];
            listeners.fetch({
                request,
                respondWith(response) { answer = response; },
                waitUntil(promise) { writes.push(promise); },
            });
            try {
                // A request the worker does not answer goes to the network as usual.
                const response = await (answer ?? network(request));
                await Promise.all(writes);
                if (!response) return { error: 'no response' };
                return { status: response.status, body: await response.text() };
            } catch (error) {
                return { error: error.message };
            }
        },
    };
}

const STYLE = `${ORIGIN}/style.css`;
const GOOD_STYLE = { status: 200, body: FILES['/style.css'] };

test('control: a fetched asset is cached and served from the cache offline', async () => {
    const worker = startWorker();
    assert.deepEqual(await worker.fetch(STYLE), GOOD_STYLE);
    assert.deepEqual(worker.cached(), [STYLE]);

    worker.server.down = true;
    assert.deepEqual(await worker.fetch(STYLE), GOOD_STYLE);
});

test('control: an asset that was never fetched is not available offline', async () => {
    const worker = startWorker();
    worker.server.down = true;
    assert.deepEqual(await worker.fetch(STYLE), { error: 'no response' });
});

test('an error response does not replace the offline copy', async () => {
    const worker = startWorker();
    assert.deepEqual(await worker.fetch(STYLE), GOOD_STYLE);

    // Online, the error is passed through to the page as it is.
    worker.server.failing.add('/style.css');
    assert.equal((await worker.fetch(STYLE)).status, 500);

    // Offline, the last good copy is served.
    worker.server.down = true;
    assert.deepEqual(await worker.fetch(STYLE), GOOD_STYLE);
});

test('a 404 is not cached', async () => {
    const worker = startWorker();
    assert.equal((await worker.fetch(`${ORIGIN}/missing.json`)).status, 404);
    assert.deepEqual(worker.cached(), []);
});

test('a page opened with a query string loads offline', async () => {
    const worker = startWorker();
    // The app puts ?source=dhmz in the URL when DHMZ is selected.
    const url = `${ORIGIN}/index.html?source=dhmz`;
    assert.equal((await worker.fetch(url)).status, 200);

    worker.server.down = true;
    assert.deepEqual(await worker.fetch(url), { status: 200, body: FILES['/index.html'] });
});

test('the offline copy of a page is found whatever its query string', async () => {
    const worker = startWorker();
    assert.equal((await worker.fetch(`${ORIGIN}/index.html`)).status, 200);
    assert.deepEqual(worker.cached(), [`${ORIGIN}/index.html`]);

    worker.server.down = true;
    assert.deepEqual(await worker.fetch(`${ORIGIN}/index.html?source=dhmz`),
        { status: 200, body: FILES['/index.html'] });
});

test('an error response for a URL with a query string does not replace the offline copy',
    async () => {
        const worker = startWorker();
        assert.equal((await worker.fetch(`${STYLE}?v=1`)).status, 200);

        worker.server.failing.add('/style.css');
        assert.equal((await worker.fetch(`${STYLE}?v=2`)).status, 500);

        worker.server.down = true;
        assert.deepEqual(await worker.fetch(`${STYLE}?v=3`), GOOD_STYLE);
        assert.deepEqual(worker.cached(), [STYLE]);
    });

test('cross-origin responses are never cached', async () => {
    const worker = startWorker();
    // Shaped like a request through a CORS proxy, with a path that looks like an asset.
    const response = await worker.fetch(`${OTHER_ORIGIN}/https://example.invalid/data.json`);
    assert.equal(response.status, 200);
    assert.deepEqual(worker.cached(), []);
});
