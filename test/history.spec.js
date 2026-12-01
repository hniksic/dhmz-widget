/**
 * History handling for the dropdown and the map. Closing either one calls history.back(),
 * whose popstate arrives asynchronously, while the popstate handler closes whatever is
 * open when it runs. These tests close and reopen within a single task, before that
 * popstate can arrive, and check that the reopened dropdown or map stays open and that
 * the back button still closes it without leaving the app.
 */

import { test, expect } from '@playwright/test';
import { APP_URL, mockNetwork, seedStorage, stubGeolocation } from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * Records history.pushState/replaceState/back calls and popstate events into
 * `window.__hist.log`, without changing their behavior.
 */
async function instrumentHistory(page) {
    await page.addInitScript(() => {
        const hist = { log: [], backs: 0, popstates: 0 };
        window.__hist = hist;
        const push = history.pushState.bind(history);
        const replace = history.replaceState.bind(history);
        const back = history.back.bind(history);
        history.pushState = (...args) => { hist.log.push('pushState'); return push(...args); };
        history.replaceState = (...args) => {
            hist.log.push('replaceState');
            return replace(...args);
        };
        history.back = () => { hist.log.push('back'); hist.backs++; return back(); };
        window.addEventListener('popstate', () => {
            hist.log.push('popstate');
            hist.popstates++;
        });
    });
}

/**
 * Waits until every history.back() issued by the app has delivered its popstate, then a
 * little longer for any stray event.
 */
async function settleHistory(page) {
    await expect.poll(() => page.evaluate(() => __hist.backs === __hist.popstates)).toBe(true);
    await page.waitForTimeout(200);
}

/** Loads DHMZ data and waits for the first render. */
async function load(page) {
    await instrumentHistory(page);
    await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#subtitle-value')).toHaveText('Grič');
}

/** Clicks the given elements one after another within a single task. */
function clickInOneTask(page, ...ids) {
    return page.evaluate(ids => {
        for (const id of ids) document.getElementById(id).click();
    }, ids);
}

/**
 * Presses the (Android) back button and checks that it closes `locator` while staying in
 * the app.
 */
async function backCloses(page, locator) {
    await page.goBack({ waitUntil: 'commit' }).catch(() => {});
    await expect(locator).toBeHidden();
    expect(page.url()).toBe(APP_URL);
    await expect(page.locator('#temperature')).toHaveText('5.2');
}

const dropdown = page => page.locator('#location-dropdown');
const map = page => page.locator('#map-modal');

// =============================================================================
// TESTS
// =============================================================================

test.describe('reopening before the popstate of a close arrives', () => {
    test('dropdown closed and reopened in one task stays open', async ({ page }) => {
        await load(page);
        await page.locator('#location-trigger').click();
        await expect(dropdown(page)).toBeVisible();

        await clickInOneTask(page, 'location-trigger', 'location-trigger');
        await settleHistory(page);
        test.info().annotations.push({
            type: 'history log', description: (await page.evaluate(() => __hist.log)).join(', '),
        });
        await expect(dropdown(page)).toBeVisible();

        await backCloses(page, dropdown(page));
    });

    test('map opened in the same task that closes the dropdown stays open',
        async ({ page }) => {
            await load(page);
            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();

            await clickInOneTask(page, 'location-trigger', 'map-trigger');
            await settleHistory(page);
            test.info().annotations.push({
                type: 'history log',
                description: (await page.evaluate(() => __hist.log)).join(', '),
            });
            await expect(dropdown(page)).toBeHidden();
            await expect(map(page)).toBeVisible();

            await backCloses(page, map(page));
        });

    test('map closed and reopened in one task stays open', async ({ page }) => {
        await load(page);
        await page.locator('#map-trigger').click();
        await expect(map(page)).toBeVisible();

        await clickInOneTask(page, 'map-close', 'map-trigger');
        await settleHistory(page);
        test.info().annotations.push({
            type: 'history log', description: (await page.evaluate(() => __hist.log)).join(', '),
        });
        await expect(map(page)).toBeVisible();

        await backCloses(page, map(page));
    });

    test('dropdown opened in the same task that closes the map stays open',
        async ({ page }) => {
            await load(page);
            await page.locator('#map-trigger').click();
            await expect(map(page)).toBeVisible();

            await clickInOneTask(page, 'map-close', 'location-trigger');
            await settleHistory(page);
            test.info().annotations.push({
                type: 'history log',
                description: (await page.evaluate(() => __hist.log)).join(', '),
            });
            await expect(map(page)).toBeHidden();
            await expect(dropdown(page)).toBeVisible();

            await backCloses(page, dropdown(page));
        });

    test('dropdown closed, reopened and closed again in one task leaves no entry',
        async ({ page }) => {
            await load(page);
            const baseState = await page.evaluate(() => history.state);
            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();

            await clickInOneTask(page, 'location-trigger', 'location-trigger',
                'location-trigger');
            await settleHistory(page);
            await expect(dropdown(page)).toBeHidden();
            // Back on the app's own entry, so the next back leaves the app as it should
            // with nothing open.
            expect(await page.evaluate(() => history.state)).toEqual(baseState);

            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();
            await backCloses(page, dropdown(page));
        });

    test('reopened dropdown handing over to the map in one task', async ({ page }) => {
        await load(page);
        await page.locator('#location-trigger').click();
        await expect(dropdown(page)).toBeVisible();

        await page.evaluate(() => {
            document.getElementById('location-trigger').click();
            document.getElementById('location-trigger').click();
            document.querySelector('.location-option.map-option').click();
        });
        await settleHistory(page);
        await expect(dropdown(page)).toBeHidden();
        await expect(map(page)).toBeVisible();

        await backCloses(page, map(page));
    });
});

test('control: back closes the dropdown and then the map without leaving the app',
    async ({ page }) => {
        await load(page);
        await page.locator('#location-trigger').click();
        await expect(dropdown(page)).toBeVisible();
        await backCloses(page, dropdown(page));

        await page.locator('#map-trigger').click();
        await expect(map(page)).toBeVisible();
        await backCloses(page, map(page));

        // Dropdown -> map keeps a single history entry, so one back closes the map.
        await page.locator('#location-trigger').click();
        await page.locator('.location-option.map-option').click();
        await expect(map(page)).toBeVisible();
        await backCloses(page, map(page));
    });

test.describe('the map button with the dropdown open', () => {
    test('leaves only the map open, and back then closes it with nothing open',
        async ({ page }) => {
            await load(page);
            const baseState = await page.evaluate(() => history.state);
            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();

            await page.locator('#map-trigger').click();
            await expect(map(page)).toBeVisible();
            await expect(dropdown(page)).toBeHidden();

            await backCloses(page, map(page));
            await expect(dropdown(page)).toBeHidden();
            // Back on the app's own entry, so the next back leaves the app as it should
            // with nothing open.
            expect(await page.evaluate(() => history.state)).toEqual(baseState);
        });

    test('leaves only the map open, and its close button then leaves back working',
        async ({ page }) => {
            await load(page);
            const baseState = await page.evaluate(() => history.state);
            await page.locator('#location-trigger').click();
            await page.locator('#map-trigger').click();
            await expect(map(page)).toBeVisible();
            await expect(dropdown(page)).toBeHidden();

            await page.locator('#map-close').click();
            await settleHistory(page);
            await expect(map(page)).toBeHidden();
            await expect(dropdown(page)).toBeHidden();
            expect(await page.evaluate(() => __hist.backs)).toBe(1);
            expect(await page.evaluate(() => history.state)).toEqual(baseState);

            await page.locator('#location-trigger').click();
            await expect(dropdown(page)).toBeVisible();
            await backCloses(page, dropdown(page));
        });

    test('opened while the back of a closed map is pending, back closes the map',
        async ({ page }) => {
            await load(page);
            const baseState = await page.evaluate(() => history.state);
            await page.locator('#map-trigger').click();
            await expect(map(page)).toBeVisible();

            // Close the map, open the dropdown and press the map button, all before the
            // popstate of the close arrives.
            await clickInOneTask(page, 'map-close', 'location-trigger', 'map-trigger');
            await settleHistory(page);
            await expect(dropdown(page)).toBeHidden();
            await expect(map(page)).toBeVisible();

            await backCloses(page, map(page));
            await expect(dropdown(page)).toBeHidden();
            expect(await page.evaluate(() => history.state)).toEqual(baseState);
        });
});
