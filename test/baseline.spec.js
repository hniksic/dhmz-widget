/**
 * Baseline: the app renders mocked data from both sources. If these fail, the harness is
 * broken and no other browser test result can be trusted.
 */

import { test, expect } from '@playwright/test';
import { APP_URL, mockNetwork, seedStorage, stubGeolocation, collectConsole } from './helpers.js';

test('renders a DHMZ station', async ({ page }) => {
    const requests = await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    await expect(page.locator('#title')).toHaveText('Zagreb');
    await expect(page.locator('#subtitle-value')).toHaveText('Grič');
    await expect(page.locator('#temperature')).toHaveText('5.2');
    await expect(page.locator('#humidity')).toHaveText('80');
    await expect(page.locator('#source-trigger')).toHaveText('DHMZ');
    expect(requests.filter(r => r.upstream === 'dhmz')).toHaveLength(1);
    expect(requests[0].proxy).toBe('morestina');
});

test('renders a pljusak station with the Open-Meteo condition', async ({ page }) => {
    const console_ = collectConsole(page);
    const requests = await mockNetwork(page);
    await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    await expect(page.locator('#title')).toHaveText('Zagreb');
    await expect(page.locator('#subtitle-value')).toHaveText('Trešnjevka');
    await expect(page.locator('#temperature')).toHaveText('5.6');
    await expect(page.locator('#humidity')).toHaveText('78');
    await expect.poll(() => requests.some(r => r.upstream === 'openMeteo')).toBe(true);
    await expect.poll(() => console_.some(l => l.includes('Loaded 3 stations'))).toBe(true);
});

test('nearest station follows the stubbed geolocation', async ({ page }) => {
    await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Najbliža' });
    await stubGeolocation(page, { lat: 43.51, lon: 16.44 });
    await page.goto(APP_URL);

    await expect(page.locator('#title')).toHaveText('Split');
    await expect(page.locator('#temperature')).toHaveText('14.1');
});
