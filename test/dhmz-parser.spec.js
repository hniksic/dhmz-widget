/**
 * DHMZ parser robustness against malformed data and foreign timezones. These run in the
 * browser because the parser depends on DOMParser.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, DHMZ_STATIONS, dhmzXml, mockNetwork, seedStorage, stubGeolocation, zagrebParts
} from './helpers.js';

const HOUR = 60 * 60 * 1000;

async function load(page, xml) {
    await mockNetwork(page, { dhmz: xml });
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#title')).toHaveText('Zagreb');
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
}

test('a non-numeric DHMZ temperature is never displayed as NaN', async ({ page }) => {
    const stations = DHMZ_STATIONS.map(s =>
        s.name === 'Zagreb-Grič' ? { ...s, temp: 'n/a' } : s);
    await load(page, dhmzXml({ stations }));
    await expect(page.locator('#temperature')).not.toContainText('NaN');
});

test('a malformed DHMZ hour is never displayed as NaN', async ({ page }) => {
    const xml = dhmzXml().replace(/<Termin>\d+<\/Termin>/, '<Termin>??</Termin>');
    await load(page, xml);
    await expect(page.locator('#time')).not.toContainText('NaN');
});

test('a DHMZ station named __proto__ is listed like any other', async ({ page }) => {
    const stations = [...DHMZ_STATIONS, { ...DHMZ_STATIONS[2], name: '__proto__' }];
    await load(page, dhmzXml({ stations }));
    await expect(page.locator('.location-option[data-value="__proto__"]')).toHaveCount(1);
    await expect(page.locator('.location-option[data-value="Split-Marjan"]')).toHaveCount(1);
});

test.describe('device in the Zagreb timezone', () => {
    test('control: three-hour-old DHMZ data is marked stale', async ({ page }) => {
        await load(page, dhmzXml({ time: new Date(Date.now() - 3 * HOUR) }));
        await expect(page.locator('#time')).toHaveClass(/stale/);
    });
});

test.describe('device in another timezone', () => {
    test.use({ timezoneId: 'America/New_York' });

    test('three-hour-old DHMZ data is marked stale', async ({ page }) => {
        await load(page, dhmzXml({ time: new Date(Date.now() - 3 * HOUR) }));
        await expect(page.locator('#time')).toHaveClass(/stale/);
    });

    test('the DHMZ time label shows the Zagreb hour', async ({ page }) => {
        const time = new Date(Date.now() - 3 * HOUR);
        await load(page, dhmzXml({ time }));
        await expect(page.locator('#time')).toHaveText(`${Number(zagrebParts(time).hour)}h`);
    });
});
