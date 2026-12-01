/**
 * Fetch and proxy resilience: a refresh whose response body stalls, how proxy failures
 * affect later proxy choice, and what a failed source toggle leaves on screen. Tests
 * marked "control" run the same scenario without the fault, to show that the scenario
 * itself is sound.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, mockNetwork, seedStorage, stubGeolocation, collectConsole, dhmzXml,
} from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** Number of fetchWeatherData runs that got past the dedupe check. */
function fetchStarts(lines) {
    return lines.filter(l => l.includes('Fetching from')).length;
}

/** Loads the app on DHMZ with Zagreb-Grič selected and waits for the first render. */
async function loadDhmz(page) {
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#temperature')).toHaveText('5.2');
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
}

/**
 * Taps the condition text (tap-to-refresh) and waits until that refresh has started and
 * finished.
 */
async function tapRefresh(page, lines) {
    const before = fetchStarts(lines);
    await page.locator('#condition-container').click();
    await expect.poll(() => fetchStarts(lines)).toBe(before + 1);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
}

/** Waits until the yr.no lookup for the rendered station has finished. */
async function waitForYrnoLookup(lines) {
    await expect.poll(() => lines.some(l => /yr\.no: /.test(l))).toBe(true);
}

/**
 * Wraps window.fetch so that one armed request to vrijeme.hr is answered in the page
 * itself: headers arrive at once (200), the body sends the first half of `body` and then
 * either stalls forever (`mode: 'stall'`) or sends the rest after `finishMs`
 * (`mode: 'slow'`). The body errors with an AbortError when the request's signal aborts,
 * as a real fetch body would. All other requests go to the real fetch and thus to the
 * route mocks.
 *
 * `window.__stall.events` records what happened to the armed request.
 */
async function installBodyStall(page) {
    await page.addInitScript(() => {
        const realFetch = window.fetch.bind(window);
        const state = window.__stall = { armed: null, events: [] };
        window.fetch = (input, init = {}) => {
            const url = typeof input === 'string' ? input : input.url;
            if (!state.armed || !url.includes('vrijeme.hr')) {
                return realFetch(input, init);
            }
            const { mode, finishMs, body: text } = state.armed;
            const half = Math.floor(text.length / 2);
            state.armed = null;
            const signal = init.signal;
            const abortError = () => new DOMException('The operation was aborted.', 'AbortError');
            if (signal?.aborted) return Promise.reject(abortError());
            state.events.push('headers');
            const encoder = new TextEncoder();
            const body = new ReadableStream({
                start(controller) {
                    controller.enqueue(encoder.encode(text.slice(0, half)));
                    state.events.push('first-chunk');
                    signal?.addEventListener('abort', () => {
                        state.events.push('aborted');
                        try { controller.error(abortError()); } catch { /* closed */ }
                    });
                    if (mode === 'slow') {
                        setTimeout(() => {
                            if (signal?.aborted) return;
                            controller.enqueue(encoder.encode(text.slice(half)));
                            controller.close();
                            state.events.push('closed');
                        }, finishMs);
                    }
                },
            });
            return Promise.resolve(new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/xml; charset=utf-8' },
            }));
        };
    });
}

// =============================================================================
// STALLED RESPONSE BODY
// =============================================================================

test('control: a slow but finishing body completes the refresh', async ({ page }) => {
    const lines = collectConsole(page);
    await mockNetwork(page);
    await installBodyStall(page);
    await loadDhmz(page);

    await page.evaluate(body => {
        window.__stall.armed = { mode: 'slow', finishMs: 300, body };
    }, dhmzXml());
    await tapRefresh(page, lines);
    expect(await page.evaluate(() => window.__stall.events)).toContain('closed');

    // Later taps start new fetches.
    await tapRefresh(page, lines);
});

test('refresh recovers when the response body stalls', async ({ page }) => {
    const lines = collectConsole(page);
    await mockNetwork(page);
    await installBodyStall(page);
    await loadDhmz(page);

    await page.evaluate(body => { window.__stall.armed = { mode: 'stall', body }; }, dhmzXml());
    const before = fetchStarts(lines);
    await page.locator('#condition-container').click();
    await expect.poll(() => fetchStarts(lines)).toBe(before + 1);
    // The app received headers and the body started arriving.
    await expect.poll(() => page.evaluate(() => window.__stall.events))
        .toEqual(expect.arrayContaining(['headers', 'first-chunk']));

    // With four proxies and a 1s per-proxy timeout, a refresh must finish well within 6s.
    await expect.soft(page.locator('#widget')).not.toHaveClass(/refreshing/, { timeout: 6000 });
    test.info().annotations.push({
        type: 'stalled request events',
        description: (await page.evaluate(() => window.__stall.events)).join(', '),
    }, {
        type: 'proxy log lines', description: lines.filter(l => l.includes('Proxy ')).join(' | '),
    });

    // Tap-to-refresh must start a new fetch rather than being deduped against the hung
    // one.
    await page.locator('#condition-container').click();
    await expect.poll(() => fetchStarts(lines), { timeout: 2000 }).toBe(before + 2);
});

// =============================================================================
// PROXY DEMOTION
// =============================================================================

test('control: morestina stays preferred across refreshes when nothing fails',
    async ({ page }) => {
        const lines = collectConsole(page);
        await page.clock.install();
        const requests = await mockNetwork(page);
        await loadDhmz(page);
        await waitForYrnoLookup(lines);

        for (let i = 0; i < 3; i++) await tapRefresh(page, lines);
        const dhmz = () => requests.filter(r => r.upstream === 'dhmz').map(r => r.proxy);
        expect(dhmz()).toEqual(['morestina', 'morestina', 'morestina', 'morestina']);

        // Same time jump as in the single-failure test below: the fetch after it still
        // goes to morestina.
        const seen = dhmz().length;
        await page.clock.fastForward('30:00');
        await page.locator('#condition-container').click();
        await expect.poll(() => dhmz().length).toBeGreaterThan(seen);
        await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
        expect(dhmz().slice(seen).every(p => p === 'morestina')).toBe(true);
    });

test('morestina is used again some time after a single failure', async ({ page }) => {
    const lines = collectConsole(page);
    // The fake clock lets 30 minutes pass without waiting; it runs at normal speed
    // otherwise, so the 1s proxy timeouts behave as usual.
    await page.clock.install();
    const requests = await mockNetwork(page, {
        dhmz: ({ proxy, n }) => (proxy === 'morestina' && n === 1)
            ? { status: 502, body: 'Bad Gateway' }
            : dhmzXml(),
    });
    await loadDhmz(page);
    await waitForYrnoLookup(lines);
    const dhmz = () => requests.filter(r => r.upstream === 'dhmz').map(r => r.proxy);
    expect(dhmz()[0]).toBe('morestina');
    expect(dhmz()).toHaveLength(2);

    // A few immediate refreshes, recorded for the report but not asserted: a time-based
    // recovery may legitimately skip morestina right after the failure.
    for (let i = 0; i < 3; i++) await tapRefresh(page, lines);
    test.info().annotations.push({
        type: 'proxies right after the failure', description: dhmz().join(', '),
    });

    // After 30 minutes the preferred proxy should get another chance. The 15-minute
    // auto-refresh may fire during the jump; the tap below then either starts its own
    // fetch or is deduped, and either way the first fetch after the jump is checked.
    const seen = dhmz().length;
    await page.clock.fastForward('30:00');
    await page.locator('#condition-container').click();
    await expect.poll(() => dhmz().length).toBeGreaterThan(seen);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
    test.info().annotations.push({
        type: 'proxies after 30 minutes', description: dhmz().slice(seen).join(', '),
    });
    expect(dhmz()[seen]).toBe('morestina');
});

for (const [label, reply] of [
    ['non-2xx', { status: 500, body: 'Internal Server Error' }],
    ['slow', { delayMs: 1500, contentType: 'application/json',
               body: JSON.stringify({ _embedded: { location: [] } }) }],
]) {
    test(`a ${label} yr.no lookup does not demote the proxy for weather`,
        async ({ page }) => {
            const lines = collectConsole(page);
            const requests = await mockNetwork(page, {
                yrno: ({ n }) => n === 1 ? reply : {
                    contentType: 'application/json',
                    body: JSON.stringify({ _embedded: { location: [] } }),
                },
            });
            await loadDhmz(page);
            await waitForYrnoLookup(lines);
            const yrno = requests.filter(r => r.upstream === 'yrno').map(r => r.proxy);
            test.info().annotations.push({ type: 'yr.no proxies', description: yrno.join(', ') });
            // The lookup failed on morestina and succeeded through another proxy.
            expect(yrno[0]).toBe('morestina');
            expect(lines.some(l => /Proxy morestina: (HTTP 500|timeout)/.test(l))).toBe(true);

            await tapRefresh(page, lines);
            const dhmz = requests.filter(r => r.upstream === 'dhmz').map(r => r.proxy);
            test.info().annotations.push({ type: 'dhmz proxies', description: dhmz.join(', ') });
            expect(dhmz).toEqual(['morestina', 'morestina']);
        });
}

// =============================================================================
// FAILED SOURCE TOGGLE
// =============================================================================

test('control: toggling to a working source shows its nearest station', async ({ page }) => {
    await mockNetwork(page);
    await loadDhmz(page);

    await page.locator('#source-trigger').click();
    await expect(page.locator('#source-trigger')).toHaveText('pljusak');
    await expect(page.locator('#subtitle-value')).toHaveText('Trešnjevka');
    await expect(page.locator('#temperature')).toHaveText('5.6');
    await expect(page.locator('#error')).toBeHidden({ timeout: 1000 });
});

test('a failed source toggle keeps the old data and shows a toast', async ({ page }) => {
    const lines = collectConsole(page);
    await mockNetwork(page, { pljusak: 'abort' });
    await loadDhmz(page);

    const before = fetchStarts(lines);
    await page.locator('#source-trigger').click();
    await expect.poll(() => fetchStarts(lines)).toBe(before + 1);
    await expect.poll(() => lines.some(l => l.includes('All proxies failed'))).toBe(true);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

    test.info().annotations.push({
        type: 'error message', description: await page.locator('#error-message').textContent(),
    });
    // The fetch has finished, so the screen is settled and short timeouts suffice.
    await expect.soft(page.locator('#error')).toBeHidden({ timeout: 1000 });
    await expect.soft(page.locator('#weather')).toBeVisible({ timeout: 1000 });
    await expect.soft(page.locator('#temperature')).toHaveText('5.2', { timeout: 1000 });
    await expect.soft(page.locator('#toast')).toBeVisible({ timeout: 1000 });
});
