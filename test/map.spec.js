/**
 * Touch handling on the station map. Touch sequences are dispatched as synthetic
 * TouchEvents on the map's SVG element, which reach the same listeners that real touches
 * do.
 */

import { test, expect } from '@playwright/test';
import { APP_URL, mockNetwork, seedStorage, stubGeolocation } from './helpers.js';

test.use({ hasTouch: true });

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** Opens the map on DHMZ data with a known selection and no user location. */
async function openMap(page) {
    await mockNetwork(page);
    await seedStorage(page, { source: 'dhmz', location: 'Zagreb-Grič' });
    await stubGeolocation(page, 'denied');
    await page.goto(APP_URL);
    await expect(page.locator('#subtitle-value')).toHaveText('Grič');
    await page.locator('#map-trigger').click();
    await expect(page.locator('#map-modal')).toBeVisible();
    await expect(page.locator('.station-dot[data-station="Split-Marjan"]')).toHaveCount(1);
}

/**
 * Dispatches a TouchEvent of `type` on the map SVG.
 * @param {import('@playwright/test').Page} page
 * @param {string} type - touchstart, touchmove, touchend or touchcancel
 * @param {Array<{id: number, x: number, y: number}>} touches - Fingers on the screen
 *        after the event
 * @param {Array<{id: number, x: number, y: number}>} changed - Fingers this event is
 *        about
 */
async function touch(page, type, touches, changed = touches) {
    await page.evaluate(({ type, touches, changed }) => {
        const svg = document.getElementById('station-map');
        const make = t => new Touch({
            identifier: t.id, target: svg, clientX: t.x, clientY: t.y,
        });
        svg.dispatchEvent(new TouchEvent(type, {
            bubbles: true, cancelable: type !== 'touchcancel',
            touches: touches.map(make),
            targetTouches: touches.map(make),
            changedTouches: changed.map(make),
        }));
    }, { type, touches, changed });
}

/** Viewport center of a station dot. */
async function dotCenter(page, station) {
    const box = await page.locator(`.station-dot[data-station="${station}"]`).boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** A single-finger tap at `point`. */
async function tap(page, point) {
    const finger = { id: 9, ...point };
    await touch(page, 'touchstart', [finger]);
    await touch(page, 'touchend', [], [finger]);
}

// =============================================================================
// TESTS
// =============================================================================

test.describe('an interrupted touch gesture does not swallow the next tap', () => {
    test('control: a tap on a station highlights it', async ({ page }) => {
        await openMap(page);
        await tap(page, await dotCenter(page, 'Split-Marjan'));
        await expect(page.locator('.station-dot.tapped')).toHaveAttribute(
            'data-station', 'Split-Marjan');
        await expect(page.locator('#station-label')).toHaveText('Split-Marjan');
    });

    test('a tap after a canceled pinch highlights the station', async ({ page }) => {
        await openMap(page);
        const a = { id: 1, x: 100, y: 200 };
        const b = { id: 2, x: 200, y: 300 };
        await touch(page, 'touchstart', [a]);
        await touch(page, 'touchstart', [a, b], [b]);
        await touch(page, 'touchmove', [{ ...a, x: 90 }, { ...b, x: 210 }]);
        await touch(page, 'touchcancel', [], [a, b]);

        await tap(page, await dotCenter(page, 'Split-Marjan'));
        await expect(page.locator('.station-dot.tapped')).toHaveAttribute(
            'data-station', 'Split-Marjan');
        await expect(page.locator('#station-label')).toHaveText('Split-Marjan');
    });

    test('a tap on the backdrop after a canceled pan closes the map',
        async ({ page }) => {
            await openMap(page);
            // Zoom in so that a single finger pans.
            const svgBox = await page.locator('#station-map').boundingBox();
            await page.mouse.move(svgBox.x + svgBox.width / 2, svgBox.y + svgBox.height / 2);
            await page.mouse.wheel(0, -500);

            const f = { id: 1, x: svgBox.x + 50, y: svgBox.y + 50 };
            await touch(page, 'touchstart', [f]);
            await touch(page, 'touchmove', [{ ...f, x: f.x + 40, y: f.y + 40 }]);
            await touch(page, 'touchcancel', [], [f]);

            // A tap outside the map content lands on the modal backdrop.
            await page.locator('#map-modal').click({ position: { x: 3, y: 3 } });
            await expect(page.locator('#map-modal')).toBeHidden();
        });
});
