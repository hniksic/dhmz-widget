/**
 * The station map: touch handling, and what the dots show.
 *
 * Touch sequences are dispatched as synthetic touch events on the map's SVG element,
 * which reach the same listeners that real touches do. jsdom has no layout, so every
 * element defaults to a 400x400 box at the origin.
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
/** Shorter side of the SVG viewBox, in map units. */
const VIEW_BOX = 100;

/** Gives every element the same SIZE x SIZE box at the origin. */
function layOut(window) {
    window.Element.prototype.getBoundingClientRect = () => ({
        x: 0, y: 0, left: 0, top: 0, right: SIZE, bottom: SIZE,
        width: SIZE, height: SIZE,
    });
}

/** Opens the map on DHMZ data with a known selection and no user location. */
async function openMap() {
    const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič', init: layOut });
    assert.equal(app.text('#subtitle-value'), 'Grič');
    await app.click('#map-trigger');
    assert.ok(app.visible('#map-modal'));
    assert.equal(app.$$('.station-dot[data-station="Split-Marjan"]').length, 1);
    return app;
}

/** Opens the map on pljusak data with the given stations, the first one selected. */
async function openPljusakMap(stations) {
    const app = await startApp({
        source: 'pljusak', location: stations[0].name, init: layOut,
        handlers: { pljusak: pljusakHtml({ stations }) },
    });
    // jsdom has no canvas. Capture the mask pixels just before PNG encoding.
    const canvas = app.window.HTMLCanvasElement.prototype;
    canvas.getContext = () => ({
        createImageData: (width, height) => ({
            width, height, data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData(pixels) { app.rainPixels = pixels; },
    });
    canvas.toDataURL = () => 'data:image/png;base64,';
    await app.click('#map-trigger');
    assert.ok(app.visible('#map-modal'));
    return app;
}

/** Rain opacity at a station on the initial, unzoomed square map. */
function rainAt(app, station) {
    const image = app.$('#rain-field image');
    const attr = name => Number(image.getAttribute(name));
    const dot = dotCenter(app, station);
    const { width, height, data } = app.rainPixels;
    const x = Math.floor((dot.x / SIZE * VIEW_BOX - attr('x')) / attr('width') * width);
    const y = Math.floor((dot.y / SIZE * VIEW_BOX - attr('y')) / attr('height') * height);
    if (x < 0 || x >= width || y < 0 || y >= height) return 0;
    return data[4 * (y * width + x) + 3] / 255;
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

/**
 * A user position south of Zagreb whose closest station (Zagreb, Trešnjevka) is far
 * enough on the whole map for a line between them, also when the station has a ring.
 */
const SOUTH_OF_ZAGREB = { lat: 45.45, lon: 15.95 };

/** Opens the map on the default pljusak data, at SOUTH_OF_ZAGREB. */
async function openMapWithPosition(location) {
    const app = await startApp({
        source: 'pljusak', location, geolocation: SOUTH_OF_ZAGREB, init: layOut,
    });
    await app.click('#map-trigger');
    assert.ok(app.visible('#map-modal'));
    return app;
}

/** Where the user position arrow is on the screen. */
function arrowCenter(app) {
    const transform = app.$('.user-arrow').getAttribute('transform');
    const [x, y] = transform.match(/translate\(([-\d.e]+) ([-\d.e]+)\)/)
        .slice(1).map(Number);
    return { x: x / VIEW_BOX * SIZE, y: y / VIEW_BOX * SIZE };
}

/** CSS translation since the map was last drawn, in pixels. */
function panOffset(app) {
    const { transform } = app.$('#station-map').style;
    if (!transform) return [0, 0];
    return transform.match(/translate3d\(([^,]+)px, ([^,]+)px,/).slice(1).map(Number);
}

/** Where a station dot is on the screen. */
function dotCenter(app, station) {
    const dot = app.$(`.station-dot[data-station="${station}"]`);
    const transform = dot.parentNode.getAttribute('transform');
    const [scale, dx, dy] = transform.match(/scale\(([^)]+)\) translate\(([^,]+), ([^)]+)\)/)
        .slice(1).map(Number);
    const [panX, panY] = panOffset(app);
    return {
        x: (Number(dot.getAttribute('cx')) + dx) * scale / VIEW_BOX * SIZE + panX,
        y: (Number(dot.getAttribute('cy')) + dy) * scale / VIEW_BOX * SIZE + panY,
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
    assert.ok(app.text('#station-label').startsWith(station));
}

/** The text of the label that a tap on the station's dot shows. */
async function tapLabel(app, station) {
    await tap(app, dotCenter(app, station));
    assertTapped(app, station);
    // The gap between name and temperature is two no-break spaces
    return app.text('#station-label').replaceAll('\u00a0', ' ');
}

// =============================================================================
// TESTS
// =============================================================================

test('rotating a phone keeps the map centered and taps aligned with the dots', async () => {
    const app = await openMap();
    const svg = app.$('#station-map');
    const station = 'Split-Marjan';
    const { x, y } = dotCenter(app, station);
    const resize = (width, height) => {
        app.$('#map-content').getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
        app.window.dispatchEvent(new app.window.Event('resize'));
    };

    resize(SIZE, 2 * SIZE);
    assert.equal(svg.getAttribute('viewBox'), '-25 -25 150 250');
    await tap(app, { x, y: y + SIZE / 2 });
    assertTapped(app, station);

    resize(2 * SIZE, SIZE);
    assert.equal(svg.getAttribute('viewBox'), '-25 -25 250 150');
    await tap(app, { x: x + SIZE / 2, y });
    assert.ok(!app.visible('#map-modal'));
    assert.equal(app.text('#title'), 'Split');
});

test('ending a pinch redraws at the finger midpoint without moving the station', async () => {
    const app = await openMap();
    const station = 'Split-Marjan';
    const { x, y } = dotCenter(app, station);
    const fingers = (center, radius) => [
        { id: 1, x: center - radius, y },
        { id: 2, x: center + radius, y },
    ];
    await touch(app, 'touchstart', fingers(x, 100));
    const moved = fingers(x + 10, 115);
    await touch(app, 'touchmove', moved);
    const svg = app.$('#station-map');
    assert.match(svg.style.transform, /scale\(1\.15\)/);
    const [dx, dy] = panOffset(app);
    assert.ok(Math.abs(x * 1.15 + dx - (x + 10)) < 0.001);
    assert.ok(Math.abs(y * 1.15 + dy - y) < 0.001);

    await touch(app, 'touchend', [], moved);
    assert.equal(svg.style.transform, '');
    const after = dotCenter(app, station);
    assert.ok(Math.abs(after.x - (x + 10)) < 0.001);
    assert.ok(Math.abs(after.y - y) < 0.001);
});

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
        assert.equal(app.$('#station-map').style.transform, '');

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

    test('only nearby fresh reports of rain above freezing confirm each other', async () => {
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
        const heavier = rainAt(app, 'Zagreb A'), lighter = rainAt(app, 'Zagreb B');
        assert.ok(heavier > lighter && lighter > 0, `${heavier} > ${lighter} > 0`);
        for (const name of ['Varaždin A', 'Varaždin B', 'Osijek', 'Split A', 'Split B']) {
            assert.equal(rainAt(app, name), 0, name);
        }
    });

    test('rain connects wet gauges and fades toward a dry one or away from both', async () => {
        const station = (name, lat, lon, rain1h) => ({
            ...PLJUSAK_STATIONS[0], name, lat, lon, temp: 8, rain1h,
        });
        const app = await openPljusakMap([
            station('West', 45, 15.9, 4),
            station('East', 45, 16.1, 4),
            station('Between', 45, 16),  // no reading
            { ...station('Frozen', 45, 16, 0), temp: -2 },
            { ...station('Stale', 45, 16, 0), time: zagrebTime(new Date(T0 - 2 * HOUR)) },
            station('Dry', 44.92, 16, 0),
            station('Near dry', 44.96, 16),
            station('North', 45.04, 16, 0.1),  // a trace is not a dry reading
            station('Beyond', 45.16, 16),
        ]);
        assert.ok(rainAt(app, 'Between') > 0.5);
        assert.ok(rainAt(app, 'Dry') < 0.05);
        assert.ok(rainAt(app, 'Near dry') > rainAt(app, 'Dry'));
        assert.ok(rainAt(app, 'Near dry') < rainAt(app, 'North'));
        assert.equal(rainAt(app, 'Beyond'), 0);

        // Zoom in on the rain. The same image scales with the land.
        const image = app.$('#rain-field image');
        const { x, y } = dotCenter(app, 'Between');
        app.$('#station-map').dispatchEvent(new app.window.WheelEvent('wheel', {
            deltaY: -1200, clientX: x, clientY: y,
        }));
        await app.settle();
        assert.equal(app.$('#rain-field image'), image);
        const transform = app.$('#rain-field').getAttribute('transform');
        assert.equal(transform, app.$('#country-outlines').getAttribute('transform'));
        assert.equal(transform, app.$('#station-dots').getAttribute('transform'));
        assert.ok(parseFloat(transform.slice('scale('.length)) > 10);

        // Pan clear of the rain and back. The mask should cover the wet dot again.
        const layer = app.$('#rain-layer');
        const finger = { id: 1, x, y };
        await touch(app, 'touchstart', [finger]);
        await touch(app, 'touchmove', [{ ...finger, x: x + 2 * SIZE }]);
        assert.equal(layer.style.display, 'none');
        await touch(app, 'touchmove', [finger]);
        await touch(app, 'touchend', [], [finger]);
        assert.notEqual(layer.style.display, 'none');
        const mask = app.$('#rain-mask');
        const left = Number(mask.getAttribute('x'));
        const right = left + Number(mask.getAttribute('width'));
        assert.ok(left <= x / SIZE * VIEW_BOX && x / SIZE * VIEW_BOX <= right);

        // A short drag leaves the SVG translated. Taps still use the fixed viewport.
        const moved = { ...finger, x: x + 60 };
        await touch(app, 'touchstart', [finger]);
        await touch(app, 'touchmove', [moved]);
        await touch(app, 'touchend', [], [moved]);
        await tap(app, moved);
        assertTapped(app, 'Between');
    });

    test('rain streaks follow the map through a pinch and a drag to the edge', async () => {
        const app = await openPljusakMap(['A', 'B'].map((name, i) => ({
            ...PLJUSAK_STATIONS[0], name, lat: 45, lon: 16 + i * 0.1, temp: 8, rain1h: 2,
        })));
        const streaks = app.$('#rain-streaks');
        const offset = () => streaks.getAttribute('patternTransform');
        const a = { id: 1, x: 150, y: 200 };
        const b = { id: 2, x: 250, y: 200 };
        await touch(app, 'touchstart', [a, b]);
        // Double the scale and move the midpoint by (20, -40) pixels.
        await touch(app, 'touchmove', [
            { ...a, x: 120, y: 160 }, { ...b, x: 320, y: 160 },
        ]);
        assert.equal(offset(), 'translate(5 -10)');
        await touch(app, 'touchend', [], [a, b]);

        await touch(app, 'touchstart', [a]);
        await touch(app, 'touchmove', [{ ...a, x: 190, y: 280 }]);
        // A short drag moves the already painted map, including the streaks.
        assert.deepEqual(panOffset(app), [40, 80]);
        assert.equal(offset(), 'translate(5 -10)');
        // At 2x the map can move only 50 units right of center.
        await touch(app, 'touchmove', [{ ...a, x: 390, y: 280 }]);
        assert.deepEqual(panOffset(app), [0, 0]);
        assert.equal(offset(), 'translate(50 10)');
    });

    test('the DHMZ map has no rain field', async () => {
        const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič' });
        await app.click('#map-trigger');
        assert.ok(app.$$('.station-dot').length > 0);
        assert.equal(app.$$('#rain-field image').length, 0);
        assert.equal(app.$('#rain-layer').style.display, 'none');
    });
});

describe('the user position and the closest station', () => {
    test('without a position there is no arrow and no line', async () => {
        const app = await openMap();
        assert.equal(app.$$('.user-arrow').length, 0);
        assert.equal(app.$$('.nearest-link').length, 0);
    });

    test('the line to the closest station is dotted while another station is selected',
        async () => {
            const app = await openMapWithPosition('Split, Žnjan');
            const link = app.$('.nearest-link');
            assert.ok(!link.classList.contains('following'));
            assert.equal(link.getAttribute('display'), null);
            assert.ok(!app.hasClass('.station-dot[data-station="Zagreb, Trešnjevka"]',
                'selected'));
        });

    test('the line is solid and the closest station ringed when following it', async () => {
        const app = await openMapWithPosition('Najbliža');
        const link = app.$('.nearest-link');
        assert.ok(link.classList.contains('following'));
        assert.equal(link.getAttribute('display'), null);
        assert.ok(app.hasClass('.station-dot[data-station="Zagreb, Trešnjevka"]', 'selected'));
    });

    test('no line is drawn where the closest station is next to the position', async () => {
        const app = await startApp({
            source: 'pljusak', location: 'Najbliža', init: layOut,
            geolocation: { lat: 45.79, lon: 15.95 },
        });
        await app.click('#map-trigger');
        assert.equal(app.$('.nearest-link').getAttribute('display'), 'none');
    });

    test('tapping the arrow twice selects "Najbliža", the first tap marks only the arrow',
        async () => {
            const app = await openMapWithPosition('Split, Žnjan');
            await tap(app, arrowCenter(app));
            assert.ok(app.hasClass('.user-arrow', 'tapped'));
            assert.equal(app.text('#station-label'), 'Moja lokacija');
            assert.equal(app.$$('.station-dot.tapped, .station-dot.prehighlight').length, 0);

            await tap(app, arrowCenter(app));
            assert.ok(!app.visible('#map-modal'));
            assert.equal(app.window.localStorage.getItem('selected-location'), 'Najbliža');
        });
});

describe('station labels', () => {
    test('a station shows its name and temperature', async () => {
        const app = await openMap();
        assert.equal(await tapLabel(app, 'Split-Marjan'), 'Split-Marjan  14.1°');
    });

    test('a station with confirmed rain adds the rain in the last hour', async () => {
        const station = (name, lat, lon, temp, rain1h) => ({
            ...PLJUSAK_STATIONS[0], name, lat, lon, temp, rain1h,
        });
        const app = await openPljusakMap([
            station('Zagreb A', 45.80, 15.95, 8, 2),
            station('Zagreb B', 45.85, 16.05, 8, 0.25),
            // Unconfirmed rain at a single station, and rain below freezing
            station('Osijek', 45.55, 18.69, 8, 3),
            station('Varaždin', 46.31, 16.33, -6.04, 24.6),
        ]);
        assert.equal(await tapLabel(app, 'Zagreb A'), 'Zagreb A  8.0° · 2.0 mm');
        assert.equal(await tapLabel(app, 'Zagreb B'), 'Zagreb B  8.0° · 0.3 mm');
        assert.equal(await tapLabel(app, 'Osijek'), 'Osijek  8.0°');
        assert.equal(await tapLabel(app, 'Varaždin'), 'Varaždin  -6.0°');
    });

    test('the station nearest to the user position says so', async () => {
        const app = await openMapWithPosition('Split, Žnjan');
        assert.equal(await tapLabel(app, 'Zagreb, Trešnjevka'),
            'Zagreb, Trešnjevka  5.6° · najbliža');
        assert.equal(await tapLabel(app, 'Split, Žnjan'), 'Split, Žnjan  14.4°');
    });

    test('the desktop tooltip shows the same text, the ghost dot its name alone',
        async () => {
            const app = await startApp({
                source: 'dhmz', location: 'Zagreb, Trešnjevka', init: layOut,
                coords: { lat: 45.801, lon: 15.951 },
            });
            await app.click('#map-trigger');
            const hover = async selector => {
                app.$(selector).dispatchEvent(new app.window.MouseEvent('mouseenter',
                    { clientX: 10, clientY: 10 }));
                await app.settle();
                return app.text('#map-tooltip').replaceAll('\u00a0', ' ');
            };
            assert.equal(await hover('.station-dot[data-station="Split-Marjan"]'),
                'Split-Marjan  14.1°');
            assert.equal(await hover('.station-dot.ghost'), 'Zagreb, Trešnjevka');
        });
});
