/** Rain in the last hour on the station map. */

import { haversineDistance } from './geo.js';
import {
    RAIN_CONFIRM_KM, RAIN_MIN_MM, hasRainReading, isFresh, reportsRain,
} from './nlg.js';

/** Distance beyond which a gauge has no influence (km). */
const RADIUS_KM = 18;

/** Opacity ranges from this much at one tip of the gauge to full at RAIN_FULL_MM. */
const RAIN_FAINTEST = 0.4;
const RAIN_FULL_MM = 4;

/** Sample every half kilometer, coarser over very large areas to bound memory. */
const STEP_KM = 0.5;
const MAX_PIXELS_PER_SIDE = 1536;

/**
 * Build a single mask for the shading and streaks, in the same base coordinates as
 * the map outlines. Only stations with confirmed rain get a reading in their label,
 * even when the mask extends over other dots.
 *
 * @param {Object<string, StationData>} stations
 * @param {number} nowMs
 * @param {(s: StationData) => {x: number, y: number}} project - Base map coordinates
 * @param {number} kmPerUnit - Map scale before zooming
 * @returns {{stations: Set<string>, image: Object|null}|null} Names of stations with
 *     confirmed rain and SVG image attributes if available, or null if no rain
 */
export function rainField(stations, nowMs, project, kmPerUnit) {
    const gauges = Object.values(stations).filter(s =>
        isFinite(s.lat) && isFinite(s.lon) && isFresh(s, nowMs) && hasRainReading(s));
    const wet = gauges.filter(reportsRain);
    // A lone wet gauge might be faulty. Ignore it altogether, including as evidence
    // of dry weather.
    const confirmed = wet.filter(s => wet.some(other => other !== s
        && haversineDistance(s.lat, s.lon, other.lat, other.lon) <= RAIN_CONFIRM_KM));
    if (!confirmed.length) return null;

    // Logarithmic so that light rain remains visible alongside a downpour.
    const range = Math.log(RAIN_FULL_MM / RAIN_MIN_MM);
    const samples = confirmed.map(s => {
        const share = Math.log(s.rain1h / RAIN_MIN_MM) / range;
        const strength = RAIN_FAINTEST + (1 - RAIN_FAINTEST) * Math.min(1, share);
        return { ...project(s), strength };
    });

    // Crop to the reach of the wet gauges. A distant dry station costs no pixels.
    const radius = RADIUS_KM / kmPerUnit;
    const xs = samples.map(s => s.x), ys = samples.map(s => s.y);
    const x = Math.min(...xs) - radius, y = Math.min(...ys) - radius;
    const width = Math.max(...xs) + radius - x;
    const height = Math.max(...ys) + radius - y;
    const step = Math.max(STEP_KM / kmPerUnit, Math.max(width, height) / MAX_PIXELS_PER_SIDE);
    const cols = Math.ceil(width / step), rows = Math.ceil(height / step);

    // Only an explicit zero counts as dry. A trace below one tip is inconclusive.
    for (const s of gauges) {
        if (s.rain1h === 0) samples.push({ ...project(s), strength: 0 });
    }

    // Convert to pixel coordinates with (0, 0) at the first pixel's center.
    for (const sample of samples) {
        sample.x = (sample.x - x) / step - 0.5;
        sample.y = (sample.y - y) / step - 0.5;
    }
    const href = rainMask(samples, radius / step, cols, rows);
    return {
        stations: new Set(confirmed.map(s => s.name)),
        image: href ? { x, y, width: cols * step, height: rows * step, href } : null,
    };
}

/** Interpolate the samples into a white PNG mask with varying opacity. */
function rainMask(samples, r, cols, rows) {
    const total = new Float32Array(cols * rows);
    const rain = new Float32Array(cols * rows);

    // Inverse distance squared, tapered smoothly to zero at the radius. Accumulate
    // only in the neighborhood of each gauge. Distances are in units of the radius,
    // with half a pixel of smoothing to keep the weight finite at a gauge.
    const smoothing = (0.5 / r) ** 2;
    for (const { x: cx, y: cy, strength } of samples) {
        const left = Math.max(0, Math.ceil(cx - r)), right = Math.min(cols - 1, cx + r);
        const top = Math.max(0, Math.ceil(cy - r)), bottom = Math.min(rows - 1, cy + r);
        for (let row = top; row <= bottom; row++) {
            const dy = (row - cy) / r;
            for (let col = left; col <= right; col++) {
                const dx = (col - cx) / r;
                const d2 = dx * dx + dy * dy;
                if (d2 >= 1) continue;
                const weight = (1 - d2) ** 2 / (d2 + smoothing);
                const i = row * cols + col;
                total[i] += weight;
                rain[i] += weight * strength;
            }
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const pixels = ctx.createImageData(cols, rows);
    pixels.data.fill(255);
    // Include a background weight of one for dry weather so even a region with no
    // dry gauges fades out at its edges.
    for (let i = 0; i < rain.length; i++) {
        pixels.data[4 * i + 3] = 255 * rain[i] / (1 + total[i]);
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas.toDataURL();
}
