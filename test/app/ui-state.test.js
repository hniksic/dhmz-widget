/**
 * UI state checks: error and status screens, the location dropdown, storage failures,
 * the default source, and saved coordinates. Tests marked "control" run the same
 * scenario without the fault, to show that the scenario itself is sound.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, dhmzXml, pljusakHtml, DHMZ_STATIONS } from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** Starts the app on DHMZ with Zagreb-Grič selected. */
function startDhmz(options = {}) {
    return startApp({ source: 'dhmz', location: 'Zagreb-Grič', ...options });
}

/**
 * Records history.pushState/back calls, popstate events and dropdown open/close
 * transitions, without changing their behavior.
 * @returns {{init: (window: Window) => void, log: string[]}} `init` goes to startApp()
 */
function historyRecorder() {
    const log = [];
    const init = window => {
        const { history, document } = window;
        const push = history.pushState.bind(history);
        const back = history.back.bind(history);
        history.pushState = (...args) => { log.push('pushState'); return push(...args); };
        history.back = () => { log.push('back'); return back(); };
        window.addEventListener('popstate', () => log.push('popstate'));
        const dropdown = document.getElementById('location-dropdown');
        new window.MutationObserver(() => {
            log.push(dropdown.hidden ? 'dropdown-hidden' : 'dropdown-shown');
        }).observe(dropdown, { attributes: true, attributeFilter: ['hidden'] });
    };
    return { init, log };
}

/** Makes every access to localStorage fail, as in a browser that blocks storage. */
function blockStorage(window) {
    Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() { throw new window.DOMException('Access is denied', 'SecurityError'); },
    });
}

/** The selection saved in localStorage. */
function storedSelection(app) {
    return {
        location: app.window.localStorage.getItem('selected-location'),
        coords: JSON.parse(app.window.localStorage.getItem('selected-location-coords')),
    };
}

/** Checks that the weather is on screen, not the error screen, with this temperature. */
function assertWeatherShown(app, temperature) {
    assert.ok(!app.visible('#error'));
    assert.ok(app.visible('#weather'));
    assert.equal(app.text('#temperature'), temperature);
}

// =============================================================================
// Error and status screens
// =============================================================================

describe('error screen is cleared by the next successful render', () => {
    // A failed switch keeps the old data on screen, so the error screen is reached by
    // switching to a source that answers with no stations at all.
    test('toggling back to DHMZ after an empty pljusak answer shows weather', async () => {
        const app = await startDhmz({
            handlers: { pljusak: () => pljusakHtml({ stations: [] }) },
        });
        assert.equal(app.text('#temperature'), '5.2');

        // Toggle to pljusak; it has no stations, so the full error screen is shown.
        await app.click('#source-trigger');
        assert.ok(app.visible('#error'));
        assert.equal(app.text('#error-message'), 'Nema podataka o stanicama');
        assert.ok(!app.hasClass('#widget', 'refreshing'));

        // Toggle back to DHMZ, which answers with the same data as before.
        await app.click('#source-trigger');
        assert.equal(app.text('#source-trigger'), 'DHMZ');
        assert.equal(app.requestsTo('dhmz').length, 2);
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assertWeatherShown(app, '5.2');
    });

    test('control: toggling back with changed DHMZ data shows weather', async () => {
        const changed = DHMZ_STATIONS.map(s => ({ ...s, temp: s.temp + 1 }));
        const app = await startDhmz({
            handlers: {
                dhmz: ({ n }) => dhmzXml({ stations: n === 1 ? DHMZ_STATIONS : changed }),
                pljusak: () => pljusakHtml({ stations: [] }),
            },
        });
        assert.equal(app.text('#temperature'), '5.2');

        await app.click('#source-trigger');
        assert.ok(app.visible('#error'));
        assert.ok(!app.hasClass('#widget', 'refreshing'));

        await app.click('#source-trigger');
        assertWeatherShown(app, '6.2');
    });

    test('re-picking the station after a denied "Najbliža" shows weather', async () => {
        const app = await startDhmz();
        assert.equal(app.text('#temperature'), '5.2');

        // Pick "Najbliža"; the geolocation retry is denied, so the error is shown.
        await app.selectLocation('Najbliža');
        assert.ok(app.visible('#error'));
        assert.match(app.text('#error-message'), /Lokacija je onemogućena/);

        // Re-pick the station that was displayed before.
        await app.selectLocation('Zagreb-Grič');
        assert.equal(storedSelection(app).location, 'Zagreb-Grič');
        assertWeatherShown(app, '5.2');
    });

    test('control: picking a different station after the error shows weather', async () => {
        const app = await startDhmz();
        assert.equal(app.text('#temperature'), '5.2');

        await app.selectLocation('Najbliža');
        assert.ok(app.visible('#error'));

        await app.selectLocation('Zagreb-Maksimir');
        assertWeatherShown(app, '4.8');
    });

    test('locating that resolves to the displayed station clears the overlay', async () => {
        // Geolocation requests stay pending until the test resolves them all.
        const pending = [];
        const app = await startDhmz({
            init: window => Object.defineProperty(window.navigator, 'geolocation', {
                configurable: true,
                value: { getCurrentPosition: success => { pending.push(success); } },
            }),
        });
        assert.equal(app.text('#temperature'), '5.2');

        // Pick "Najbliža" while the location is still unknown.
        await app.selectLocation('Najbliža');
        assert.ok(app.visible('#status'));
        assert.equal(app.text('#status-message'), 'Tražim lokaciju...');

        // The location turns out to be next to the station that was displayed.
        for (const success of pending.splice(0)) {
            success({ coords: { latitude: 45.814, longitude: 15.972 } });
        }
        await app.settle();
        assert.ok(!app.visible('#status'));
        assertWeatherShown(app, '5.2');
    });
});

// =============================================================================
// "Odustani" on the geolocation status overlay
// =============================================================================

test('cancel button leaves the dropdown open', async () => {
    const app = await startApp({
        source: 'dhmz', location: 'Najbliža', geolocation: 'pending',
    });
    assert.ok(app.visible('#status'));
    assert.equal(app.text('#status-message'), 'Tražim lokaciju...');

    await app.click('#status-cancel');
    assert.ok(!app.visible('#status'));
    assert.ok(app.visible('#location-dropdown'));
});

test('control: after cancel, the location trigger opens the dropdown and it stays open',
    async () => {
        const { init, log } = historyRecorder();
        const app = await startApp({
            source: 'dhmz', location: 'Najbliža', geolocation: 'pending', init,
        });
        assert.ok(app.visible('#status'));

        await app.click('#status-cancel');
        // Close the dropdown that the cancel button opened, so the trigger click below
        // starts from a closed dropdown.
        await app.press('Escape');
        assert.ok(!app.visible('#location-dropdown'));

        const logBefore = log.length;
        await app.click('#location-trigger');
        assert.deepEqual(log.slice(logBefore), ['pushState', 'dropdown-shown']);
        assert.ok(app.visible('#location-dropdown'));
    });

// =============================================================================
// Storage failures
// =============================================================================

describe('blocked localStorage does not leave the widget stuck', () => {
    test('localStorage getter throws SecurityError -> weather is shown', async () => {
        const app = await startApp({
            init: blockStorage, geolocation: { lat: 45.81, lon: 15.97 },
        });
        // Confirm the simulation: touching localStorage throws in the page.
        assert.throws(() => app.window.localStorage, { name: 'SecurityError' });

        // Nothing is saved, so the app runs on its defaults: pljusak, nearest station.
        assert.equal(app.count('localStorage unavailable'), 1);
        assert.equal(app.text('#source-trigger'), 'pljusak');
        assertWeatherShown(app, '5.6');
        assert.ok(!app.hasClass('#widget', 'refreshing'));
    });

    test('localStorage.setItem throws QuotaExceededError -> weather is shown', async () => {
        const app = await startDhmz({
            init: window => {
                window.Storage.prototype.setItem = () => {
                    throw new window.DOMException('Quota exceeded', 'QuotaExceededError');
                };
            },
        });
        assert.equal(app.requestsTo('dhmz').length, 1);
        assert.equal(app.count('localStorage unavailable'), 1);
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assertWeatherShown(app, '5.2');
    });

    test('the choices made in a session without storage hold for that session', async () => {
        const app = await startApp({
            init: blockStorage, url: 'https://widget.test/index.html?source=dhmz',
        });
        assert.match(app.text('#error-message'), /Lokacija/);

        await app.selectLocation('Zagreb-Maksimir');
        assert.equal(app.text('#temperature'), '4.8');

        // The switch maps the selection to the nearest pljusak station, and a refresh
        // keeps it.
        await app.click('#source-trigger');
        assert.equal(app.text('#subtitle-value'), 'Dubrava');
        await app.click('#condition-container');
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assert.equal(app.text('#subtitle-value'), 'Dubrava');
        assert.equal(app.text('#source-trigger'), 'pljusak');
    });
});

describe('unexpected failures do not leave the placeholder up', () => {
    /**
     * Makes the temperature formatting in render() throw while `state.broken` is set, by
     * failing toFixed() on the temperature of Zagreb-Grič.
     * @returns {{init: (window: Window) => void, state: {broken: boolean}}}
     */
    function renderBreaker(broken) {
        const state = { broken };
        const init = window => {
            const toFixed = window.Number.prototype.toFixed;
            window.Number.prototype.toFixed = function (...args) {
                if (state.broken && Number(this) === 5.2) throw new Error('render broken');
                return toFixed.apply(this, args);
            };
        };
        return { init, state };
    }

    /**
     * Delivers an `unhandledrejection` event, as the browser does for a rejected promise
     * that nothing handles.
     */
    async function strayRejection(app, reason) {
        const event = new app.window.Event('unhandledrejection');
        event.reason = reason;
        app.window.dispatchEvent(event);
        await app.settle();
    }

    test('an exception while the bundle starts shows the error screen', async () => {
        const app = await startApp({
            // config.js reads the URL with URLSearchParams while it initializes.
            init: window => {
                window.URLSearchParams = function () {
                    throw new Error('broken at startup');
                };
            },
        });

        assert.ok(app.visible('#error'));
        assert.equal(app.text('#error-message'), 'Došlo je do neočekivane greške');
        assert.ok(!app.visible('#weather'));
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assert.equal(app.count('PAGEERROR: broken at startup'), 1);
        assert.equal(app.count(/Uncaught error.*broken at startup/), 1);
    });

    test('a render that fails before anything is shown shows the error screen', async () => {
        const { init } = renderBreaker(true);
        const app = await startDhmz({ init });

        assert.ok(app.visible('#error'));
        assert.equal(app.text('#error-message'), 'Prikaz podataka nije uspio');
        assert.equal(app.count(/Render failed.*render broken/), 1);
        assert.ok(!app.hasClass('#widget', 'refreshing'));
    });

    test('a render that fails over shown weather keeps it and shows a toast', async () => {
        const { init, state } = renderBreaker(false);
        const app = await startDhmz({ init });
        assert.equal(app.text('#temperature'), '5.2');

        state.broken = true;
        await app.click('#condition-container');
        assert.ok(app.visible('#toast'));
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assertWeatherShown(app, '5.2');
    });

    test('a stray rejection before anything is shown shows the error screen', async () => {
        // The first load never answers.
        const app = await startDhmz({ handlers: { dhmz: () => new Promise(() => {}) } });
        assert.ok(app.hasClass('#widget', 'refreshing'));

        await strayRejection(app, new Error('stray failure'));
        assert.ok(app.visible('#error'));
        assert.equal(app.text('#error-message'), 'Došlo je do neočekivane greške');
        assert.equal(app.count(/Unhandled rejection.*stray failure/), 1);
        assert.ok(!app.hasClass('#widget', 'refreshing'));
    });

    test('a stray rejection over shown weather is only logged', async () => {
        const app = await startDhmz();
        assert.equal(app.text('#temperature'), '5.2');

        await strayRejection(app, new Error('stray failure'));
        assert.equal(app.count('Unhandled rejection'), 1);
        assertWeatherShown(app, '5.2');
    });
});

// =============================================================================
// The unavailable dropdown entry
// =============================================================================

describe('the grayed-out "unavailable" entry cannot be selected', () => {
    const SAVED = {
        source: 'dhmz',
        location: 'Zagreb, Trešnjevka',
        coords: { lat: 45.801, lon: 15.951 },
    };
    const UNAVAILABLE = '.location-option.unavailable[data-value="Zagreb, Trešnjevka"]';

    async function openWithUnavailableEntry() {
        const app = await startApp(SAVED);

        // The saved pljusak station is not in the DHMZ list, so the nearest station by
        // saved coords is displayed and the saved name stays as a grayed-out entry.
        assert.equal(app.text('#subtitle-value'), 'Grič');
        await app.click('#location-trigger');
        assert.ok(app.visible('#location-dropdown'));
        assert.equal(app.$$(UNAVAILABLE).length, 1);
        assert.ok(app.hasClass(UNAVAILABLE, 'selected'));
        return app;
    }

    test('Enter on the unavailable entry does not select it', async () => {
        const app = await openWithUnavailableEntry();
        const before = storedSelection(app);

        const index = app.$$('.location-option').findIndex(o => o.matches(UNAVAILABLE));
        assert.ok(index > 1);
        for (let i = 0; i <= index; i++) await app.press('ArrowDown');
        assert.ok(app.hasClass(UNAVAILABLE, 'focused'));

        await app.press('Enter');
        assert.deepEqual(storedSelection(app), before);

        // The next refresh still shows the substitute found by the saved coords.
        await app.click('#condition-container');
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assert.equal(app.text('#subtitle-value'), 'Grič');
        assert.deepEqual(storedSelection(app), before);
    });

    test('control: clicking the unavailable entry does not select it', async () => {
        const app = await openWithUnavailableEntry();
        const before = storedSelection(app);

        // The entry has `pointer-events: none`, so a real click at its position lands on
        // the surrounding listbox; this click is delivered to the entry regardless.
        await app.click(UNAVAILABLE);
        assert.deepEqual(storedSelection(app), before);
        assert.ok(app.visible('#location-dropdown'));
    });
});

// =============================================================================
// The default source
// =============================================================================

test('the URL names the source only when it is not the default (pljusak)', async () => {
    // No URL parameter and nothing saved: pljusak.
    let app = await startApp({ geolocation: { lat: 45.81, lon: 15.97 } });
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.equal(app.text('#subtitle-value'), 'Trešnjevka');
    assert.equal(app.urlSource, null);

    // DHMZ is not the default, so the URL says so.
    await app.click('#source-trigger');
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.text('#subtitle-value'), 'Grič');
    assert.equal(app.urlSource, 'dhmz');
    app = await app.reload();
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.text('#subtitle-value'), 'Grič');

    // Back on pljusak, the parameter is dropped and a reload stays on pljusak.
    await app.click('#source-trigger');
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.equal(app.text('#subtitle-value'), 'Trešnjevka');
    assert.equal(app.urlSource, null);
    app = await app.reload();
    assert.equal(app.text('#source-trigger'), 'pljusak');
    assert.equal(app.text('#subtitle-value'), 'Trešnjevka');
});

test('a URL naming DHMZ overrides the default on a fresh device', async () => {
    const app = await startApp({
        url: 'https://widget.test/index.html?source=dhmz',
        geolocation: { lat: 45.81, lon: 15.97 },
    });
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.text('#subtitle-value'), 'Grič');
});

// =============================================================================
// Saved coords while a substitute station is shown
// =============================================================================

test('showing a substitute station keeps the saved coords of the selected one', async () => {
    const coords = { lat: 45.801, lon: 15.951 };
    const app = await startApp({ source: 'dhmz', location: 'Zagreb, Trešnjevka', coords });

    // The saved pljusak station is not in the DHMZ list, so the nearest station by saved
    // coords (Zagreb-Grič) stands in for it.
    assert.equal(app.text('#subtitle-value'), 'Grič');
    // Refresh, so the fallback runs a second time from whatever coords were saved.
    await app.click('#condition-container');
    assert.equal(app.count('Displaying:'), 2);
    assert.ok(!app.hasClass('#widget', 'refreshing'));

    assert.deepEqual(storedSelection(app), { location: 'Zagreb, Trešnjevka', coords });
});

test('control: showing the selected station itself saves its coords', async () => {
    const app = await startApp({ source: 'dhmz', location: 'Zagreb-Maksimir' });

    assert.equal(app.text('#subtitle-value'), 'Maksimir');
    assert.deepEqual(storedSelection(app).coords, { lat: 45.822, lon: 16.034 });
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
    async () => {
        const app = await startApp({
            source: 'dhmz', location: 'Bjelovar',
            // In Zagreb, next to Zagreb-Grič
            geolocation: { lat: 45.815, lon: 15.975 },
            handlers: {
                dhmz: ({ n }) => dhmzXml({
                    stations: n === 1 ? STATIONS_WITH_BAD_LAT : DHMZ_STATIONS,
                }),
            },
        });

        // The station stays selectable by name, but has no coords to save.
        assert.equal(app.text('#title'), 'Bjelovar');
        assert.ok(!app.hasClass('#widget', 'refreshing'));
        assert.equal(storedSelection(app).coords, null);

        // The station disappears from the data. Split-Marjan is the station nearest to
        // (0, 0); the user's own position points to Zagreb-Grič.
        await app.click('#condition-container');
        assert.equal(app.count('Displaying:'), 2);
        assert.equal(app.text('#title'), 'Zagreb');
        assert.equal(app.text('#subtitle-value'), 'Grič');
        assert.equal(app.count('by saved coords'), 0);
    });

test('saved coords that are not numbers are ignored', async () => {
    const app = await startApp({
        source: 'dhmz', location: 'Bjelovar', coords: { lat: null, lon: null },
        geolocation: { lat: 45.815, lon: 15.975 },
    });

    // Bjelovar is not in the data. Saved coords of null would stand for (0, 0), whose
    // nearest station is Split-Marjan; without usable coords, "Najbliža" takes over.
    assert.ok(app.count('Displaying:') > 0);
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    assert.equal(app.text('#subtitle-value'), 'Grič');
    assert.equal(app.count('by saved coords'), 0);
});
