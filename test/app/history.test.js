/**
 * History handling for the dropdown and the map. Closing either one calls history.back(),
 * whose popstate arrives asynchronously, while the popstate handler closes whatever is
 * open when it runs. These tests close and reopen within a single task, before that
 * popstate can arrive, and check that the reopened dropdown or map stays open and that
 * the back button still closes it without leaving the app.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

const DROPDOWN = '#location-dropdown';
const MAP = '#map-modal';

/**
 * Starts the app on DHMZ and counts the history.back() calls it makes.
 * @returns {Promise<App>} The app, with the count as `app.backs()`
 */
async function start() {
    let backs = 0;
    const app = await startApp({
        source: 'dhmz', location: 'Zagreb-Grič',
        init: window => {
            const back = window.history.back.bind(window.history);
            window.history.back = () => { backs++; back(); };
        },
    });
    assert.equal(app.text('#subtitle-value'), 'Grič');
    app.backs = () => backs;
    return app;
}

/**
 * Clicks the given elements one after another within a single task, so that nothing
 * asynchronous (such as a popstate) can happen in between, then settles.
 */
async function clickInOneTask(app, ...selectors) {
    for (const selector of selectors) app.$(selector).click();
    await app.settle();
}

/**
 * Presses the (Android) back button and checks that it closes the overlay while staying
 * in the app.
 */
async function backCloses(app, overlay) {
    const url = app.window.location.href;
    await app.back();
    assert.ok(!app.visible(overlay));
    assert.equal(app.window.location.href, url);
    assert.equal(app.text('#temperature'), '5.2');
}

// =============================================================================
// TESTS
// =============================================================================

describe('reopening before the popstate of a close arrives', () => {
    test('dropdown closed and reopened in one task stays open', async () => {
        const app = await start();
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));

        await clickInOneTask(app, '#location-trigger', '#location-trigger');
        assert.ok(app.visible(DROPDOWN));

        await backCloses(app, DROPDOWN);
    });

    test('map opened in the same task that closes the dropdown stays open', async () => {
        const app = await start();
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));

        await clickInOneTask(app, '#location-trigger', '#map-trigger');
        assert.ok(!app.visible(DROPDOWN));
        assert.ok(app.visible(MAP));

        await backCloses(app, MAP);
    });

    test('map closed and reopened in one task stays open', async () => {
        const app = await start();
        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));

        await clickInOneTask(app, '#map-close', '#map-trigger');
        assert.ok(app.visible(MAP));

        await backCloses(app, MAP);
    });

    test('dropdown opened in the same task that closes the map stays open', async () => {
        const app = await start();
        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));

        await clickInOneTask(app, '#map-close', '#location-trigger');
        assert.ok(!app.visible(MAP));
        assert.ok(app.visible(DROPDOWN));

        await backCloses(app, DROPDOWN);
    });

    test('dropdown closed, reopened and closed again in one task leaves no entry',
        async () => {
            const app = await start();
            const baseState = app.window.history.state;
            const baseLength = app.window.history.length;
            await app.click('#location-trigger');
            assert.ok(app.visible(DROPDOWN));

            await clickInOneTask(app, '#location-trigger', '#location-trigger',
                '#location-trigger');
            assert.ok(!app.visible(DROPDOWN));
            // Back on the app's own entry, so the next back leaves the app as it should
            // with nothing open.
            assert.deepEqual(app.window.history.state, baseState);
            assert.equal(app.historyIndex, 0);
            assert.ok(baseLength >= 1);

            await app.click('#location-trigger');
            assert.ok(app.visible(DROPDOWN));
            await backCloses(app, DROPDOWN);
        });

    test('reopened dropdown handing over to the map in one task', async () => {
        const app = await start();
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));

        await clickInOneTask(app, '#location-trigger', '#location-trigger',
            '.location-option.map-option');
        assert.ok(!app.visible(DROPDOWN));
        assert.ok(app.visible(MAP));

        await backCloses(app, MAP);
    });
});

test('control: back closes the dropdown and then the map without leaving the app',
    async () => {
        const app = await start();
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));
        await backCloses(app, DROPDOWN);

        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));
        await backCloses(app, MAP);

        // Dropdown -> map keeps a single history entry, so one back closes the map.
        await app.click('#location-trigger');
        await app.click('.location-option.map-option');
        assert.ok(app.visible(MAP));
        await backCloses(app, MAP);
        assert.equal(app.historyIndex, 0);
    });

describe('the map button with the dropdown open', () => {
    test('leaves only the map open, and back then closes it with nothing open', async () => {
        const app = await start();
        const baseState = app.window.history.state;
        await app.click('#location-trigger');
        assert.ok(app.visible(DROPDOWN));

        await app.click('#map-trigger');
        assert.ok(app.visible(MAP));
        assert.ok(!app.visible(DROPDOWN));

        await backCloses(app, MAP);
        assert.ok(!app.visible(DROPDOWN));
        // Back on the app's own entry, so the next back leaves the app as it should with
        // nothing open.
        assert.deepEqual(app.window.history.state, baseState);
        assert.equal(app.historyIndex, 0);
    });

    test('leaves only the map open, and its close button then leaves back working',
        async () => {
            const app = await start();
            const baseState = app.window.history.state;
            await app.click('#location-trigger');
            await app.click('#map-trigger');
            assert.ok(app.visible(MAP));
            assert.ok(!app.visible(DROPDOWN));

            await app.click('#map-close');
            assert.ok(!app.visible(MAP));
            assert.ok(!app.visible(DROPDOWN));
            assert.equal(app.backs(), 1);
            assert.deepEqual(app.window.history.state, baseState);
            assert.equal(app.historyIndex, 0);

            await app.click('#location-trigger');
            assert.ok(app.visible(DROPDOWN));
            await backCloses(app, DROPDOWN);
        });

    test('opened while the back of a closed map is pending, back closes the map',
        async () => {
            const app = await start();
            const baseState = app.window.history.state;
            await app.click('#map-trigger');
            assert.ok(app.visible(MAP));

            // Close the map, open the dropdown and press the map button, all before the
            // popstate of the close arrives.
            await clickInOneTask(app, '#map-close', '#location-trigger', '#map-trigger');
            assert.ok(!app.visible(DROPDOWN));
            assert.ok(app.visible(MAP));

            await backCloses(app, MAP);
            assert.ok(!app.visible(DROPDOWN));
            assert.deepEqual(app.window.history.state, baseState);
            assert.equal(app.historyIndex, 0);
        });
});
