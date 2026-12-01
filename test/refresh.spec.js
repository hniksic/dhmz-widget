/**
 * The periodic auto-refresh: it runs every 15 minutes while the page is visible, is
 * skipped while the page is hidden, and the return to the foreground refreshes stale
 * data.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, mockNetwork, seedStorage, stubGeolocation, collectConsole,
} from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * Lets the test switch the page between visible and hidden by overriding
 * `document.visibilityState` and `document.hidden` and dispatching `visibilitychange`.
 */
async function controlVisibility(page) {
    await page.addInitScript(() => {
        let state = 'visible';
        Object.defineProperty(document, 'visibilityState', {
            configurable: true, get: () => state,
        });
        Object.defineProperty(document, 'hidden', {
            configurable: true, get: () => state === 'hidden',
        });
        window.__setVisibility = (s) => {
            state = s;
            document.dispatchEvent(new Event('visibilitychange'));
        };
    });
}

function setVisibility(page, state) {
    return page.evaluate(s => window.__setVisibility(s), state);
}

/**
 * Loads DHMZ with the page clock installed and waits for the first render.
 * @returns {Promise<() => number>} Number of weather fetches started so far. Fetches are
 *          counted rather than requests, because a fetch may go to more than one proxy
 *          when the clock jumps past the hedging delay.
 */
async function load(page) {
    const lines = collectConsole(page);
    await page.clock.install();
    await controlVisibility(page);
    await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#temperature')).toHaveText('5.2');
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
    return () => lines.filter(l => l.includes('Fetching from')).length;
}

// =============================================================================
// TESTS
// =============================================================================

test('control: a visible page refreshes every 15 minutes', async ({ page }) => {
    const fetches = await load(page);
    expect(fetches()).toBe(1);

    await page.clock.runFor('15:01');
    await expect.poll(fetches).toBe(2);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

    await page.clock.runFor('15:00');
    await expect.poll(fetches).toBe(3);
});

test('a hidden page does not refresh on the interval', async ({ page }) => {
    const fetches = await load(page);
    expect(fetches()).toBe(1);

    await setVisibility(page, 'hidden');
    await page.clock.runFor('45:01');
    // Console messages reach the test asynchronously; give the log line of any fetch the
    // timer started a moment to arrive.
    await page.waitForTimeout(300);
    expect(fetches()).toBe(1);

    // Coming back with data older than a minute refreshes once.
    await setVisibility(page, 'visible');
    await expect.poll(fetches).toBe(2);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
});
