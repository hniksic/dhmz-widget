/**
 * The periodic auto-refresh: it runs every 15 minutes while the page is visible, is
 * skipped while the page is hidden, and the return to the foreground refreshes stale
 * data.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, MINUTE } from './harness.js';

/** Starts the app on DHMZ. */
async function start() {
    const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič' });
    assert.equal(app.text('#temperature'), '5.2');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    return app;
}

/** Number of weather fetches started so far. */
function fetches(app) {
    return app.count('Fetching from');
}

test('control: a visible page refreshes every 15 minutes', async () => {
    const app = await start();
    assert.equal(fetches(app), 1);

    await app.advance(15 * MINUTE - 1);
    assert.equal(fetches(app), 1);
    await app.advance(1);
    assert.equal(fetches(app), 2);
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    await app.advance(15 * MINUTE);
    assert.equal(fetches(app), 3);
});

test('a hidden page does not refresh on the interval', async () => {
    const app = await start();
    assert.equal(fetches(app), 1);

    await app.setVisibility('hidden');
    await app.advance(45 * MINUTE + 1000);
    assert.equal(fetches(app), 1);

    // Coming back with data older than a minute refreshes once.
    await app.setVisibility('visible');
    assert.equal(fetches(app), 2);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
});
