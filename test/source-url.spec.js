/**
 * The `source` URL parameter after a source switch made while the map or the dropdown is
 * open. The overlays have history entries of their own, and closing one goes back to
 * the entry below it. The URL left after the overlay closes must name the source that
 * is shown, since on startup the parameter overrides the saved choice.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, mockNetwork, seedStorage, stubGeolocation, pljusakHtml,
} from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * Counts history.back() calls and popstate events, and lets a test delay the effect of
 * history.back() by setting `window.__backDelay` (milliseconds), so that the app's
 * back is still pending while the test does something else.
 */
async function instrumentHistory(page) {
    await page.addInitScript(() => {
        const hist = { backs: 0, popstates: 0 };
        window.__hist = hist;
        window.__backDelay = 0;
        const back = history.back.bind(history);
        history.back = () => {
            hist.backs++;
            if (window.__backDelay > 0) setTimeout(back, window.__backDelay);
            else back();
        };
        window.addEventListener('popstate', () => { hist.popstates++; });
    });
}

/** Waits until every history.back() issued by the app has delivered its popstate. */
async function settleHistory(page) {
    await expect.poll(() => page.evaluate(() => __hist.backs === __hist.popstates)).toBe(true);
}

/**
 * Loads the app with the given `source` URL parameter, the same source saved, and its
 * Zagreb station selected, and waits for the first render.
 * @returns {Promise<() => void>} Releases the held pljusak requests, if `holdPljusak`
 */
async function load(page, source, { holdPljusak = false } = {}) {
    let release = () => {};
    const released = holdPljusak ? new Promise(r => { release = r; }) : null;
    await instrumentHistory(page);
    await mockNetwork(page, {
        pljusak: async () => {
            await released;
            return pljusakHtml();
        },
    });
    await seedStorage(page, {
        source, location: source === 'dhmz' ? 'Zagreb-Grič' : 'Zagreb, Trešnjevka',
    });
    await stubGeolocation(page, 'denied');
    await page.goto(`${APP_URL}?source=${source}`);
    await expect(page.locator('#temperature')).toHaveText(source === 'dhmz' ? '5.2' : '5.6');
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
    return release;
}

/** Waits until a switch to `source` has been committed. */
async function switched(page, source) {
    await expect(page.locator('#temperature')).toHaveText(source === 'dhmz' ? '5.2' : '5.6');
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('weather-source')))
        .toBe(source);
}

/** The `source` parameter of the page's current URL, or null. */
function urlSource(page) {
    return new URL(page.url()).searchParams.get('source');
}

/**
 * Reloads the page and checks that it starts on `source`. The page sometimes starts the
 * reload with an empty localStorage, even though the same storage was intact before the
 * reload, so the saved settings are carried over explicitly, as a device would keep them.
 */
async function reloadShows(page, source) {
    const saved = await page.evaluate(() => ({ ...localStorage }));
    await page.addInitScript(saved => {
        for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
    }, saved);
    await page.reload();
    await expect(page.locator('#source-trigger'))
        .toHaveText(source === 'dhmz' ? 'DHMZ' : 'pljusak');
    await expect(page.locator('#temperature')).toHaveText(source === 'dhmz' ? '5.2' : '5.6');
}

const dropdown = page => page.locator('#location-dropdown');
const map = page => page.locator('#map-modal');

// =============================================================================
// TESTS
// =============================================================================

test.describe('source switched while an overlay is open', () => {
    test('in the map, then the map closed with its button', async ({ page }) => {
        await load(page, 'dhmz');
        await page.locator('#map-trigger').click();
        await expect(map(page)).toBeVisible();
        await page.locator('#map-source').click();
        await switched(page, 'pljusak');

        await page.locator('#map-close').click();
        await settleHistory(page);
        await expect(map(page)).toBeHidden();
        // pljusak is the default source, which the URL leaves out.
        expect(urlSource(page)).toBe(null);
        await reloadShows(page, 'pljusak');
    });

    test('in the map, then the map closed with the back button', async ({ page }) => {
        await load(page, 'pljusak');
        await page.locator('#map-trigger').click();
        await expect(map(page)).toBeVisible();
        await page.locator('#map-source').click();
        await switched(page, 'dhmz');

        await page.goBack({ waitUntil: 'commit' }).catch(() => {});
        await expect(map(page)).toBeHidden();
        expect(urlSource(page)).toBe('dhmz');
        await reloadShows(page, 'dhmz');
    });

    test('completing while the dropdown is open, then the dropdown closed',
        async ({ page }) => {
            const release = await load(page, 'dhmz', { holdPljusak: true });
            await page.locator('#source-trigger').click();
            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();
            release();
            await switched(page, 'pljusak');
            await expect(dropdown(page)).toBeVisible();

            await page.keyboard.press('Escape');
            await settleHistory(page);
            await expect(dropdown(page)).toBeHidden();
            expect(urlSource(page)).toBe(null);
            await reloadShows(page, 'pljusak');
        });

    test('completing while the back of the closed map is pending and the dropdown is open',
        async ({ page }) => {
            const release = await load(page, 'dhmz', { holdPljusak: true });
            await page.locator('#map-trigger').click();
            await expect(map(page)).toBeVisible();
            await page.locator('#map-source').click();

            // Close the map with its back still pending, open the dropdown, and let the
            // switch complete before that back arrives.
            await page.evaluate(() => { window.__backDelay = 2000; });
            await page.locator('#map-close').click();
            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();
            release();
            await switched(page, 'pljusak');
            expect(await page.evaluate(() => __hist.popstates)).toBe(0);
            await page.evaluate(() => { window.__backDelay = 0; });
            await settleHistory(page);
            await expect(dropdown(page)).toBeVisible();

            await page.goBack({ waitUntil: 'commit' }).catch(() => {});
            await expect(dropdown(page)).toBeHidden();
            expect(urlSource(page)).toBe(null);
            await reloadShows(page, 'pljusak');
        });
});
