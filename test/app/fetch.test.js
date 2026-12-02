/**
 * Fetch and proxy resilience: a refresh whose response body stalls, how proxy failures
 * affect later proxy choice, hedging across slow proxies, what a failed source toggle
 * leaves on screen, and the message shown when the first load fails. Tests marked
 * "control" run the same scenario without the fault, to show that the scenario itself
 * is sound.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, gate, dhmzXml, pljusakHtml, MINUTE } from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * The delay after which the app starts the next proxy alongside one that has not
 * answered (PROXY_HEDGE_DELAY_MS).
 */
const HEDGE_DELAY_MS = 1000;

/** A body that has started to arrive and never finishes. */
const STALLED = new Promise(() => {});

/** Starts the app on DHMZ with Zagreb-Grič selected. */
function startDhmz(options = {}) {
    return startApp({ source: 'dhmz', location: 'Zagreb-Grič', ...options });
}

/** Number of fetchWeatherData runs that got past the dedupe check. */
function fetchStarts(app) {
    return app.count('Fetching from');
}

/** Checks that the DHMZ station is rendered and no refresh is in progress. */
function assertDhmzShown(app) {
    assert.equal(app.text('#temperature'), '5.2');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
}

/** Taps the condition text (tap-to-refresh) and checks that a refresh ran and finished. */
async function tapRefresh(app) {
    const before = fetchStarts(app);
    await app.click('#condition-container');
    assert.equal(fetchStarts(app), before + 1);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
}

/** The proxies that the requests to `upstream` went through, in order. */
function proxies(app, upstream) {
    return app.requestsTo(upstream).map(r => r.proxy);
}

/** The source preference saved in localStorage. */
function savedSource(app) {
    return app.window.localStorage.getItem('weather-source');
}

// =============================================================================
// STALLED RESPONSE BODY
// =============================================================================

test('control: a slow but finishing body completes the refresh', async () => {
    const rest = gate();
    const app = await startDhmz({
        handlers: {
            dhmz: ({ n }) => n === 2 ? { body: rest.promise.then(() => dhmzXml()) } : dhmzXml(),
        },
    });
    assertDhmzShown(app);

    await app.click('#condition-container');
    assert.equal(fetchStarts(app), 2);
    assert.ok(app.hasClass('#widget', 'refreshing'));
    rest.open();
    await app.settle();
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    // Later taps start new fetches.
    await tapRefresh(app);
});

test('refresh recovers when the response body stalls', async () => {
    const app = await startDhmz({
        handlers: { dhmz: ({ n }) => n === 2 ? { body: STALLED } : dhmzXml() },
    });
    assertDhmzShown(app);

    await app.click('#condition-container');
    assert.equal(fetchStarts(app), 2);
    assert.equal(app.requestsTo('dhmz').length, 2);
    assert.ok(app.hasClass('#widget', 'refreshing'));

    // Once the hedging delay has passed, another proxy is started while the body is
    // stalled, and its answer finishes the refresh.
    await app.advance(HEDGE_DELAY_MS);
    assert.equal(app.requestsTo('dhmz').length, 3);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.ok(app.requestsTo('dhmz')[1].aborted);

    // Tap-to-refresh starts a new fetch rather than being deduped against the hung one.
    await app.click('#condition-container');
    assert.equal(fetchStarts(app), 3);
});

test('refresh fails cleanly when every proxy stalls mid-body', async () => {
    let stalled = false;
    const app = await startDhmz({
        handlers: { dhmz: () => stalled ? { body: STALLED } : dhmzXml() },
    });
    assertDhmzShown(app);

    stalled = true;
    await app.click('#condition-container');
    assert.equal(fetchStarts(app), 2);
    // Every proxy gets started, a hedging delay apart, and is stuck in the middle of
    // its body.
    for (let started = 1; started <= 4; started++) {
        assert.equal(app.requestsTo('dhmz').length, 1 + started);
        if (started < 4) await app.advance(HEDGE_DELAY_MS);
    }
    assert.ok(app.hasClass('#widget', 'refreshing'));

    // Past the per-attempt deadline every attempt has been given up.
    await app.advance(30 * 1000);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.ok(app.requestsTo('dhmz').slice(1).every(r => r.aborted));
    assert.equal(app.count('All proxies failed'), 1);
    // The old data stays up.
    assert.equal(app.text('#temperature'), '5.2');

    // The dedupe guard was released: the next tap fetches and succeeds.
    stalled = false;
    await tapRefresh(app);
});

// =============================================================================
// PROXY DEMOTION
// =============================================================================

test('control: morestina stays preferred across refreshes when nothing fails', async () => {
    const app = await startDhmz();
    assertDhmzShown(app);

    for (let i = 0; i < 3; i++) await tapRefresh(app);
    assert.deepEqual(proxies(app, 'dhmz'), ['morestina', 'morestina', 'morestina', 'morestina']);

    // Same wait as in the single-failure test below: the fetches during and after it
    // still go to morestina.
    await app.advance(30 * MINUTE);
    await tapRefresh(app);
    assert.ok(proxies(app, 'dhmz').length > 4);
    assert.ok(proxies(app, 'dhmz').every(p => p === 'morestina'));
});

test('morestina is used again some time after a single failure', async () => {
    const app = await startDhmz({
        handlers: {
            dhmz: ({ proxy, n }) => (proxy === 'morestina' && n === 1)
                ? { status: 502, body: 'Bad Gateway' }
                : dhmzXml(),
        },
    });
    assertDhmzShown(app);
    assert.equal(proxies(app, 'dhmz')[0], 'morestina');
    assert.equal(proxies(app, 'dhmz').length, 2);

    // Right after the failure the other proxies come first.
    for (let i = 0; i < 3; i++) await tapRefresh(app);
    assert.ok(!proxies(app, 'dhmz').slice(1).includes('morestina'));

    // After 30 minutes the preferred proxy gets another chance: the automatic refreshes
    // during the wait and the tap after it all go to morestina.
    const seen = proxies(app, 'dhmz').length;
    await app.advance(30 * MINUTE);
    await tapRefresh(app);
    const later = proxies(app, 'dhmz').slice(seen);
    assert.ok(later.length > 0);
    assert.ok(later.every(p => p === 'morestina'), later.join(', '));
});

// In the slow case morestina's reply is held back, so the app hedges to a second proxy,
// which answers first, and the morestina attempt is canceled rather than failed.
for (const [label, reply, morestinaLog] of [
    ['non-2xx', { status: 500, body: 'Internal Server Error' }, /Proxy morestina: HTTP 500/],
    ['slow', 'held', /Proxy morestina: canceled/],
]) {
    test(`a ${label} yr.no lookup does not demote the proxy for weather`, async () => {
        const noMatch = { body: JSON.stringify({ _embedded: { location: [] } }) };
        const held = gate();
        const app = await startDhmz({
            handlers: {
                yrno: async ({ n }) => {
                    if (n > 1) return noMatch;
                    if (reply !== 'held') return reply;
                    await held.promise;
                    return noMatch;
                },
            },
        });
        assertDhmzShown(app);
        if (reply === 'held') {
            assert.deepEqual(proxies(app, 'yrno'), ['morestina']);
            await app.advance(HEDGE_DELAY_MS);
        }
        // The lookup did not get its answer from morestina and went through another
        // proxy.
        assert.equal(app.count(/yr\.no: /), 1);
        assert.equal(proxies(app, 'yrno').length, 2);
        assert.equal(proxies(app, 'yrno')[0], 'morestina');
        assert.equal(app.count(morestinaLog), 1);

        await tapRefresh(app);
        assert.deepEqual(proxies(app, 'dhmz'), ['morestina', 'morestina']);
    });
}

// =============================================================================
// HEDGING ACROSS SLOW PROXIES
// =============================================================================

test('the load succeeds when every proxy takes 2.5s to answer', async () => {
    const answers = [];
    const app = await startDhmz({
        handlers: {
            dhmz: async () => {
                const answer = gate();
                answers.push(answer);
                await answer.promise;
                return dhmzXml();
            },
        },
    });

    // While the first proxy is still working, the next ones are started a hedging delay
    // apart.
    assert.equal(proxies(app, 'dhmz').length, 1);
    await app.advance(HEDGE_DELAY_MS);
    assert.equal(proxies(app, 'dhmz').length, 2);
    await app.advance(HEDGE_DELAY_MS);
    assert.equal(proxies(app, 'dhmz').length, 3);

    // The first proxy answers 2.5 seconds after it was asked, and its answer is used.
    await app.advance(2500 - 2 * HEDGE_DELAY_MS);
    assert.equal(proxies(app, 'dhmz').length, 3);
    answers[0].open();
    await app.settle();
    assertDhmzShown(app);
    assert.equal(proxies(app, 'dhmz')[0], 'morestina');
    // (The forecast link lookup that follows the render logs a success of its own.)
    assert.ok(app.count('Proxy morestina: success') >= 1);
    assert.equal(app.count('All proxies failed'), 0);
});

test('a slow preferred proxy loses to a faster one and is not demoted', async () => {
    // morestina's first answer is held back for the whole test.
    const morestina = gate();
    const app = await startDhmz({
        handlers: {
            dhmz: async ({ proxy, n }) => {
                if (proxy === 'morestina' && n === 1) await morestina.promise;
                return dhmzXml();
            },
        },
    });
    assert.deepEqual(proxies(app, 'dhmz'), ['morestina']);
    assert.equal(app.text('#temperature'), '—');

    // After the hedging delay a second proxy is started, and its answer is shown without
    // waiting for morestina's.
    await app.advance(HEDGE_DELAY_MS);
    assertDhmzShown(app);
    assert.equal(proxies(app, 'dhmz').length, 2);
    assert.equal(app.count(`Proxy ${proxies(app, 'dhmz')[1]}: success`), 1);
    assert.equal(app.count('Proxy morestina: canceled'), 1);
    assert.equal(app.count(/Proxy morestina: (timeout|HTTP)/), 0);

    // Losing the race does not count as a failure: the next refresh starts with
    // morestina again.
    await tapRefresh(app);
    assert.equal(proxies(app, 'dhmz')[2], 'morestina');
});

// =============================================================================
// FAILED SOURCE TOGGLE
// =============================================================================

test('control: toggling to a working source shows its nearest station', async () => {
    const app = await startDhmz();
    assertDhmzShown(app);

    await app.click('#source-trigger');
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.equal(app.text('#subtitle-value'), 'Trešnjevka');
    assert.equal(app.text('#temperature'), '5.6');
    assert.ok(!app.visible('#error'));
});

test('a failed source toggle keeps the old data and shows a toast', async () => {
    const app = await startDhmz({ handlers: { pljusak: 'abort' } });
    assertDhmzShown(app);

    await app.click('#source-trigger');
    assert.equal(fetchStarts(app), 2);
    assert.equal(app.count('All proxies failed'), 1);
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    assert.ok(!app.visible('#error'));
    assert.ok(app.visible('#weather'));
    assert.equal(app.text('#temperature'), '5.2');
    assert.ok(app.visible('#toast'));

    // Nothing about the failed source is kept: the label, the saved choice and the URL
    // all stay on DHMZ.
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.text('#map-source'), 'DHMZ');
    assert.equal(savedSource(app), 'dhmz');
    assert.notEqual(app.urlSource, 'pljusak');

    // The data on screen is still DHMZ's: a refresh fetches DHMZ and works as usual.
    await tapRefresh(app);
    assert.equal(app.text('#temperature'), '5.2');
    assert.ok(!app.visible('#error'));
});

test('the label switches while loading and toggling again cancels the switch', async () => {
    // pljusak requests are held until the test releases them.
    const released = gate();
    let answered = false;
    const app = await startDhmz({
        handlers: {
            pljusak: async () => {
                await released.promise;
                answered = true;
                return pljusakHtml();
            },
        },
    });
    assertDhmzShown(app);

    // First toggle: the label shows the target, the old data stays up, dimmed.
    await app.click('#source-trigger');
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.ok(app.hasClass('#widget', 'refreshing'));
    assert.equal(app.text('#temperature'), '5.2');
    assert.ok(app.visible('#weather'));

    // Second toggle before pljusak answers: back on DHMZ, no longer dimmed.
    await app.click('#source-trigger');
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    // The abandoned load finishes; nothing changes.
    released.open();
    await app.settle();
    assert.ok(answered);
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.text('#temperature'), '5.2');
    assert.equal(savedSource(app), 'dhmz');
    assert.equal(app.count('Fetching from pljusak'), 1);

    // A third toggle switches for real.
    await app.click('#source-trigger');
    assert.equal(app.count('Fetching from pljusak'), 2);
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.equal(app.text('#temperature'), '5.6');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.equal(savedSource(app), 'pljusak');
});

test('a refresh of the old source that ends after the switch is discarded', async () => {
    const released = gate();
    const app = await startDhmz({
        handlers: {
            // Every DHMZ request after the first load is held.
            dhmz: async ({ n }) => {
                if (n >= 2) await released.promise;
                return dhmzXml();
            },
        },
    });
    assertDhmzShown(app);

    // A refresh of DHMZ is stuck; meanwhile the switch to pljusak completes.
    await app.click('#condition-container');
    assert.equal(fetchStarts(app), 2);
    await app.click('#source-trigger');
    assert.equal(app.text('#temperature'), '5.6');
    assert.equal(app.text('#source-trigger'), 'pljusak');

    // The DHMZ refresh then finishes and must not overwrite the pljusak data.
    released.open();
    await app.settle();
    assert.equal(app.count('Source changed during'), 1);
    assert.equal(app.text('#temperature'), '5.6');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
});

// =============================================================================
// FAILED FIRST LOAD
// =============================================================================

test('a failed first load shows a short Croatian message and logs the details', async () => {
    const app = await startDhmz({ handlers: { dhmz: 'abort' } });

    assert.ok(app.visible('#error'));
    assert.equal(app.text('#error-message'), 'Učitavanje podataka nije uspjelo');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.equal(
        app.lines.filter(l => l.includes('Fetch error') && l.includes('All proxies failed'))
            .length,
        1);
});
