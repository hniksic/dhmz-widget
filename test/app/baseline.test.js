/**
 * Baseline: the app renders mocked data from both sources. If these fail, the harness is
 * broken and no other app test result can be trusted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './harness.js';

test('renders a DHMZ station', async () => {
    const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič' });

    assert.equal(app.text('#title'), 'Zagreb');
    assert.equal(app.text('#subtitle-value'), 'Grič');
    assert.equal(app.text('#temperature'), '5.2');
    assert.equal(app.text('#humidity'), '80');
    assert.equal(app.text('#source-trigger'), 'DHMZ');
    assert.equal(app.requestsTo('dhmz').length, 1);
    assert.equal(app.requests[0].proxy, 'morestina');
});

test('renders a pljusak station with the Open-Meteo condition', async () => {
    const app = await startApp({ source: 'pljusak', location: 'Zagreb, Trešnjevka' });

    assert.equal(app.text('#title'), 'Zagreb');
    assert.equal(app.text('#subtitle-value'), 'Trešnjevka');
    assert.equal(app.text('#temperature'), '5.6');
    assert.equal(app.text('#humidity'), '78');
    assert.equal(app.requestsTo('openMeteo').length, 1);
    assert.equal(app.count('Loaded 3 stations'), 1);
});

test('nearest station follows the stubbed geolocation', async () => {
    const app = await startApp({
        source: 'dhmz', location: 'Najbliža', geolocation: { lat: 43.51, lon: 16.44 },
    });

    assert.equal(app.text('#title'), 'Split');
    assert.equal(app.text('#temperature'), '14.1');
});
