/**
 * The `source` URL parameter after a source switch made while the map or the dropdown is
 * open. The overlays have history entries of their own, and closing one goes back to
 * the entry below it. The URL left after the overlay closes must name the source that
 * is shown, since on startup the parameter overrides the saved choice.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, gate, pljusakHtml } from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

const DROPDOWN = '#location-dropdown';
const MAP = '#map-modal';
const TEMPERATURE = { dhmz: '5.2', pljusak: '5.6' };

/**
 * Starts the app with the given `source` URL parameter, the same source saved, and its
 * Zagreb station selected.
 * @param {'dhmz'|'pljusak'} source
 * @param {Object} [options]
 * @param {boolean} [options.holdPljusak] - Hold the pljusak answers until the test calls
 *        `app.releasePljusak()`
 * @returns {Promise<App>} The app. `app.holdBacks()` makes the effect of the app's
 *          history.back() calls wait until `app.releaseBacks()`, so that a back is still
 *          pending while the test does something else.
 */
async function start(source, { holdPljusak = false } = {}) {
    const pljusak = gate();
    if (!holdPljusak) pljusak.open();
    let holding = false;
    let held = 0;
    let back;
    const app = await startApp({
        url: `https://widget.test/index.html?source=${source}`,
        source, location: source === 'dhmz' ? 'Zagreb-Grič' : 'Zagreb, Trešnjevka',
        handlers: {
            pljusak: async () => {
                await pljusak.promise;
                return pljusakHtml();
            },
        },
        init: window => {
            back = window.history.back.bind(window.history);
            window.history.back = () => {
                if (holding) held++;
                else back();
            };
        },
    });
    assert.equal(app.text('#temperature'), TEMPERATURE[source]);
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    app.releasePljusak = async () => {
        pljusak.open();
        await app.settle();
    };
    app.holdBacks = () => { holding = true; };
    app.releaseBacks = async () => {
        holding = false;
        for (; held > 0; held--) back();
        await app.settle();
    };
    return app;
}

/** Checks that a switch to `source` has been committed. */
function assertSwitched(app, source) {
    assert.equal(app.text('#temperature'), TEMPERATURE[source]);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.equal(app.window.localStorage.getItem('weather-source'), source);
}

/** Reloads the page and checks that it starts on `source`. */
async function assertReloadShows(app, source) {
    const reloaded = await app.reload();
    assert.equal(reloaded.text('#source-trigger'), source === 'dhmz' ? 'DHMZ' : 'pljusak');
    assert.equal(reloaded.text('#temperature'), TEMPERATURE[source]);
}

// =============================================================================
// TESTS
// =============================================================================

describe('source switched while an overlay is open', () => {
    test('in the map, then the map closed with its button', async () => {
        const app = await start('dhmz');
        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));
        await app.click('#map-source');
        assertSwitched(app, 'pljusak');

        await app.click('#map-close');
        assert.ok(!app.visible(MAP));
        // pljusak is the default source, which the URL leaves out.
        assert.equal(app.urlSource, null);
        await assertReloadShows(app, 'pljusak');
    });

    test('in the map, then the map closed with the back button', async () => {
        const app = await start('pljusak');
        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));
        await app.click('#map-source');
        assertSwitched(app, 'dhmz');

        await app.back();
        assert.ok(!app.visible(MAP));
        assert.equal(app.urlSource, 'dhmz');
        await assertReloadShows(app, 'dhmz');
    });

    test('completing while the dropdown is open, then the dropdown closed', async () => {
        const app = await start('dhmz', { holdPljusak: true });
        await app.click('#source-trigger');
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));
        await app.releasePljusak();
        assertSwitched(app, 'pljusak');
        assert.ok(app.visible(DROPDOWN));

        await app.press('Escape');
        assert.ok(!app.visible(DROPDOWN));
        assert.equal(app.urlSource, null);
        await assertReloadShows(app, 'pljusak');
    });

    test('completing while the back of the closed map is pending and the dropdown is open',
        async () => {
            const app = await start('dhmz', { holdPljusak: true });
            let popstates = 0;
            app.window.addEventListener('popstate', () => { popstates++; });
            await app.click('#map-trigger');
            assert.ok(app.visible(MAP));
            await app.click('#map-source');

            // Close the map with its back still pending, open the dropdown, and let the
            // switch complete before that back arrives.
            app.holdBacks();
            await app.click('#map-close');
            await app.click('#location-trigger');
            assert.ok(app.visible(DROPDOWN));
            await app.releasePljusak();
            assertSwitched(app, 'pljusak');
            assert.equal(popstates, 0);
            await app.releaseBacks();
            assert.equal(popstates, 1);
            assert.ok(app.visible(DROPDOWN));

            await app.back();
            assert.ok(!app.visible(DROPDOWN));
            assert.equal(app.urlSource, null);
            await assertReloadShows(app, 'pljusak');
        });
});
