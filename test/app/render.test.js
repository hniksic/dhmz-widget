/**
 * Render-path checks: rendering around the Open-Meteo request, the "unchanged data"
 * skip, the felt temperature, the condition line, the forecast link lookup, and the time
 * label.
 *
 * Tests marked "control" run the same scenario without the fault, to show that the
 * selectors, fixtures and mocks are sound.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    startApp, gate, dhmzXml, pljusakHtml, DHMZ_STATIONS, PLJUSAK_STATIONS,
    T0, MINUTE, HOUR,
} from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** Starts the app on pljusak with Zagreb, Trešnjevka selected. */
function startPljusak(options = {}) {
    return startApp({ source: 'pljusak', location: 'Zagreb, Trešnjevka', ...options });
}

/** Starts the app on DHMZ with Zagreb-Grič selected. */
function startDhmz(options = {}) {
    return startApp({ source: 'dhmz', location: 'Zagreb-Grič', ...options });
}

/** Number of render decisions so far (either a render or an "unchanged" skip). */
function decisions(app) {
    return app.count('Displaying:') + app.count('Data unchanged, skipping render');
}

function openMeteoReply(code = 3, precipitation = undefined) {
    return { body: JSON.stringify({ current: { weather_code: code, precipitation } }) };
}

const YRNO_FOUND = {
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
    body: JSON.stringify({ address: { suburb: 'Gornji Grad', city: 'Zagreb' } }),
};

/** The condition line while it has no text: blank (a non-breaking space) or a dash. */
const NO_CONDITION = /^\s*$|^—$/;

// =============================================================================
// Rendering around the Open-Meteo request
// =============================================================================

test('pljusak details do not wait for Open-Meteo', async () => {
    const openMeteo = gate();
    const app = await startPljusak({
        handlers: {
            openMeteo: async () => { await openMeteo.promise; return openMeteoReply(); },
        },
    });

    // Open-Meteo has been asked and is still pending; the station's own values are
    // already shown.
    assert.equal(app.text('#temperature'), '5.6');
    assert.equal(app.requestsTo('openMeteo').length, 1);
    assert.ok(!app.hasClass('#humidity-container', 'empty'));
    assert.ok(!app.hasClass('#pressure-container', 'empty'));
    assert.ok(!app.hasClass('#wind-container', 'empty'));
    assert.equal(app.text('#humidity'), '78');
    assert.equal(app.text('#wind'), '1.8');
    assert.equal(app.text('#wind-direction'), 'NE');
    assert.ok(app.visible('#forecast-link'));

    // The answer changes none of that.
    openMeteo.open();
    await app.settle();
    assert.equal(app.text('#humidity'), '78');
    assert.equal(app.text('#wind'), '1.8');
    assert.equal(app.text('#wind-direction'), 'NE');
});

test('a stale render does not overwrite a newer one', async () => {
    const firstOpenMeteo = gate();
    const app = await startPljusak({
        handlers: {
            openMeteo: async ({ n }) => {
                if (n === 1) await firstOpenMeteo.promise;
                return openMeteoReply();
            },
        },
    });

    // Station X (Trešnjevka) is rendering and stuck on its Open-Meteo request.
    assert.equal(app.text('#temperature'), '5.6');
    assert.equal(app.requestsTo('openMeteo').length, 1);

    // Switch to station Y (Žnjan), whose Open-Meteo request answers at once.
    await app.selectLocation('Split, Žnjan');
    assert.equal(app.text('#title'), 'Split');
    assert.equal(app.text('#temperature'), '14.4');
    assert.equal(app.text('#humidity'), '60');
    assert.ok(app.visible('#forecast-link'));
    assert.equal(app.count('Weather: WMO'), 1);
    const conditionY = app.text('#condition');

    // Let X's render resume. Open-Meteo is the last thing a render waits for, so once
    // X's answer has been processed, X's writes (if any) are done.
    firstOpenMeteo.open();
    await app.settle();
    assert.equal(app.count('Weather: WMO') + app.count('Failed to fetch weather'), 2);
    assert.equal(app.count('yr.no: no close match'), 2);

    assert.equal(app.text('#condition'), conditionY);
    assert.equal(app.text('#title'), 'Split');
    assert.equal(app.text('#temperature'), '14.4');
    assert.equal(app.text('#humidity'), '60');
    assert.equal(app.text('#pressure'), '1013');
    assert.equal(app.text('#wind'), '4.2');
    assert.equal(app.text('#wind-direction'), 'SE');
    assert.ok(app.visible('#forecast-link'));
});

test('an error shown while a render waits for Open-Meteo stays up', async () => {
    const openMeteo = gate();
    const app = await startPljusak({
        handlers: {
            openMeteo: async () => { await openMeteo.promise; return openMeteoReply(); },
        },
    });

    // The station is rendering and waiting on Open-Meteo.
    assert.equal(app.text('#temperature'), '5.6');
    assert.equal(app.requestsTo('openMeteo').length, 1);
    const conditionBefore = app.text('#condition');

    // Pick "Najbliža"; geolocation is denied, so the error screen replaces the weather.
    await app.selectLocation('Najbliža');
    assert.ok(app.visible('#error'));
    assert.match(app.text('#error-message'), /Lokacija je onemogućena/);

    // Let the superseded render resume; it must not touch the display.
    openMeteo.open();
    await app.settle();
    assert.equal(app.count('Weather: WMO') + app.count('Failed to fetch weather'), 1);
    assert.ok(app.visible('#error'));
    assert.ok(!app.visible('#weather'));
    assert.equal(app.text('#condition'), conditionBefore);

    // The usual station button is hidden along with the weather.
    assert.ok(app.visible('#error-location'));
    await app.click('#error-location');
    await app.click('.location-option[data-value="Split, Žnjan"]');
    assert.ok(app.visible('#weather'));
    assert.equal(app.text('#title'), 'Split');
});

test('control: switching stations after X finished shows Y consistently', async () => {
    const app = await startPljusak();
    assert.equal(app.text('#humidity'), '78');
    assert.ok(app.visible('#forecast-link'));

    await app.selectLocation('Split, Žnjan');
    assert.equal(app.requestsTo('openMeteo').length, 2);
    assert.equal(app.text('#title'), 'Split');
    assert.equal(app.text('#temperature'), '14.4');
    assert.equal(app.text('#humidity'), '60');
    assert.equal(app.text('#pressure'), '1013');
    assert.equal(app.text('#wind'), '4.2');
    assert.equal(app.text('#wind-direction'), 'SE');
    assert.ok(app.visible('#forecast-link'));
});

// =============================================================================
// The "unchanged data" skip
// =============================================================================

/**
 * Loads pljusak, then lets the device sleep for `sleepMs` and wake up with the app in
 * front, which refreshes the data once. Both fetches return the same body.
 */
async function pljusakTwoIdenticalFetches(sleepMs) {
    const body = pljusakHtml();
    const app = await startPljusak({ handlers: { pljusak: () => body } });
    assert.equal(app.text('#humidity'), '78');
    assert.equal(decisions(app), 1);

    await app.jump(sleepMs);
    await app.focus();
    assert.equal(app.requestsTo('pljusak').length, 2);
    assert.equal(decisions(app), 2);
    return app;
}

test('pljusak: identical data on refresh skips the render', async () => {
    // A refresh does not land on the same millisecond phase as the previous one; 234 ms
    // stands in for the arbitrary offset of a real refresh.
    const app = await pljusakTwoIdenticalFetches(61_234);
    assert.equal(app.count('Data unchanged, skipping render'), 1);
    assert.equal(app.count('Displaying:'), 1);
});

test('pljusak control: the skip triggers when both fetches share the ms phase', async () => {
    // Same data, refresh exactly 61 s later: the parsed measurement times coincide.
    const app = await pljusakTwoIdenticalFetches(61_000);
    assert.equal(app.count('Data unchanged, skipping render'), 1);
    assert.equal(app.count('Displaying:'), 1);
});

/**
 * Loads DHMZ at T0 (12:20) with the feed reporting the 12h measurement, then lets the
 * device sleep for `sleepMs` and wake up with the app in front, which refreshes the data
 * once. With `changeData`, the second fetch reports a different temperature for the same
 * measurement hour.
 */
async function dhmzRefreshLater(sleepMs, { changeData = false } = {}) {
    const first = dhmzXml({ time: T0 });
    const changed = dhmzXml({
        time: T0,
        stations: [{
            name: 'Zagreb-Grič', lat: 45.814, lon: 15.972, temp: 6.3, humidity: 80,
            pressure: 1015.2, trend: '+0.5', windDir: 'NE', wind: 2.1,
            condition: 'oblačno',
        }],
    });
    const app = await startDhmz({
        handlers: { dhmz: ({ n }) => (changeData && n > 1 ? changed : first) },
    });
    assert.equal(app.text('#temperature'), '5.2');
    assert.equal(app.text('#time'), '12h');
    assert.ok(!app.hasClass('#time', 'stale'));

    await app.jump(sleepMs);
    await app.focus();
    assert.equal(app.requestsTo('dhmz').length, 2);
    assert.equal(decisions(app), 2);
    return app;
}

test('DHMZ: unchanged data turns stale after two hours', async () => {
    // DHMZ publishes a reading well after the hour it is stamped with, so its stale
    // threshold is two hours. The 12h reading is 2h20m old after this refresh.
    const app = await dhmzRefreshLater(2 * HOUR);
    // The skip is what happens here; the label still reflects the data's age.
    assert.equal(app.count('Data unchanged, skipping render'), 1);
    assert.equal(app.text('#time'), '12h');
    assert.ok(app.hasClass('#time', 'stale'));
});

test('DHMZ: unchanged data 90 minutes old is not stale', async () => {
    // The 12h reading is 1h30m old after this refresh, which is normal for DHMZ.
    const app = await dhmzRefreshLater(70 * MINUTE);
    assert.equal(app.count('Data unchanged, skipping render'), 1);
    assert.equal(app.text('#time'), '12h');
    assert.ok(!app.hasClass('#time', 'stale'));
});

test('DHMZ: unchanged data shows "staro" after 23 hours', async () => {
    const app = await dhmzRefreshLater(24 * HOUR);
    assert.equal(app.count('Data unchanged, skipping render'), 1);
    assert.equal(app.text('#time'), 'staro');
    assert.ok(app.hasClass('#time', 'stale'));
});

test('DHMZ control: changed data with an old timestamp is marked stale', async () => {
    const app = await dhmzRefreshLater(2 * HOUR, { changeData: true });
    assert.equal(app.count('Displaying:'), 2);
    assert.equal(app.text('#temperature'), '6.3');
    assert.equal(app.text('#time'), '12h');
    assert.ok(app.hasClass('#time', 'stale'));
});

// =============================================================================
// Distance warning when the render is skipped
// =============================================================================

test('the distance warning follows the user when the nearest station is unchanged',
    async () => {
        // Due west of Zagreb-Grič, which stays the nearest station: 30 km, then 50 km
        // away.
        let position = { lat: 45.814, lon: 15.585 };
        const app = await startApp({
            source: 'dhmz', location: 'Najbliža', geolocation: () => position,
            handlers: { dhmz: () => dhmzXml({ time: T0 }) },
        });
        assert.equal(app.text('#title'), 'Zagreb');
        assert.ok(app.visible('#distance-warning'));
        assert.equal(app.text('#distance-value'), '30');

        position = { lat: 45.814, lon: 15.327 };
        await app.jump(61_000);
        await app.focus();
        assert.equal(app.requestsTo('dhmz').length, 2);
        assert.ok(app.count('Data unchanged, skipping render') > 0);

        assert.equal(app.text('#distance-value'), '50');
        assert.ok(app.visible('#distance-warning'));
        assert.equal(app.text('#subtitle-value'), 'Grič');
        assert.equal(app.count('Displaying:'), 1);
    });

// =============================================================================
// Felt temperature in the info line
// =============================================================================

test('DHMZ: a cold wind shows the felt temperature, the default calm data does not',
    async () => {
        const app = await startDhmz({
            handlers: {
                dhmz: () => dhmzXml({
                    stations: [{ ...DHMZ_STATIONS[0], temp: 2.0, wind: 8 }],
                }),
            },
        });
        assert.ok(app.visible('#feels-like'));
        assert.equal(app.text('#feels-like-value'), '-4');

        // 5.2 °C at 2.1 m/s feels like 3.5 °C, less than 3 degrees colder
        const calm = await startDhmz();
        assert.ok(!calm.visible('#feels-like'));
    });

test('pljusak: the felt temperature hides on refresh when it nears the measured one',
    async () => {
        // At 5 °C, a 4 m/s wind feels like 1.8 °C and a 3.5 m/s wind like 2.1 °C: just
        // over and just under the threshold of 3 degrees
        const withWind = wind => pljusakHtml({
            stations: [{ ...PLJUSAK_STATIONS[0], temp: 5.0, wind }],
        });
        const app = await startPljusak({
            handlers: { pljusak: ({ n }) => withWind(n > 1 ? 3.5 : 4) },
        });
        assert.ok(app.visible('#feels-like'));
        assert.equal(app.text('#feels-like-value'), '2');

        await app.jump(61_234);
        await app.focus();
        assert.equal(app.count('Displaying:'), 2);
        assert.ok(!app.visible('#feels-like'));
    });

// =============================================================================
// Time label on a device outside Croatia
// =============================================================================

test('the pljusak time label shows the Zagreb wall-clock time on a device elsewhere',
    async () => {
        // Measured at 12:18 in Zagreb, which is 06:18 on the device.
        const app = await startPljusak({ timezone: 'America/New_York' });
        assert.equal(app.window.eval('new Date().getHours()'), 6);

        assert.equal(app.text('#temperature'), '5.6');
        assert.equal(app.text('#time'), '12:18');
    });

// =============================================================================
// The condition line
// =============================================================================

/**
 * Records every distinct text #condition takes on.
 * @returns {{init: (window: Window) => void, log: string[]}} `init` goes to startApp()
 */
function conditionRecorder() {
    const log = [];
    const init = window => {
        new window.MutationObserver(() => {
            const text = window.document.getElementById('condition').textContent;
            const last = log.length ? log[log.length - 1] : ' ';
            if (text !== last) log.push(text);
        }).observe(window.document, { subtree: true, childList: true, characterData: true });
    };
    return { init, log };
}

test('the pljusak condition line is set once per load', async () => {
    // Thunderstorm, so the Open-Meteo-based text cannot coincide with a plain
    // temperature-based one. Open-Meteo answers only after the station data is up, as
    // it does with a realistic latency.
    const openMeteo = gate();
    const { init, log } = conditionRecorder();
    const app = await startPljusak({
        init,
        handlers: {
            openMeteo: async () => { await openMeteo.promise; return openMeteoReply(95); },
        },
    });
    assert.equal(app.text('#humidity'), '78');
    assert.deepEqual(log, []);

    openMeteo.open();
    await app.settle();
    assert.equal(app.count('Weather: WMO 95'), 1);
    assert.equal(log.length, 1);
});

test('drizzle with the least amount Open-Meteo reports is taken for an overcast sky',
    async () => {
        const app = await startPljusak({
            handlers: { openMeteo: () => openMeteoReply(53, 0.1) },
        });
        assert.equal(app.count('Weather: WMO 53 with 0.1 mm → cloudy'), 1);
        assert.doesNotMatch(app.text('#condition'), /ki[šs]|rosulj|romin/i);
    });

test('control: drizzle with more precipitation behind it is kept', async () => {
    const app = await startPljusak({
        handlers: { openMeteo: () => openMeteoReply(53, 0.2) },
    });
    assert.equal(app.count('Weather: WMO 53 with 0.2 mm → drizzle'), 1);
});

test('without Open-Meteo the condition line is set once from the measured values',
    async () => {
        const { init, log } = conditionRecorder();
        const app = await startPljusak({
            init, handlers: { openMeteo: { status: 500, body: 'error' } },
        });

        assert.equal(app.count('Open-Meteo API error'), 1);
        assert.doesNotMatch(app.text('#condition'), NO_CONDITION);
        assert.equal(log.length, 1);
    });

test('when Open-Meteo times out the condition line is set from the measured values',
    async () => {
        const { init, log } = conditionRecorder();
        const app = await startPljusak({
            // Open-Meteo never answers.
            init, handlers: { openMeteo: () => new Promise(() => {}) },
        });

        // The details are up while the condition line waits on its placeholder.
        assert.equal(app.text('#humidity'), '78');
        assert.deepEqual(log, []);

        // Just short of the timeout nothing has changed; at the timeout the text is set.
        await app.advance(3999);
        assert.deepEqual(log, []);
        await app.advance(1);
        assert.equal(app.count('Failed to fetch weather: timeout'), 1);
        assert.doesNotMatch(app.text('#condition'), NO_CONDITION);
        assert.equal(log.length, 1);
    });

test('a re-render of the same station keeps the text until the new one is ready',
    async () => {
        const secondOpenMeteo = gate();
        const body = pljusakHtml();
        const { init, log } = conditionRecorder();
        const app = await startPljusak({
            init,
            handlers: {
                pljusak: () => body,
                openMeteo: async ({ n }) => {
                    if (n === 2) await secondOpenMeteo.promise;
                    return openMeteoReply(95);
                },
            },
        });
        assert.equal(app.count('Weather: WMO 95'), 1);
        const first = app.text('#condition');

        // Past the Open-Meteo cache lifetime, so the re-render has to wait for it again.
        await app.jump(16 * MINUTE);
        await app.click('#condition-container');
        assert.equal(app.count('Displaying:'), 2);
        assert.equal(app.requestsTo('openMeteo').length, 2);
        assert.equal(app.text('#condition'), first);

        secondOpenMeteo.open();
        await app.settle();
        assert.equal(app.count('Weather: WMO 95'), 2);
        // The first text, then possibly a rephrased one; never a blank in between.
        assert.ok(log.length >= 1 && log.length <= 2, JSON.stringify(log));
        assert.equal(log[0], first);
        for (const text of log) assert.doesNotMatch(text, NO_CONDITION);
    });

test('control: the DHMZ condition line is set once per load', async () => {
    const { init, log } = conditionRecorder();
    const app = await startDhmz({ init });

    assert.equal(app.text('#humidity'), '80');
    assert.ok(app.visible('#forecast-link'));
    assert.deepEqual(log, ['Pretežno oblačno']);
});

// =============================================================================
// The yr.no forecast link
// =============================================================================

test('a transient yr.no failure is not cached for the session', async () => {
    let yrnoUp = false;
    const yrnoRecovered = gate();
    const app = await startDhmz({
        handlers: {
            nominatim: NOMINATIM_FOUND,
            yrno: async () => {
                if (!yrnoUp) return { status: 503, body: 'unavailable' };
                await yrnoRecovered.promise;
                return YRNO_FOUND;
            },
        },
    });

    // First lookup fails at yr.no and falls back to the coordinate URL.
    const link = app.$('#forecast-link');
    assert.ok(app.visible(link));
    assert.equal(link.href, GRIC_FALLBACK_URL);
    // Two searches (the Nominatim query "Gornji Grad, Zagreb" and the station name), each
    // tried on two proxies while yr.no fails.
    assert.equal(app.requestsTo('yrno').length, 4);

    // yr.no recovers; tap to refresh (forces a re-render of the same station).
    yrnoUp = true;
    await app.click('#condition-container');
    assert.equal(app.count('Displaying:'), 2);

    // While the retry waits for yr.no, the fallback link stays up.
    assert.ok(app.requestsTo('yrno').length > 4);
    assert.ok(app.visible(link));
    assert.equal(link.href, GRIC_FALLBACK_URL);

    // Once the retry succeeds, the link switches to the named location. Each of the two
    // searches was answered by the first proxy.
    yrnoRecovered.open();
    await app.settle();
    assert.ok(app.visible(link));
    assert.equal(link.href, YRNO_NAMED_URL);
    assert.equal(app.requestsTo('yrno').length, 4 + 2);
});

test('a retried forecast lookup that ends after a station switch leaves the link alone',
    async () => {
        let yrnoUp = false;
        const gricRetry = gate();
        const app = await startDhmz({
            handlers: {
                // Only Zagreb-Grič has a place name; Split-Marjan's lookup finds no
                // match.
                nominatim: ({ url }) => (url.includes('lat=45.814') ? NOMINATIM_FOUND : '{}'),
                yrno: async ({ url }) => {
                    if (!yrnoUp) return { status: 503, body: 'unavailable' };
                    if (!url.includes('Split')) await gricRetry.promise;
                    return url.includes('Split') ? '{}' : YRNO_FOUND;
                },
            },
        });
        const link = app.$('#forecast-link');
        assert.equal(link.href, GRIC_FALLBACK_URL);
        assert.ok(app.visible(link));

        // Retry for Zagreb-Grič, stuck at yr.no.
        yrnoUp = true;
        const yrnoBefore = app.requestsTo('yrno').length;
        await app.click('#condition-container');
        assert.equal(app.count('Displaying:'), 2);
        assert.ok(app.requestsTo('yrno').length > yrnoBefore);

        // Switch to Split-Marjan, whose lookup ends with its coordinate URL.
        await app.selectLocation('Split-Marjan');
        assert.equal(app.text('#title'), 'Split');
        assert.equal(link.href, SPLIT_FALLBACK_URL);
        assert.ok(app.visible(link));

        // Zagreb-Grič's retry succeeds now, but its render has been superseded.
        gricRetry.open();
        await app.settle();
        assert.equal(app.count('yr.no: 2-3186886'), 1);
        assert.equal(link.href, SPLIT_FALLBACK_URL);
        assert.ok(app.visible(link));
    });

test('control: a lookup that found no close match is kept for the session', async () => {
    // yr.no answers, but with no locations.
    const app = await startDhmz({ handlers: { nominatim: NOMINATIM_FOUND } });
    const link = app.$('#forecast-link');
    assert.equal(link.href, GRIC_FALLBACK_URL);
    assert.ok(app.visible(link));
    assert.equal(app.requestsTo('yrno').length, 2);

    await app.click('#condition-container');
    assert.equal(app.count('Displaying:'), 2);
    assert.ok(app.visible(link));
    assert.equal(link.href, GRIC_FALLBACK_URL);
    assert.equal(app.requestsTo('yrno').length, 2);
    assert.equal(app.requestsTo('nominatim').length, 1);
});

test('control: a working yr.no yields the named forecast URL', async () => {
    const app = await startDhmz({
        handlers: { nominatim: NOMINATIM_FOUND, yrno: YRNO_FOUND },
    });
    assert.ok(app.visible('#forecast-link'));
    assert.equal(app.$('#forecast-link').href, YRNO_NAMED_URL);
});

test('overlapping renders of one station share a single forecast lookup', async () => {
    const nominatim = gate();
    const app = await startDhmz({
        handlers: {
            nominatim: async () => { await nominatim.promise; return NOMINATIM_FOUND; },
            yrno: YRNO_FOUND,
        },
    });

    // The first render's lookup is waiting on Nominatim.
    assert.equal(app.text('#temperature'), '5.2');
    assert.equal(app.requestsTo('nominatim').length, 1);

    // Tap to refresh: a second render of the same station while the lookup is still
    // pending.
    await app.click('#condition-container');
    assert.equal(app.count('Displaying:'), 2);
    nominatim.open();
    await app.settle();
    assert.ok(app.visible('#forecast-link'));
    assert.equal(app.$('#forecast-link').href, YRNO_NAMED_URL);

    assert.equal(app.requestsTo('nominatim').length, 1);
    assert.equal(
        app.requestsTo('yrno').filter(r => r.url.includes('q=Zagreb-Gri')).length, 1);
});

// =============================================================================
// The Nominatim request
// =============================================================================

test('the Nominatim request sends no custom headers', async () => {
    // A request with custom headers would need a CORS preflight, and a User-Agent header
    // would not be sent by the browser anyway.
    const app = await startDhmz({ handlers: { nominatim: NOMINATIM_FOUND } });
    assert.ok(app.visible('#forecast-link'));

    const requests = app.requestsTo('nominatim');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.headers, undefined);
    assert.equal(requests[0].init.method, undefined);
});
