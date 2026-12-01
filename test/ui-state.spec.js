/**
 * UI state checks: error and status screens, the location dropdown, storage failures,
 * the default source, and saved coordinates. Tests marked "control" run the same
 * scenario without the fault, to show that the scenario itself is sound.
 */

import { test, expect } from '@playwright/test';
import {
    APP_URL, mockNetwork, seedStorage, stubGeolocation, collectConsole, dhmzXml,
    pljusakHtml, DHMZ_STATIONS,
} from './helpers.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/**
 * Records history.pushState/back calls, popstate events and dropdown open/close
 * transitions into `window.__hist.log`, without changing their behavior.
 */
async function instrumentHistory(page) {
    await page.addInitScript(() => {
        const hist = { log: [], backs: 0, popstates: 0 };
        window.__hist = hist;
        const push = history.pushState.bind(history);
        const back = history.back.bind(history);
        history.pushState = (...args) => { hist.log.push('pushState'); return push(...args); };
        history.back = () => { hist.log.push('back'); hist.backs++; return back(); };
        window.addEventListener('popstate', () => {
            hist.log.push('popstate');
            hist.popstates++;
        });
        document.addEventListener('DOMContentLoaded', () => {
            const dd = document.getElementById('location-dropdown');
            new MutationObserver(() => {
                hist.log.push(dd.hidden ? 'dropdown-hidden' : 'dropdown-shown');
            }).observe(dd, { attributes: true, attributeFilter: ['hidden'] });
        });
    });
}

/** Waits until every history.back() issued by the app has delivered its popstate. */
async function settleHistory(page) {
    await expect.poll(() => page.evaluate(() => __hist.backs === __hist.popstates)).toBe(true);
}

/** Seeds localStorage including the saved coords of the selected station. */
async function seedStorageWithCoords(page, { source, location, coords }) {
    await page.addInitScript(({ source, location, coords }) => {
        if (localStorage.getItem('__test_seeded')) return;
        localStorage.setItem('__test_seeded', '1');
        localStorage.setItem('weather-source', source);
        localStorage.setItem('selected-location', location);
        localStorage.setItem('selected-location-coords', JSON.stringify(coords));
    }, { source, location, coords });
}

/** Snapshot of what the user sees, for diagnostics and loose assertions. */
function widgetState(page) {
    return page.evaluate(() => ({
        weatherHidden: document.getElementById('weather').hidden,
        errorHidden: document.getElementById('error').hidden,
        errorMessage: document.getElementById('error-message').textContent,
        statusHidden: document.getElementById('status').hidden,
        title: document.getElementById('title').textContent,
        temperature: document.getElementById('temperature').textContent,
        refreshing: document.getElementById('widget').classList.contains('refreshing'),
        sourceLabel: document.getElementById('source-trigger').textContent,
    }));
}

/** Fixed DHMZ measurement time, so repeated fetches return identical data. */
const FIXED_TIME = new Date();

// =============================================================================
// Error and status screens
// =============================================================================

test.describe('error screen is cleared by the next successful render', () => {
    // A failed switch keeps the old data on screen, so the error screen is reached
    // by switching to a source that answers with no stations at all.
    test('toggling back to DHMZ after an empty pljusak answer shows weather',
        async ({ page }) => {
            const console_ = collectConsole(page);
            const requests = await mockNetwork(page, {
                dhmz: () => dhmzXml({ time: FIXED_TIME }),
                pljusak: () => pljusakHtml({ stations: [] }),
            });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            // Toggle to pljusak; it has no stations, so the full error screen is shown.
            await page.locator('#source-trigger').click();
            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#error-message'))
                .toHaveText('Nema podataka o stanicama');
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

            // Toggle back to DHMZ, which answers with the same data as before.
            const consoleMark = console_.length;
            await page.locator('#source-trigger').click();
            await expect(page.locator('#source-trigger')).toHaveText('DHMZ');
            await expect.poll(() => requests.filter(r => r.upstream === 'dhmz').length)
                .toBe(2);
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

            console.log('state after toggling back:', JSON.stringify(await widgetState(page)));
            console.log('lines after toggling back:',
                JSON.stringify(console_.slice(consoleMark)));

            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
            await expect(page.locator('#temperature')).toHaveText('5.2');
        });

    test('control: toggling back with changed DHMZ data shows weather',
        async ({ page }) => {
            const changed = DHMZ_STATIONS.map(s => ({ ...s, temp: s.temp + 1 }));
            await mockNetwork(page, {
                dhmz: ({ n }) => dhmzXml({
                    stations: n === 1 ? DHMZ_STATIONS : changed, time: FIXED_TIME,
                }),
                pljusak: () => pljusakHtml({ stations: [] }),
            });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            await page.locator('#source-trigger').click();
            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

            await page.locator('#source-trigger').click();
            await expect(page.locator('#temperature')).toHaveText('6.2');
            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
        });

    test('re-picking the station after a denied "Najbliža" shows weather',
        async ({ page }) => {
            const console_ = collectConsole(page);
            await instrumentHistory(page);
            await mockNetwork(page, { dhmz: () => dhmzXml({ time: FIXED_TIME }) });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            // Pick "Najbliža"; the geolocation retry is denied, so the error is shown.
            await page.locator('#location-trigger').click();
            await page.locator('.location-option[data-value="Najbliža"]').click();
            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#error-message'))
                .toContainText('Lokacija je onemogućena');
            await settleHistory(page);

            // Re-pick the station that was displayed before.
            const consoleMark = console_.length;
            await page.locator('#location-trigger').click();
            await expect(page.locator('#location-dropdown')).toBeVisible();
            await page.locator('.location-option[data-value="Zagreb-Grič"]').click();
            await settleHistory(page);
            await expect.poll(() => page.evaluate(() =>
                localStorage.getItem('selected-location'))).toBe('Zagreb-Grič');

            console.log('state after re-pick:', JSON.stringify(await widgetState(page)));
            console.log('lines after re-pick:',
                JSON.stringify(console_.slice(consoleMark)));

            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
            await expect(page.locator('#temperature')).toHaveText('5.2');
        });

    test('control: picking a different station after the error shows weather',
        async ({ page }) => {
            await instrumentHistory(page);
            await mockNetwork(page, { dhmz: () => dhmzXml({ time: FIXED_TIME }) });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            await page.locator('#location-trigger').click();
            await page.locator('.location-option[data-value="Najbliža"]').click();
            await expect(page.locator('#error')).toBeVisible();
            await settleHistory(page);

            await page.locator('#location-trigger').click();
            await page.locator('.location-option[data-value="Zagreb-Maksimir"]').click();
            await expect(page.locator('#temperature')).toHaveText('4.8');
            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
        });

    test('locating that resolves to the displayed station clears the overlay',
        async ({ page }) => {
            // Geolocation requests stay pending until the test resolves them all.
            await page.addInitScript(() => {
                const pending = [];
                window.__resolveGeolocation = (lat, lon) => {
                    for (const success of pending.splice(0)) {
                        success({ coords: { latitude: lat, longitude: lon } });
                    }
                };
                Object.defineProperty(navigator, 'geolocation', {
                    configurable: true,
                    value: { getCurrentPosition: success => { pending.push(success); } },
                });
            });
            await instrumentHistory(page);
            await mockNetwork(page, { dhmz: () => dhmzXml({ time: FIXED_TIME }) });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            // Pick "Najbliža" while the location is still unknown.
            await page.locator('#location-trigger').click();
            await page.locator('.location-option[data-value="Najbliža"]').click();
            await expect(page.locator('#status')).toBeVisible();
            await expect(page.locator('#status-message')).toHaveText('Tražim lokaciju...');
            await settleHistory(page);

            // The location turns out to be next to the station that was displayed.
            await page.evaluate(() => __resolveGeolocation(45.814, 15.972));

            await expect(page.locator('#status')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
            await expect(page.locator('#temperature')).toHaveText('5.2');
        });
});

// =============================================================================
// "Odustani" on the geolocation status overlay
// =============================================================================

test('cancel button leaves the dropdown open', async ({ page }) => {
    await instrumentHistory(page);
    await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Najbliža' });
    await stubGeolocation(page, 'pending');
    await page.goto(APP_URL);

    await expect(page.locator('#status')).toBeVisible();
    await expect(page.locator('#status-message')).toHaveText('Tražim lokaciju...');
    const lengthBefore = await page.evaluate(() => history.length);
    const logBefore = await page.evaluate(() => __hist.log.length);

    await page.locator('#status-cancel').click();
    await settleHistory(page);
    // Give any further asynchronous close a chance to happen.
    await page.waitForTimeout(300);

    const after = await page.evaluate(() => ({
        dropdownHidden: document.getElementById('location-dropdown').hidden,
        statusHidden: document.getElementById('status').hidden,
        historyLength: history.length,
        historyState: history.state,
    }));
    const events = await page.evaluate(n => __hist.log.slice(n), logBefore);
    console.log('history length before:', lengthBefore, 'after:', JSON.stringify(after));
    console.log('events after click:', events.join(' -> '));

    await expect(page.locator('#status')).toBeHidden();
    await expect(page.locator('#location-dropdown')).toBeVisible();
});

test('control: after cancel, the location trigger opens the dropdown and it stays open',
    async ({ page }) => {
        await instrumentHistory(page);
        await mockNetwork(page);
        await seedStorage(page, { source: 'dhmz', location: 'Najbliža' });
        await stubGeolocation(page, 'pending');
        await page.goto(APP_URL);

        await expect(page.locator('#status')).toBeVisible();
        // Diagnostic: which element receives a tap on the trigger while the overlay is
        // up.
        const hit = await page.evaluate(() => {
            const r = document.getElementById('location-trigger').getBoundingClientRect();
            const el = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return `${el.tagName}#${el.id}.${el.className}`;
        });
        console.log('element at the trigger position under the overlay:', hit);

        await page.locator('#status-cancel').click();
        await settleHistory(page);
        // Close the dropdown that the cancel button opened, so the trigger click below
        // starts from a closed dropdown.
        await page.keyboard.press('Escape');
        await expect(page.locator('#location-dropdown')).toBeHidden();
        await settleHistory(page);
        const logBefore = await page.evaluate(() => __hist.log.length);
        await page.locator('#location-trigger').click();
        await page.waitForTimeout(300);

        const events = await page.evaluate(n => __hist.log.slice(n), logBefore);
        expect(events).toEqual(['pushState', 'dropdown-shown']);
        await expect(page.locator('#location-dropdown')).toBeVisible();
    });

// =============================================================================
// Storage failures
// =============================================================================

test.describe('blocked localStorage does not leave the widget stuck', () => {
    test('localStorage getter throws SecurityError -> weather or an error is shown',
        async ({ page }) => {
            const console_ = collectConsole(page);
            await page.addInitScript(() => {
                Object.defineProperty(window, 'localStorage', {
                    configurable: true,
                    get() { throw new DOMException('Access is denied', 'SecurityError'); },
                });
            });
            await mockNetwork(page);
            await stubGeolocation(page, { lat: 45.81, lon: 15.97 });
            await page.goto(APP_URL);

            // Confirm the simulation: touching localStorage throws in the page.
            expect(await page.evaluate(() => {
                try { void localStorage; return 'no throw'; } catch (e) { return e.name; }
            })).toBe('SecurityError');

            // Let the app run its startup fetch (or fail to start).
            await page.waitForTimeout(1500);
            const state = await widgetState(page);
            console.log('getter state:', JSON.stringify(state));
            console.log('getter console:', JSON.stringify(console_));

            // Either the weather rendered (in-memory fallback) or an error is visible.
            const showsWeather = !state.weatherHidden && state.temperature !== '—';
            const showsError = !state.errorHidden;
            expect(showsWeather || showsError).toBe(true);
            expect(state.refreshing).toBe(false);
        });

    test('localStorage.setItem throws QuotaExceededError -> weather is shown',
        async ({ page }) => {
            const console_ = collectConsole(page);
            await page.addInitScript(() => {
                localStorage.setItem('weather-source', 'dhmz');
                localStorage.setItem('selected-location', 'Zagreb-Grič');
                Storage.prototype.setItem = function () {
                    throw new DOMException('Quota exceeded', 'QuotaExceededError');
                };
            });
            const requests = await mockNetwork(page);
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);

            await expect.poll(() => requests.some(r => r.upstream === 'dhmz')).toBe(true);
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
            await page.waitForTimeout(300);
            const state = await widgetState(page);
            console.log('setItem state:', JSON.stringify(state));
            console.log('setItem console:', JSON.stringify(console_));

            await expect(page.locator('#temperature')).toHaveText('5.2');
            await expect(page.locator('#weather')).toBeVisible();
        });

    test('the choices made in a session without storage hold for that session',
        async ({ page }) => {
            await page.addInitScript(() => {
                Object.defineProperty(window, 'localStorage', {
                    configurable: true,
                    get() {
                        throw new DOMException('Access is denied', 'SecurityError');
                    },
                });
            });
            await mockNetwork(page);
            await stubGeolocation(page, 'denied');
            await page.goto(`${APP_URL}?source=dhmz`);
            await expect(page.locator('#error-message')).toContainText('Lokacija');

            await page.locator('#location-trigger').click();
            await page.locator('.location-option[data-value="Zagreb-Maksimir"]').click();
            await expect(page.locator('#temperature')).toHaveText('4.8');

            // The switch maps the selection to the nearest pljusak station, and a refresh
            // keeps it.
            await page.locator('#source-trigger').click();
            await expect(page.locator('#subtitle-value')).toHaveText('Dubrava');
            await page.locator('#condition-container').click();
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
            await expect(page.locator('#subtitle-value')).toHaveText('Dubrava');
            await expect(page.locator('#source-trigger')).toHaveText('pljusak');
        });
});

test.describe('unexpected failures do not leave the placeholder up', () => {
    /**
     * Makes the temperature formatting in render() throw while `window.__breakRender` is
     * set, by failing toFixed() on the temperature of Zagreb-Grič.
     */
    async function breakRender(page, initially) {
        await page.addInitScript(initially => {
            window.__breakRender = initially;
            const toFixed = Number.prototype.toFixed;
            Number.prototype.toFixed = function (...args) {
                if (window.__breakRender && Number(this) === 5.2) {
                    throw new Error('render broken');
                }
                return toFixed.apply(this, args);
            };
        }, initially);
    }

    test('an exception while the bundle starts shows the error screen',
        async ({ page }) => {
            const console_ = collectConsole(page);
            // config.js reads the URL with URLSearchParams while it initializes.
            await page.addInitScript(() => {
                window.URLSearchParams = function () {
                    throw new Error('broken at startup');
                };
            });
            await mockNetwork(page);
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);

            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#error-message'))
                .toHaveText('Došlo je do neočekivane greške');
            await expect(page.locator('#weather')).toBeHidden();
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
            expect(console_.some(l => l.includes('PAGEERROR: broken at startup')))
                .toBe(true);
            expect(console_.some(l =>
                l.includes('Uncaught error') && l.includes('broken at startup'))).toBe(true);
        });

    test('a render that fails before anything is shown shows the error screen',
        async ({ page }) => {
            const console_ = collectConsole(page);
            await breakRender(page, true);
            await mockNetwork(page);
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);

            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#error-message'))
                .toHaveText('Prikaz podataka nije uspio');
            expect(console_.some(l =>
                l.includes('Render failed') && l.includes('render broken'))).toBe(true);
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
        });

    test('a render that fails over shown weather keeps it and shows a toast',
        async ({ page }) => {
            await breakRender(page, false);
            await mockNetwork(page);
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            await page.evaluate(() => { window.__breakRender = true; });
            await page.locator('#condition-container').click();
            await expect(page.locator('#toast')).toBeVisible();
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
            await expect(page.locator('#temperature')).toHaveText('5.2');
        });

    test('a stray rejection before anything is shown shows the error screen',
        async ({ page }) => {
            const console_ = collectConsole(page);
            // The first load never answers.
            await mockNetwork(page, { dhmz: () => new Promise(() => {}) });
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#widget')).toHaveClass(/refreshing/);

            await page.evaluate(() => {
                setTimeout(() => Promise.reject(new Error('stray failure')));
            });
            await expect(page.locator('#error')).toBeVisible();
            await expect(page.locator('#error-message'))
                .toHaveText('Došlo je do neočekivane greške');
            expect(console_.some(l =>
                l.includes('Unhandled rejection') && l.includes('stray failure'))).toBe(true);
            await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
        });

    test('a stray rejection over shown weather is only logged',
        async ({ page }) => {
            const console_ = collectConsole(page);
            await mockNetwork(page);
            await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
            await stubGeolocation(page, 'denied');
            await page.goto(APP_URL);
            await expect(page.locator('#temperature')).toHaveText('5.2');

            await page.evaluate(() => {
                setTimeout(() => Promise.reject(new Error('stray failure')));
            });
            await expect.poll(() => console_.some(l => l.includes('Unhandled rejection')))
                .toBe(true);
            await expect(page.locator('#error')).toBeHidden();
            await expect(page.locator('#weather')).toBeVisible();
            await expect(page.locator('#temperature')).toHaveText('5.2');
        });
});

// =============================================================================
// The unavailable dropdown entry
// =============================================================================

test.describe('the grayed-out "unavailable" entry cannot be selected', () => {
    const SEED = {
        source: 'dhmz',
        location: 'Zagreb, Trešnjevka',
        coords: { lat: 45.801, lon: 15.951 },
    };
    const UNAVAILABLE = '.location-option.unavailable[data-value="Zagreb, Trešnjevka"]';

    async function openWithUnavailableEntry(page) {
        await instrumentHistory(page);
        await mockNetwork(page);
        await seedStorageWithCoords(page, SEED);
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        // The saved pljusak station is not in the DHMZ list, so the nearest station by
        // saved coords is displayed and the saved name stays as a grayed-out entry.
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
        await page.locator('#location-trigger').click();
        await expect(page.locator('#location-dropdown')).toBeVisible();
        await expect(page.locator(UNAVAILABLE)).toHaveCount(1);
        await expect(page.locator(UNAVAILABLE)).toHaveClass(/selected/);
    }

    function storedSelection(page) {
        return page.evaluate(() => ({
            location: localStorage.getItem('selected-location'),
            coords: localStorage.getItem('selected-location-coords'),
        }));
    }

    test('Enter on the unavailable entry does not select it', async ({ page }) => {
        await openWithUnavailableEntry(page);
        const before = await storedSelection(page);

        const index = await page.locator('.location-option').evaluateAll(
            (opts, sel) => opts.findIndex(o => o.matches(sel)), UNAVAILABLE);
        expect(index).toBeGreaterThan(1);
        for (let i = 0; i <= index; i++) await page.keyboard.press('ArrowDown');
        await expect(page.locator(UNAVAILABLE)).toHaveClass(/focused/);

        await page.keyboard.press('Enter');
        await settleHistory(page);
        await page.waitForTimeout(300);

        const after = await storedSelection(page);
        console.log('Enter storage before:', JSON.stringify(before),
            'after:', JSON.stringify(after));
        console.log('Enter state:', JSON.stringify({
            ...(await widgetState(page)),
            dropdownHidden: await page.locator('#location-dropdown').isHidden(),
            subtitle: await page.locator('#subtitle-value').textContent(),
            selectedOption: await page.locator('.location-option.selected')
                .evaluateAll(opts => opts.map(o => o.dataset.value)),
        }));

        // Diagnostic only: what the next refresh shows after the selection changed.
        await page.locator('#condition-container').click();
        await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
        await page.waitForTimeout(300);
        console.log('state after refresh:', JSON.stringify(await widgetState(page)));

        expect(after).toEqual(before);
    });

    test('control: clicking the unavailable entry does not select it',
        async ({ page }) => {
            await openWithUnavailableEntry(page);
            const before = await storedSelection(page);

            // The entry has `pointer-events: none`, so a real click at its position
            // lands on the surrounding listbox; `force` clicks there without the
            // hit-target check.
            await page.locator(UNAVAILABLE).click({ force: true });
            await page.waitForTimeout(300);

            expect(await storedSelection(page)).toEqual(before);
            await expect(page.locator('#location-dropdown')).toBeVisible();
        });
});

// =============================================================================
// The default source
// =============================================================================

test('the URL names the source only when it is not the default (pljusak)',
    async ({ page }) => {
        await mockNetwork(page);
        await stubGeolocation(page, { lat: 45.81, lon: 15.97 });
        const sourceParam = () => new URL(page.url()).searchParams.get('source');

        // No URL parameter and nothing saved: pljusak.
        await page.goto(APP_URL);
        await expect(page.locator('#source-trigger')).toHaveText('pljusak');
        await expect(page.locator('#subtitle-value')).toHaveText('Trešnjevka');
        expect(sourceParam()).toBeNull();

        // DHMZ is not the default, so the URL says so.
        await page.locator('#source-trigger').click();
        await expect(page.locator('#source-trigger')).toHaveText('DHMZ');
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
        expect(sourceParam()).toBe('dhmz');
        await page.reload();
        await expect(page.locator('#source-trigger')).toHaveText('DHMZ');
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');

        // Back on pljusak, the parameter is dropped and a reload stays on pljusak.
        await page.locator('#source-trigger').click();
        await expect(page.locator('#source-trigger')).toHaveText('pljusak');
        await expect(page.locator('#subtitle-value')).toHaveText('Trešnjevka');
        expect(sourceParam()).toBeNull();
        await page.reload();
        await expect(page.locator('#source-trigger')).toHaveText('pljusak');
        await expect(page.locator('#subtitle-value')).toHaveText('Trešnjevka');
    });

test('a URL naming DHMZ overrides the default on a fresh device',
    async ({ page }) => {
        await mockNetwork(page);
        await stubGeolocation(page, { lat: 45.81, lon: 15.97 });
        await page.goto(`${APP_URL}?source=dhmz`);
        await expect(page.locator('#source-trigger')).toHaveText('DHMZ');
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
    });

// =============================================================================
// Saved coords while a substitute station is shown
// =============================================================================

test('showing a substitute station keeps the saved coords of the selected one',
    async ({ page }) => {
        const lines = collectConsole(page);
        const coords = { lat: 45.801, lon: 15.951 };
        await mockNetwork(page);
        await seedStorageWithCoords(page, {
            source: 'dhmz', location: 'Zagreb, Trešnjevka', coords,
        });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        // The saved pljusak station is not in the DHMZ list, so the nearest station by
        // saved coords (Zagreb-Grič) stands in for it.
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
        // Refresh, so the fallback runs a second time from whatever coords were saved.
        await page.locator('#condition-container').click();
        await expect.poll(() => lines.filter(l => l.includes('Displaying:')).length)
            .toBe(2);
        await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);

        const stored = await page.evaluate(() => ({
            location: localStorage.getItem('selected-location'),
            coords: JSON.parse(localStorage.getItem('selected-location-coords')),
        }));
        expect(stored).toEqual({ location: 'Zagreb, Trešnjevka', coords });
    });

test('control: showing the selected station itself saves its coords',
    async ({ page }) => {
        await mockNetwork(page);
        await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Maksimir' });
        await stubGeolocation(page, 'denied');
        await page.goto(APP_URL);

        await expect(page.locator('#subtitle-value')).toHaveText('Maksimir');
        await expect.poll(() => page.evaluate(() =>
            JSON.parse(localStorage.getItem('selected-location-coords'))))
            .toEqual({ lat: 45.822, lon: 16.034 });
    });

// =============================================================================
// Saved coords of a station without valid coordinates
// =============================================================================

/** DHMZ stations plus one whose latitude is not a number. */
const STATIONS_WITH_BAD_LAT = [
    ...DHMZ_STATIONS,
    { ...DHMZ_STATIONS[0], name: 'Bjelovar', lat: 'n/a', lon: 16.84 },
];

test('a vanished station without valid coords is not replaced by one nearest to (0, 0)',
    async ({ page }) => {
        const lines = collectConsole(page);
        await mockNetwork(page, {
            dhmz: ({ n }) => dhmzXml({
                time: FIXED_TIME,
                stations: n === 1 ? STATIONS_WITH_BAD_LAT : DHMZ_STATIONS,
            }),
        });
        await seedStorage(page, { source: 'dhmz', location: 'Bjelovar' });
        // In Zagreb, next to Zagreb-Grič
        await stubGeolocation(page, { lat: 45.815, lon: 15.975 });
        await page.goto(APP_URL);

        // The station stays selectable by name, but has no coords to save.
        await expect(page.locator('#title')).toHaveText('Bjelovar');
        await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
        expect(await page.evaluate(() => localStorage.getItem('selected-location-coords')))
            .toBeNull();

        // The station disappears from the data. Split-Marjan is the station nearest to
        // (0, 0); the user's own position points to Zagreb-Grič.
        await page.locator('#condition-container').click();
        await expect.poll(() => lines.filter(l => l.includes('Displaying:')).length)
            .toBe(2);
        await expect(page.locator('#title')).toHaveText('Zagreb');
        await expect(page.locator('#subtitle-value')).toHaveText('Grič');
        expect(lines.filter(l => l.includes('by saved coords'))).toEqual([]);
    });

test('saved coords that are not numbers are ignored', async ({ page }) => {
    const lines = collectConsole(page);
    await mockNetwork(page, { dhmz: () => dhmzXml({ time: FIXED_TIME }) });
    await seedStorageWithCoords(page, {
        source: 'dhmz', location: 'Bjelovar', coords: { lat: null, lon: null },
    });
    await stubGeolocation(page, { lat: 45.815, lon: 15.975 });
    await page.goto(APP_URL);

    // Bjelovar is not in the data. Saved coords of null would stand for (0, 0), whose
    // nearest station is Split-Marjan; without usable coords, "Najbliža" takes over.
    await expect.poll(() => lines.filter(l => l.includes('Displaying:')).length)
        .toBeGreaterThan(0);
    await expect(page.locator('#widget')).not.toHaveClass(/refreshing/);
    await expect(page.locator('#subtitle-value')).toHaveText('Grič');
    expect(lines.filter(l => l.includes('by saved coords'))).toEqual([]);
});
