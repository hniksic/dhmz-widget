/**
 * DHMZ parser robustness against malformed data and foreign timezones, checked through
 * what the app shows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, dhmzXml, DHMZ_STATIONS, T0, HOUR } from './harness.js';

/** Starts the app on DHMZ with Zagreb-Grič selected and `xml` as the DHMZ answer. */
async function start(xml, options = {}) {
    const app = await startApp({
        source: 'dhmz', location: 'Zagreb-Grič', handlers: { dhmz: xml }, ...options,
    });
    assert.equal(app.text('#title'), 'Zagreb');
    assert.ok(!app.hasClass('#widget', 'refreshing'));
    return app;
}

test('a non-numeric DHMZ temperature is never displayed as NaN', async () => {
    const stations = DHMZ_STATIONS.map(s =>
        s.name === 'Zagreb-Grič' ? { ...s, temp: 'n/a' } : s);
    const app = await start(dhmzXml({ stations }));
    assert.doesNotMatch(app.text('#temperature'), /NaN/);
});

test('a malformed DHMZ hour is never displayed as NaN', async () => {
    const xml = dhmzXml().replace(/<Termin>\d+<\/Termin>/, '<Termin>??</Termin>');
    const app = await start(xml);
    assert.equal(app.text('#temperature'), '5.2');
    assert.doesNotMatch(app.text('#time'), /NaN/);
});

test('a DHMZ station named __proto__ is listed like any other', async () => {
    const stations = [...DHMZ_STATIONS, { ...DHMZ_STATIONS[2], name: '__proto__' }];
    const app = await start(dhmzXml({ stations }));
    assert.equal(app.$$('.location-option[data-value="__proto__"]').length, 1);
    assert.equal(app.$$('.location-option[data-value="Split-Marjan"]').length, 1);
});

test('control: three-hour-old DHMZ data is marked stale', async () => {
    const app = await start(dhmzXml({ time: new Date(T0 - 3 * HOUR) }));
    assert.equal(app.text('#time'), '9h');
    assert.ok(app.hasClass('#time', 'stale'));
});

test('control: fresh DHMZ data is not marked stale on a device in another timezone',
    async () => {
        const app = await start(dhmzXml(), { timezone: 'America/New_York' });
        assert.equal(app.text('#time'), '12h');
        assert.ok(!app.hasClass('#time', 'stale'));
    });

test('three-hour-old DHMZ data is marked stale on a device in another timezone',
    async () => {
        const app = await start(dhmzXml({ time: new Date(T0 - 3 * HOUR) }),
            { timezone: 'America/New_York' });
        assert.ok(app.hasClass('#time', 'stale'));
    });

test('the DHMZ time label shows the Zagreb hour on a device in another timezone',
    async () => {
        // The 9h measurement in Zagreb; the device's own clock shows 6:20.
        const app = await start(dhmzXml({ time: new Date(T0 - 3 * HOUR) }),
            { timezone: 'America/New_York' });
        assert.equal(app.window.eval('new Date().getHours()'), 6);
        assert.equal(app.text('#time'), '9h');
    });
