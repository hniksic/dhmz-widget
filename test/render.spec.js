/**
 * Render-path checks: rendering around the Open-Meteo request, the "unchanged data"
 * skip, the condition line, the forecast link lookup, and the time label.
 *
 * Tests marked "control" run the same scenario without the fault, to show that the
 * selectors, fixtures and mocks are sound.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, mockNetwork, seedStorage, stubGeolocation, collectConsole,
    dhmzXml, pljusakHtml, zagrebParts,
} from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** A promise that a mock handler can wait on until the test opens it. */
function makeGate() {
    let open;
    const promise = new Promise(resolve => { open = resolve; });
    return { promise, open };
}

/** Gates created by the current test; all are opened afterwards so no route hangs. */
let gates = [];
function gate() {
    const g = makeGate();
    gates.push(g);
    return g;
}
test.afterEach(() => {
    gates.forEach(g => g.open());
    gates = [];
});

/** Number of console lines containing `text`. */
function count(lines, text) {
    return lines.filter(l => l.includes(text)).length;
}

/** Number of render decisions so far (either a render or an "unchanged" skip). */
function decisions(lines) {
    return count(lines, 'Displaying:') + count(lines, 'Data unchanged, skipping render');
}

/** Triggers the throttled focus refresh (the page clock must be >60s past the last). */
async function focusRefresh(page) {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

function openMeteoReply(code = 3) {
    return {
        contentType: 'application/json',
        body: JSON.stringify({ current: { weather_code: code } }),
    };
}

const YRNO_FOUND = {
    contentType: 'application/json',
    body: JSON.stringify({
        _embedded: {
            location: [{ id: '2-3186886', position: { lat: 45.815, lon: 15.978 } }],
        },
    }),
};
const YRNO_NAMED_URL = 'https://www.yr.no/en/forecast/daily-table/2-3186886';
const GRIC_FALLBACK_URL = 'https://www.yr.no/en/forecast/daily-table/45.8140,15.9720';
const SPLIT_FALLBACK_URL = 'https://www.yr.no/en/forecast/daily-table/43.5080,16.4260';

const NOMINATIM_FOUND = {
    contentType: 'application/json',
    body: JSON.stringify({ address: { suburb: 'Gornji Grad', city: 'Zagreb' } }),
};

/** 10:20 Zagreb wall-clock time (CET); DHMZ data for it carries Termin 10. */
const T0 = new Date('2026-12-01T10:20:00+01:00').getTime();

// =============================================================================
// Rendering around the Open-Meteo request
// =============================================================================

test('pljusak details do not wait for Open-Meteo', async ({ page }) => {
    const openMeteo = gate();
    const requests = await mockNetwork(page, {
        openMeteo: async () => { await openMeteo.promise; return openMeteoReply(); },
    });
    await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    // The synchronous part of render() has run and Open-Meteo has been asked.
    await expect(page.locator('#temperature')).toHaveText('5.6');
    await expect.poll(() => requests.some(r => r.upstream === 'openMeteo')).toBe(true);

    // Open-Meteo is still pending; the station's own values should already be shown.
    await expect.soft(page.locator('#humidity-container')).not.toHaveClass(/empty/,
        { timeout: 2000 });
    await expect.soft(page.locator('#pressure-container')).not.toHaveClass(/empty/,
        { timeout: 100 });
    await expect.soft(page.locator('#wind-container')).not.toHaveClass(/empty/,
        { timeout: 100 });
    await expect.soft(page.locator('#forecast-link')).toBeVisible({ timeout: 100 });

    // Once Open-Meteo answers the details do appear, so the selectors above are right and
    // the only thing they were waiting for is the Open-Meteo response.
    openMeteo.open();
    await expect(page.locator('#humidity-container')).not.toHaveClass(/empty/);
    await expect(page.locator('#humidity')).toHaveText('78');
    await expect(page.locator('#wind')).toHaveText('1.8 m/s NE');
});

test('a stale render does not overwrite a newer one', async ({ page }) => {
    const lines = collectConsole(page);
    const firstOpenMeteo = gate();
    const requests = await mockNetwork(page, {
        openMeteo: async ({ n }) => {
            if (n === 1) await firstOpenMeteo.promise;
            return openMeteoReply();
        },
    });
    await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    // Station X (Trešnjevka) is rendering and stuck on its Open-Meteo request.
    await expect(page.locator('#temperature')).toHaveText('5.6');
    await expect.poll(() => requests.filter(r => r.upstream === 'openMeteo').length)
        .toBe(1);

    // Switch to station Y (Žnjan), whose Open-Meteo request answers at once.
    await page.locator('#location-trigger').click();
    await page.locator('.location-option[data-value="Split, Žnjan"]').click();
    await expect(page.locator('#title')).toHaveText('Split');
    await expect(page.locator('#temperature')).toHaveText('14.4');
    await expect(page.locator('#humidity')).toHaveText('60');
    await expect(page.locator('#forecast-link')).toBeVisible();
    await expect.poll(() => count(lines, 'Weather: WMO')).toBe(1);
    const conditionY = await page.locator('#condition').textContent();

    // Let X's render resume. Open-Meteo is the last thing a render waits for, so once
    // X's answer has been processed (logged, or failed if it timed out), X's writes (if
    // any) are done.
    firstOpenMeteo.open();
    await expect.poll(() => count(lines, 'Weather: WMO')
        + count(lines, 'Failed to fetch weather')).toBe(2);
    // Wait for X's yr.no lookup to finish too (Y's ended the same way earlier), so that
    // the forecast link check below sees the final state.
    await expect.poll(() => count(lines, 'yr.no: no close match')).toBe(2);

    await expect.soft(page.locator('#condition')).toHaveText(conditionY,
        { timeout: 500 });
    await expect.soft(page.locator('#title')).toHaveText('Split', { timeout: 500 });
    await expect.soft(page.locator('#temperature')).toHaveText('14.4', { timeout: 500 });
    await expect.soft(page.locator('#humidity')).toHaveText('60', { timeout: 500 });
    await expect.soft(page.locator('#pressure')).toHaveText('1013', { timeout: 500 });
    await expect.soft(page.locator('#wind')).toHaveText('4.2 m/s SE', { timeout: 500 });
    await expect.soft(page.locator('#forecast-link')).toBeVisible({ timeout: 2000 });
});

test('an error shown while a render waits for Open-Meteo stays up',
    async ({ page }) => {
        const lines = collectConsole(page);
        const openMeteo = gate();
        const requests = await mockNetwork(page, {
            openMeteo: async () => { await openMeteo.promise; return openMeteoReply(); },
        });
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        // The station is rendering and waiting on Open-Meteo.
        await expect(page.locator('#temperature')).toHaveText('5.6');
        await expect.poll(() => requests.some(r => r.upstream === 'openMeteo')).toBe(true);
        const conditionBefore = await page.locator('#condition').textContent();

        // Pick "Najbliža"; geolocation is denied, so the error screen replaces the
        // weather.
        await page.locator('#location-trigger').click();
        await page.locator('.location-option[data-value="Najbliža"]').click();
        await expect(page.locator('#error')).toBeVisible();
        await expect(page.locator('#error-message'))
            .toContainText('Lokacija je onemogućena');

        // Let the superseded render resume; it must not touch the display.
        openMeteo.open();
        await expect.poll(() => count(lines, 'Weather: WMO')
            + count(lines, 'Failed to fetch weather')).toBe(1);
        await expect.soft(page.locator('#error')).toBeVisible({ timeout: 500 });
        await expect.soft(page.locator('#weather')).toBeHidden({ timeout: 500 });
        await expect.soft(page.locator('#condition')).toHaveText(conditionBefore,
            { timeout: 500 });
    });

test('control: switching stations after X finished shows Y consistently',
    async ({ page }) => {
        const requests = await mockNetwork(page);
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        await expect(page.locator('#humidity')).toHaveText('78');
        await expect(page.locator('#forecast-link')).toBeVisible();

        await page.locator('#location-trigger').click();
        await page.locator('.location-option[data-value="Split, Žnjan"]').click();
        await expect.poll(() => requests.filter(r => r.upstream === 'openMeteo').length)
            .toBe(2);

        await expect(page.locator('#title')).toHaveText('Split');
        await expect(page.locator('#temperature')).toHaveText('14.4');
        await expect(page.locator('#humidity')).toHaveText('60');
        await expect(page.locator('#pressure')).toHaveText('1013');
        await expect(page.locator('#wind')).toHaveText('4.2 m/s SE');
        await expect(page.locator('#forecast-link')).toBeVisible();
    });

// =============================================================================
// The "unchanged data" skip
// =============================================================================

/**
 * Loads pljusak with the page clock fixed at T0, then refreshes via the focus handler
 * with the clock moved forward by `advanceMs`. Both fetches return the same body.
 * Returns the console lines.
 */
async function pljusakTwoIdenticalFetches(page, advanceMs) {
    const lines = collectConsole(page);
    const body = pljusakHtml({ time: new Date(T0 - 2 * 60 * 1000) });
    const requests = await mockNetwork(page, { pljusak: () => body });
    await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
    await stubGeolocation(page, 'denied');
    await page.clock.setFixedTime(T0);
    await page.goto(APP_URL);

    await expect(page.locator('#humidity')).toHaveText('78');
    await expect.poll(() => decisions(lines)).toBe(1);

    await page.clock.setFixedTime(T0 + advanceMs);
    await focusRefresh(page);
    await expect.poll(() => requests.filter(r => r.upstream === 'pljusak').length)
        .toBe(2);
    await expect.poll(() => decisions(lines)).toBe(2);
    return lines;
}

test('pljusak: identical data on refresh skips the render', async ({ page }) => {
    // A refresh does not land on the same millisecond phase as the previous one; 234 ms
    // stands in for the arbitrary offset of a real refresh.
    const lines = await pljusakTwoIdenticalFetches(page, 61_234);
    expect.soft(count(lines, 'Data unchanged, skipping render')).toBe(1);
    expect.soft(count(lines, 'Displaying:')).toBe(1);
});

test('pljusak control: the skip triggers when both fetches share the ms phase',
    async ({ page }) => {
        // Same data, refresh exactly 61 s later: the parsed measurement times coincide.
        const lines = await pljusakTwoIdenticalFetches(page, 61_000);
        expect(count(lines, 'Data unchanged, skipping render')).toBe(1);
        expect(count(lines, 'Displaying:')).toBe(1);
    });

/**
 * Loads DHMZ with the page clock fixed at T0 and the feed reporting the 10h measurement,
 * then refreshes with the clock moved forward by `advanceMs`. With `changeData`, the
 * second fetch reports a different temperature for the same measurement hour.
 */
async function dhmzRefreshLater(page, advanceMs, { changeData = false } = {}) {
    const lines = collectConsole(page);
    const first = dhmzXml({ time: new Date(T0) });
    const changed = dhmzXml({
        time: new Date(T0),
        stations: [{
            name: 'Zagreb-Grič', lat: 45.814, lon: 15.972, temp: 6.3, humidity: 80,
            pressure: 1015.2, trend: '+0.5', windDir: 'NE', wind: 2.1,
            condition: 'oblačno',
        }],
    });
    const requests = await mockNetwork(page, {
        dhmz: ({ n }) => (changeData && n > 1 ? changed : first),
    });
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.clock.setFixedTime(T0);
    await page.goto(APP_URL);

    await expect(page.locator('#temperature')).toHaveText('5.2');
    await expect(page.locator('#time')).toHaveText('10h');
    await expect(page.locator('#time')).not.toHaveClass(/stale/);

    await page.clock.setFixedTime(T0 + advanceMs);
    await focusRefresh(page);
    await expect.poll(() => requests.filter(r => r.upstream === 'dhmz').length).toBe(2);
    await expect.poll(() => decisions(lines)).toBe(2);
    return lines;
}

test('DHMZ: unchanged data turns stale after two hours', async ({ page }) => {
    // DHMZ publishes a reading well after the hour it is stamped with, so its stale
    // threshold is two hours. The 10h reading is 2h20m old after this refresh.
    const lines = await dhmzRefreshLater(page, 2 * 60 * 60 * 1000);
    // The skip is what happens here; the label should still reflect the data's age.
    expect(count(lines, 'Data unchanged, skipping render')).toBe(1);
    await expect.soft(page.locator('#time')).toHaveText('10h', { timeout: 1000 });
    await expect.soft(page.locator('#time')).toHaveClass(/stale/, { timeout: 1000 });
});

test('DHMZ: unchanged data 90 minutes old is not stale', async ({ page }) => {
    // The 10h reading is 1h30m old after this refresh, which is normal for DHMZ.
    const lines = await dhmzRefreshLater(page, 70 * 60 * 1000);
    expect(count(lines, 'Data unchanged, skipping render')).toBe(1);
    await expect(page.locator('#time')).toHaveText('10h');
    await expect(page.locator('#time')).not.toHaveClass(/stale/);
});

test('DHMZ: unchanged data shows "staro" after 23 hours', async ({ page }) => {
    const lines = await dhmzRefreshLater(page, 24 * 60 * 60 * 1000);
    expect(count(lines, 'Data unchanged, skipping render')).toBe(1);
    await expect.soft(page.locator('#time')).toHaveText('staro', { timeout: 1000 });
    await expect.soft(page.locator('#time')).toHaveClass(/stale/, { timeout: 100 });
});

test('DHMZ control: changed data with an old timestamp is marked stale',
    async ({ page }) => {
        const lines = await dhmzRefreshLater(page, 2 * 60 * 60 * 1000,
            { changeData: true });
        expect(count(lines, 'Displaying:')).toBe(2);
        await expect(page.locator('#temperature')).toHaveText('6.3');
        await expect(page.locator('#time')).toHaveText('10h');
        await expect(page.locator('#time')).toHaveClass(/stale/);
    });

// =============================================================================
// Distance warning when the render is skipped
// =============================================================================

/**
 * Replaces navigator.geolocation with a stub that reports window.__position, which the
 * test can change between refreshes.
 */
async function stubMovableGeolocation(page, position) {
    await page.addInitScript(position => {
        window.__position = position;
        const getCurrentPosition = success => {
            setTimeout(() => success({
                coords: { latitude: window.__position.lat, longitude: window.__position.lon },
            }), 0);
        };
        Object.defineProperty(navigator, 'geolocation', {
            configurable: true,
            value: { getCurrentPosition },
        });
    }, position);
}

test('the distance warning follows the user when the nearest station is unchanged',
    async ({ page }) => {
        const lines = collectConsole(page);
        const requests = await mockNetwork(page, {
            dhmz: () => dhmzXml({ time: new Date(T0) }),
        });
        await seedStorage(page, { source: 'dhmz', location: 'Najbliža' });
        // Due west of Zagreb-Grič, which stays the nearest station: 30 km, then 50 km
        // away.
        await stubMovableGeolocation(page, { lat: 45.814, lon: 15.585 });
        await page.clock.setFixedTime(T0);
        await page.goto(APP_URL);

        await expect(page.locator('#title')).toHaveText('Zagreb');
        await expect(page.locator('#distance-warning')).toBeVisible();
        await expect(page.locator('#distance-value')).toHaveText('30');

        await page.evaluate(() => { window.__position = { lat: 45.814, lon: 15.327 }; });
        await page.clock.setFixedTime(T0 + 61_000);
        await focusRefresh(page);
        await expect.poll(() => requests.filter(r => r.upstream === 'dhmz').length).toBe(2);
        await expect.poll(() => count(lines, 'Data unchanged, skipping render'))
            .toBeGreaterThan(0);

        await expect(page.locator('#distance-value')).toHaveText('50');
        await expect(page.locator('#distance-warning')).toBeVisible();
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
        expect(count(lines, 'Displaying:')).toBe(1);
    });

// =============================================================================
// Time label on a device outside Croatia
// =============================================================================

test.describe('pljusak on a device in another timezone', () => {
    test.use({ timezoneId: 'America/New_York' });

    test('the pljusak time label shows the Zagreb wall-clock time', async ({ page }) => {
        const time = new Date(Date.now() - 2 * 60 * 1000);
        await mockNetwork(page, { pljusak: () => pljusakHtml({ time }) });
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        await expect(page.locator('#temperature')).toHaveText('5.6');
        const p = zagrebParts(time);
        await expect(page.locator('#time')).toHaveText(`${p.hour}:${p.minute}`);
    });
});

// =============================================================================
// The condition line
// =============================================================================

/** Records every distinct text #condition takes on, with a timestamp. */
async function recordConditionText(page) {
    await page.addInitScript(() => {
        window.__conditionLog = [];
        new MutationObserver(() => {
            const el = document.getElementById('condition');
            if (!el) return;
            const text = el.textContent;
            const log = window.__conditionLog;
            const last = log.length ? log[log.length - 1].text : ' ';
            if (text !== last) log.push({ text, at: Math.round(performance.now()) });
        }).observe(document, { subtree: true, childList: true, characterData: true });
    });
}

test('the pljusak condition line is set once per load', async ({ page }) => {
    const lines = collectConsole(page);
    // Thunderstorm, so the Open-Meteo-based text cannot coincide with a plain
    // temperature-based one. 500 ms is a realistic Open-Meteo latency.
    await mockNetwork(page, {
        openMeteo: () => ({ ...openMeteoReply(95), delayMs: 500 }),
    });
    await recordConditionText(page);
    await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    await expect.poll(() => count(lines, 'Weather: WMO 95')).toBe(1);
    await expect(page.locator('#humidity')).toHaveText('78');
    const log = await page.evaluate(() => window.__conditionLog);
    console.log('condition texts:', JSON.stringify(log));
    expect(log.map(e => e.text)).toHaveLength(1);
});

test('without Open-Meteo the condition line is set once from the measured values',
    async ({ page }) => {
        const lines = collectConsole(page);
        await mockNetwork(page, { openMeteo: { status: 500, body: 'error' } });
        await recordConditionText(page);
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        await expect.poll(() => count(lines, 'Open-Meteo API error')).toBe(1);
        await expect(page.locator('#condition')).not.toHaveText(/^\s*$|^—$/);
        const log = await page.evaluate(() => window.__conditionLog);
        expect(log).toHaveLength(1);
    });

test('when Open-Meteo times out the condition line is set from the measured values',
    async ({ page }) => {
        const lines = collectConsole(page);
        const openMeteo = gate();
        await mockNetwork(page, {
            openMeteo: async () => { await openMeteo.promise; return openMeteoReply(); },
        });
        await recordConditionText(page);
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        // The details are up while the condition line waits on its placeholder.
        await expect(page.locator('#humidity')).toHaveText('78');
        expect(await page.evaluate(() => window.__conditionLog)).toHaveLength(0);

        await expect.poll(() => count(lines, 'Failed to fetch weather: timeout'),
            { timeout: 10000 }).toBe(1);
        await expect(page.locator('#condition')).not.toHaveText(/^\s*$|^—$/);
        expect(await page.evaluate(() => window.__conditionLog)).toHaveLength(1);
    });

test('a re-render of the same station keeps the text until the new one is ready',
    async ({ page }) => {
        const lines = collectConsole(page);
        const secondOpenMeteo = gate();
        const requests = await mockNetwork(page, {
            pljusak: () => pljusakHtml({ time: new Date(T0 - 2 * 60 * 1000) }),
            openMeteo: async ({ n }) => {
                if (n === 2) await secondOpenMeteo.promise;
                return openMeteoReply(95);
            },
        });
        await recordConditionText(page);
        await seedStorage(page, { source: 'pljusak', location: 'Zagreb, Trešnjevka' });
        await stubGeolocation(page, 'denied');
        await page.clock.setFixedTime(T0);
        await page.goto(APP_URL);

        await expect.poll(() => count(lines, 'Weather: WMO 95')).toBe(1);
        const first = await page.locator('#condition').textContent();

        // Past the Open-Meteo cache lifetime, so the re-render has to wait for it again.
        await page.clock.setFixedTime(T0 + 16 * 60 * 1000);
        await page.locator('#condition-container').click();
        await expect.poll(() => count(lines, 'Displaying:')).toBe(2);
        await expect.poll(() => requests.filter(r => r.upstream === 'openMeteo').length)
            .toBe(2);
        await expect(page.locator('#condition')).toHaveText(first);

        secondOpenMeteo.open();
        await expect.poll(() => count(lines, 'Weather: WMO 95')).toBe(2);
        const log = await page.evaluate(() => window.__conditionLog);
        // The first text, then possibly a rephrased one; never a blank in between.
        expect(log.length).toBeGreaterThanOrEqual(1);
        expect(log.length).toBeLessThanOrEqual(2);
        expect(log[0].text).toBe(first);
        for (const { text } of log) expect(text).not.toMatch(/^\s*$|^—$/);
    });

test('control: the DHMZ condition line is set once per load', async ({ page }) => {
    await mockNetwork(page);
    await recordConditionText(page);
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    await expect(page.locator('#humidity')).toHaveText('80');
    await expect(page.locator('#forecast-link')).toBeVisible();
    const log = await page.evaluate(() => window.__conditionLog);
    expect(log.map(e => e.text)).toEqual(['Pretežno oblačno']);
});

// =============================================================================
// The yr.no forecast link
// =============================================================================

test('a transient yr.no failure is not cached for the session', async ({ page }) => {
    const lines = collectConsole(page);
    let yrnoUp = false;
    const yrnoRecovered = gate();
    const requests = await mockNetwork(page, {
        nominatim: NOMINATIM_FOUND,
        yrno: async () => {
            if (!yrnoUp) return { status: 503, body: 'unavailable' };
            await yrnoRecovered.promise;
            return YRNO_FOUND;
        },
    });
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    // First lookup fails at yr.no and falls back to the coordinate URL.
    const link = page.locator('#forecast-link');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', GRIC_FALLBACK_URL);

    // yr.no recovers; tap to refresh (forces a re-render of the same station).
    yrnoUp = true;
    const yrnoBefore = requests.filter(r => r.upstream === 'yrno').length;
    await page.locator('#condition-container').click();
    await expect.poll(() => count(lines, 'Displaying:')).toBe(2);

    // While the retry waits for yr.no, the fallback link stays up.
    await expect.poll(() => requests.filter(r => r.upstream === 'yrno').length)
        .toBeGreaterThan(yrnoBefore);
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', GRIC_FALLBACK_URL);

    // Once the retry succeeds, the link switches to the named location.
    yrnoRecovered.open();
    await expect(link).toBeVisible();
    await expect.soft(link).toHaveAttribute('href', YRNO_NAMED_URL, { timeout: 2000 });
    const yrnoAfter = requests.filter(r => r.upstream === 'yrno').length;
    console.log(`yr.no requests: ${yrnoBefore} during the failed lookup, `
        + `${yrnoAfter - yrnoBefore} after recovery`);
    // Two searches (the Nominatim query "Gornji Grad, Zagreb" and the station name), each
    // tried on two proxies while yr.no fails, then each answered by the first proxy.
    expect.soft(yrnoBefore).toBe(4);
    expect.soft(yrnoAfter - yrnoBefore).toBe(2);
});

test('a retried forecast lookup that ends after a station switch leaves the link alone',
    async ({ page }) => {
        const lines = collectConsole(page);
        let yrnoUp = false;
        const gricRetry = gate();
        const requests = await mockNetwork(page, {
            // Only Zagreb-Grič has a place name; Split-Marjan's lookup finds no match.
            nominatim: ({ url }) => (url.includes('lat=45.814') ? NOMINATIM_FOUND : '{}'),
            yrno: async ({ url }) => {
                if (!yrnoUp) return { status: 503, body: 'unavailable' };
                if (!url.includes('Split')) await gricRetry.promise;
                return url.includes('Split')
                    ? { contentType: 'application/json', body: '{}' }
                    : YRNO_FOUND;
            },
        });
        await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        const link = page.locator('#forecast-link');
        await expect(link).toHaveAttribute('href', GRIC_FALLBACK_URL);
        await expect(link).toBeVisible();

        // Retry for Zagreb-Grič, stuck at yr.no.
        yrnoUp = true;
        const yrnoBefore = requests.filter(r => r.upstream === 'yrno').length;
        await page.locator('#condition-container').click();
        await expect.poll(() => count(lines, 'Displaying:')).toBe(2);
        await expect.poll(() => requests.filter(r => r.upstream === 'yrno').length)
            .toBeGreaterThan(yrnoBefore);

        // Switch to Split-Marjan, whose lookup ends with its coordinate URL.
        await page.locator('#location-trigger').click();
        await page.locator('.location-option[data-value="Split-Marjan"]').click();
        await expect(page.locator('#title')).toHaveText('Split');
        await expect(link).toHaveAttribute('href', SPLIT_FALLBACK_URL);
        await expect(link).toBeVisible();

        // Zagreb-Grič's retry succeeds now, but its render has been superseded.
        gricRetry.open();
        await expect.poll(() => count(lines, 'yr.no: 2-3186886')).toBe(1);
        await expect.soft(link).toHaveAttribute('href', SPLIT_FALLBACK_URL,
            { timeout: 500 });
        await expect.soft(link).toBeVisible({ timeout: 500 });
    });

test('control: a lookup that found no close match is kept for the session',
    async ({ page }) => {
        const lines = collectConsole(page);
        // yr.no answers, but with no locations.
        const requests = await mockNetwork(page, { nominatim: NOMINATIM_FOUND });
        await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        const link = page.locator('#forecast-link');
        await expect(link).toHaveAttribute('href', GRIC_FALLBACK_URL);
        await expect(link).toBeVisible();
        const yrnoBefore = requests.filter(r => r.upstream === 'yrno').length;
        expect(yrnoBefore).toBe(2);

        await page.locator('#condition-container').click();
        await expect.poll(() => count(lines, 'Displaying:')).toBe(2);
        await expect(link).toBeVisible();
        await expect(link).toHaveAttribute('href', GRIC_FALLBACK_URL);
        expect(requests.filter(r => r.upstream === 'yrno').length).toBe(yrnoBefore);
        expect(requests.filter(r => r.upstream === 'nominatim').length).toBe(1);
    });

test('control: a working yr.no yields the named forecast URL', async ({ page }) => {
    await mockNetwork(page, { nominatim: NOMINATIM_FOUND, yrno: YRNO_FOUND });
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);

    const link = page.locator('#forecast-link');
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', YRNO_NAMED_URL);
});

test('overlapping renders of one station share a single forecast lookup',
    async ({ page }) => {
        const lines = collectConsole(page);
        const nominatim = gate();
        const requests = await mockNetwork(page, {
            nominatim: async () => { await nominatim.promise; return NOMINATIM_FOUND; },
            yrno: YRNO_FOUND,
        });
        await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        // The first render's lookup is waiting on Nominatim.
        await expect(page.locator('#temperature')).toHaveText('5.2');
        await expect.poll(() => requests.filter(r => r.upstream === 'nominatim').length)
            .toBe(1);

        // Tap to refresh: a second render of the same station while the lookup is
        // still pending.
        await page.locator('#condition-container').click();
        await expect.poll(() => count(lines, 'Displaying:')).toBe(2);
        nominatim.open();
        await expect(page.locator('#forecast-link')).toBeVisible();
        await expect(page.locator('#forecast-link'))
            .toHaveAttribute('href', YRNO_NAMED_URL);

        const nominatimCount = requests.filter(r => r.upstream === 'nominatim').length;
        const yrnoByName = requests.filter(r =>
            r.upstream === 'yrno' && r.url.includes('q=Zagreb-Gri')).length;
        console.log(`overlap: ${nominatimCount} Nominatim requests, `
            + `${yrnoByName} yr.no station-name searches`);
        expect.soft(nominatimCount).toBe(1);
        expect.soft(yrnoByName).toBe(1);
    });

// =============================================================================
// The Nominatim request
// =============================================================================

test('the Nominatim request sends no custom headers', async ({ page }) => {
    // The options the app passes to fetch() for Nominatim.
    await page.addInitScript(() => {
        window.__nominatimInits = [];
        const original = window.fetch;
        window.fetch = (input, init) => {
            if (String(input).includes('nominatim')) {
                window.__nominatimInits.push({ headers: init?.headers ?? null });
            }
            return original(input, init);
        };
    });

    // Chromium's view via CDP. Playwright answers intercepted CORS preflights itself and
    // never reports them as requests, so they are only visible here.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const cdpSeen = [];
    cdp.on('Network.requestWillBeSent', e => {
        if (!e.request.url.includes('nominatim')) return;
        cdpSeen.push({
            url: e.request.url.replace(/^.*\?/, '?'),
            method: e.request.method,
            initiator: e.initiator.type,
        });
    });

    const requests = await mockNetwork(page, { nominatim: NOMINATIM_FOUND });
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#forecast-link')).toBeVisible();
    await expect.poll(() => requests.filter(r => r.upstream === 'nominatim').length)
        .toBe(1);

    expect(await page.evaluate(() => window.__nominatimInits))
        .toEqual([{ headers: null }]);

    // Probe: a header that certainly needs a preflight, to show that the CDP listener
    // above does see preflights when they happen.
    await page.evaluate(() => fetch(
        'https://nominatim.openstreetmap.org/reverse?probe=1',
        { headers: { 'X-Probe': '1' } },
    ).catch(() => {}));
    await expect.poll(() => cdpSeen.some(r => r.initiator === 'preflight')).toBe(true);

    // The app's own request went out as a simple request, without a preflight.
    const appRequests = cdpSeen.filter(r => !r.url.includes('probe=1'));
    expect(appRequests.length).toBeGreaterThan(0);
    expect(appRequests.filter(r => r.initiator === 'preflight')).toEqual([]);
});
