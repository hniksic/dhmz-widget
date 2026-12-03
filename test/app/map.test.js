/**
 * The station map: touch handling, and what the dots show.
 *
 * Touch sequences are dispatched as synthetic touch events on the map's SVG element,
 * which reach the same listeners that real touches do. jsdom has no layout, so every
 * element is given the same 400x400 box at the origin, which is all the map's coordinate
 * conversion needs.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    HOUR, PLJUSAK_STATIONS, T0, pljusakHtml, startApp, zagrebTime,
} from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

const SIZE = 400;
/** Side of the map's SVG viewBox (StationMap.config.viewBox). */
const VIEW_BOX = 100;

/** Opens the map on DHMZ data with a known selection and no user location. */
async function openMap() {
    const app = await startApp({
        source: 'dhmz', location: 'Zagreb-Grič',
        init: window => {
            window.Element.prototype.getBoundingClientRect = () => ({
                x: 0, y: 0, left: 0, top: 0, right: SIZE, bottom: SIZE,
                width: SIZE, height: SIZE,
            });
        },
    });
    assert.equal(app.text('#subtitle-value'), 'Grič');
    await app.click('#map-trigger');
    assert.ok(app.visible('#map-modal'));
    assert.equal(app.$$('.station-dot[data-station="Split-Marjan"]').length, 1);
    return app;
}

/** Opens the map on pljusak data with the given stations, the first one selected. */
async function openPljusakMap(stations) {
    const app = await startApp({
        source: 'pljusak', location: stations[0].name,
        handlers: { pljusak: pljusakHtml({ stations }) },
    });
    await app.click('#map-trigger');
    assert.ok(app.visible('#map-modal'));
    return app;
}

/**
 * Dispatches a touch event of `type` on the map SVG and settles.
 * @param {App} app
 * @param {string} type - touchstart, touchmove, touchend or touchcancel
 * @param {Array<{id: number, x: number, y: number}>} touches - Fingers on the screen
 *        after the event
 * @param {Array<{id: number, x: number, y: number}>} changed - Fingers this event is
 *        about
 */
async function touch(app, type, touches, changed = touches) {
    const svg = app.$('#station-map');
    const make = t => ({ identifier: t.id, target: svg, clientX: t.x, clientY: t.y });
    const event = new app.window.Event(type, {
        bubbles: true, cancelable: type !== 'touchcancel',
    });
    event.touches = touches.map(make);
    event.targetTouches = touches.map(make);
    event.changedTouches = changed.map(make);
    svg.dispatchEvent(event);
    await app.settle();
}

/** Where a station dot is on the screen. */
function dotCenter(app, station) {
    const dot = app.$(`.station-dot[data-station="${station}"]`);
    return {
        x: parseFloat(dot.getAttribute('cx')) / VIEW_BOX * SIZE,
        y: parseFloat(dot.getAttribute('cy')) / VIEW_BOX * SIZE,
    };
}

/** A single-finger tap at `point`. */
async function tap(app, point) {
    const finger = { id: 9, ...point };
    await touch(app, 'touchstart', [finger]);
    await touch(app, 'touchend', [], [finger]);
}

/** Checks that the station is the one highlighted by a tap, with its label shown. */
function assertTapped(app, station) {
    const tapped = app.$$('.station-dot.tapped');
    assert.deepEqual(tapped.map(dot => dot.dataset.station), [station]);
    assert.ok(app.visible('#station-label'));
    assert.equal(app.text('#station-label'), station);
}

// =============================================================================
// TESTS
// =============================================================================

describe('an interrupted touch gesture does not swallow the next tap', () => {
    test('control: a tap on a station highlights it', async () => {
        const app = await openMap();
        await tap(app, dotCenter(app, 'Split-Marjan'));
        assertTapped(app, 'Split-Marjan');
    });

    test('a tap after a canceled pinch highlights the station', async () => {
        const app = await openMap();
        const a = { id: 1, x: 100, y: 200 };
        const b = { id: 2, x: 200, y: 300 };
        await touch(app, 'touchstart', [a]);
        await touch(app, 'touchstart', [a, b], [b]);
        await touch(app, 'touchmove', [{ ...a, x: 90 }, { ...b, x: 210 }]);
        await touch(app, 'touchcancel', [], [a, b]);

        await tap(app, dotCenter(app, 'Split-Marjan'));
        assertTapped(app, 'Split-Marjan');
    });

    test('a tap on the backdrop after a canceled pan closes the map', async () => {
        const app = await openMap();
        // Zoom in so that a single finger pans.
        const before = dotCenter(app, 'Split-Marjan');
        app.$('#station-map').dispatchEvent(new app.window.WheelEvent('wheel', {
            bubbles: true, cancelable: true, deltaY: -500,
            clientX: SIZE / 2, clientY: SIZE / 2,
        }));
        await app.settle();
        assert.notDeepEqual(dotCenter(app, 'Split-Marjan'), before);

        const finger = { id: 1, x: 50, y: 50 };
        const zoomed = dotCenter(app, 'Split-Marjan');
        await touch(app, 'touchstart', [finger]);
        await touch(app, 'touchmove', [{ ...finger, x: 90, y: 90 }]);
        assert.notDeepEqual(dotCenter(app, 'Split-Marjan'), zoomed);
        await touch(app, 'touchcancel', [], [finger]);

        // A tap outside the map content lands on the modal backdrop.
        await app.click('#map-modal');
        assert.ok(!app.visible('#map-modal'));
    });
});

describe('what the map shows', () => {
    test('dot colors follow a fixed temperature scale, clamped at its ends', async () => {
        const temps = { A: -25, B: -10, C: -5, D: 6, E: 29.5, F: 35, G: 41 };
        const app = await openPljusakMap(Object.entries(temps).map(([name, temp], i) => ({
            ...PLJUSAK_STATIONS[0], name, lat: 45 + i * 0.1, temp,
        })));
        const fill = name => app.$(`.station-dot[data-station="${name}"]`)
            .style.getPropertyValue('--dot-fill');
        assert.deepEqual(Object.keys(temps).map(fill), [
            'var(--temp-frost)',
            'var(--temp-frost)',
            'color-mix(in oklab, var(--temp-cold) 50%, var(--temp-frost))',
            'color-mix(in oklab, var(--temp-mild) 50%, var(--temp-cold))',
            'color-mix(in oklab, var(--temp-hot) 50%, var(--temp-warm))',
            'var(--temp-hot)',
            'var(--temp-hot)',
        ]);
    });

    test('rain halos are shown where two stations close together report rain', async () => {
        const station = (name, lat, lon, temp, rain1h, extra = {}) => ({
            ...PLJUSAK_STATIONS[0], name, lat, lon, temp, rain1h, ...extra,
        });
        const twoHoursAgo = zagrebTime(new Date(T0.getTime() - 2 * HOUR));
        const app = await openPljusakMap([
            // Rain in Zagreb at two stations 9 km apart: both show it.
            station('Zagreb A', 45.80, 15.95, 8, 2),
            station('Zagreb B', 45.85, 16.05, 8, 0.2),
            // A faulty gauge: lots of rain at -6 °C, next to a station below one tip.
            station('Varaždin A', 46.31, 16.33, -6, 24.6),
            station('Varaždin B', 46.30, 16.40, 8, 0.1),
            // Rain at a single station, with nothing around it.
            station('Osijek', 45.55, 18.69, 8, 3),
            // Two stations in Split, but one of them reported two hours ago.
            station('Split A', 43.50, 16.44, 8, 1, { time: twoHoursAgo }),
            station('Split B', 43.52, 16.47, 8, 1),
        ]);
        const halos = app.$$('.rain-halo');
        assert.deepEqual(halos.map(h => h.dataset.station), ['Zagreb A', 'Zagreb B']);
        const [heavier, lighter] = halos.map(h => Number(h.getAttribute('opacity')));
        assert.ok(heavier > lighter && lighter > 0, `${heavier} > ${lighter} > 0`);
    });

    test('the DHMZ map has no rain halos', async () => {
        const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič' });
        await app.click('#map-trigger');
        assert.ok(app.$$('.station-dot').length > 0);
        assert.equal(app.$$('.rain-halo').length, 0);
    });
});
