/**
 * Weather Widget - Station Map
 *
 * Interactive map for selecting weather stations.
 */

import {
    cachedStations, getSelectedLocation, setSelectedLocation, NEAREST_LOCATION,
    getSelectedLocationCoords
} from './config.js';
import { Geolocation, findNearestStation, haversineDistance } from './geo.js';
import { rainField } from './rain.js';
import { outlinePaths } from './outlines.js';
import { LocationPicker, SourceSwitcher, OverlayHistory, temperatureColor } from './ui.js';

// =============================================================================
// SVG MAP OUTLINE
// =============================================================================

// The country outlines are in a fixed square coordinate system.
const MAP_SIZE = 100;
/** Extra map units painted on each side so gestures can reuse the rendered SVG. */
const PAN_MARGIN = 25;
/** Limit the temporary change in marker size while pinching. */
const PINCH_SCALE_LIMIT = 1.2;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Helper to create SVG elements with attributes */
function createSvgElement(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, value);
    }
    return el;
}

// =============================================================================
// RAIN
// =============================================================================

/**
 * The same rain field masks the blue shading and the streaks, so a cluster of
 * stations doesn't pile up streaks. The pattern follows the pan (movePoint), while
 * the rectangle it fills slides under the mask to make the rain fall.
 */
function addRainLayer(svg) {
    const width = '100%', height = '100%';
    const defs = createSvgElement('defs');
    const mask = createSvgElement('mask', {
        id: 'rain-mask', maskUnits: 'userSpaceOnUse', 'mask-type': 'alpha',
    });
    mask.appendChild(createSvgElement('g', { id: 'rain-field' }));
    defs.appendChild(mask);

    // Two staggered rows of streaks tapering toward the top. They fall along the
    // diagonal of one tile so that the animation loops seamlessly.
    const tileWidth = 3.05, tileHeight = 5.64;
    const angle = Math.atan2(tileWidth, tileHeight) * 180 / Math.PI;
    const pattern = createSvgElement('pattern', {
        id: 'rain-streaks', patternUnits: 'userSpaceOnUse',
        width: tileWidth, height: tileHeight,
    });
    for (const fraction of [0.25, 0.75]) {
        const x = fraction * tileWidth, y = fraction * tileHeight;
        pattern.appendChild(createSvgElement('path', {
            d: 'M-.11,-.94 Q0,-1.16 .11,-.94 L.26,.68 A.26,.26 0 0 1 -.26,.68 Z',
            transform: `translate(${x} ${y}) rotate(${angle})`,
        }));
    }
    defs.appendChild(pattern);
    svg.appendChild(defs);

    const rain = createSvgElement('g', {
        id: 'rain-layer', mask: 'url(#rain-mask)', 'pointer-events': 'none',
    });
    rain.appendChild(createSvgElement('rect', {
        x: -PAN_MARGIN, y: -PAN_MARGIN, width, height, class: 'rain-shading',
    }));
    // Leave room above and to the right for the fall. Each side of the viewBox
    // is at least MAP_SIZE units long.
    const streaks = createSvgElement('rect', {
        class: 'rain-fall', fill: 'url(#rain-streaks)', x: -PAN_MARGIN, y: -PAN_MARGIN - tileHeight,
        width: `${100 + 100 * tileWidth / MAP_SIZE}%`,
        height: `${100 + 100 * tileHeight / MAP_SIZE}%`,
    });
    streaks.style.setProperty('--fall-x', `-${tileWidth}px`);
    streaks.style.setProperty('--fall-y', `${tileHeight}px`);
    rain.appendChild(streaks);
    svg.appendChild(rain);
}

// =============================================================================
// USER POSITION
// =============================================================================
// All sizes are in map units (100 on the shorter side), and like the station
// dots they keep their size on the screen at every zoom.

/** Arrowhead pointing up that marks the user's position, around the position at 0,0. */
const USER_ARROW_PATH = 'M0,-2.21 L1.59,1.76 L0,0.91 L-1.59,1.76 Z';

/** Distance from the position within which the arrow, with its outline, is drawn. */
const USER_ARROW_REACH = 2.65;

/**
 * Distance from the position within which a hover or tap picks the arrow, even where a
 * station is closer: such a station is hidden under the arrow.
 */
const USER_ARROW_HIT = 1.8;

/** Radius of a station dot, and the outer edge of one drawn with a ring (style.css). */
const DOT_RADIUS = 0.5;
const RINGED_DOT_EDGE = 0.9 + 0.35 / 2;

/**
 * Gaps between the line to the closest station and the things it joins: after the
 * arrow's reach, and before the edge of the station dot. Where less than
 * NEAREST_LINK_MIN_LENGTH would be left between them, no line is drawn.
 */
const NEAREST_LINK_GAP_START = 0.44;
const NEAREST_LINK_GAP_END = 0.74;
const NEAREST_LINK_MIN_LENGTH = 0.88;

// =============================================================================
// LABELS
// =============================================================================

/** Least distance (px) between a label or tooltip and the side of the map container. */
const LABEL_MARGIN = 6;

/** Smallest share of its usual font size to which a label is shrunk to fit. */
const LABEL_MIN_FONT_SCALE = 0.75;

/**
 * Shrink the font of a label or tooltip, which stays on one line, as far as needed for
 * its text to fit the width that style.css allows it (that of the map container, less
 * LABEL_MARGIN on both sides), but not below LABEL_MIN_FONT_SCALE. A text still too long
 * then is cut short with an ellipsis.
 * @param {HTMLElement} el - The label, already holding its text and shown
 */
function fitLabel(el) {
    el.style.fontSize = '';
    const full = el.scrollWidth;
    const room = el.clientWidth;
    if (full <= room) return;
    const style = getComputedStyle(el);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const size = parseFloat(style.fontSize);
    const scale = Math.max(LABEL_MIN_FONT_SCALE, (room - padding) / (full - padding));
    el.style.fontSize = `${Math.floor(size * scale * 10) / 10}px`;
}

// =============================================================================
// STATION MAP
// =============================================================================

/**
 * StationMap - Handles all map-related state and interactions.
 *
 * Each station is a dot colored by its temperature (TEMPERATURE_STOPS), and nothing else
 * on the map is a disc. The states of a dot are shown by a larger size and a ring, since
 * the fill is taken: the selected station has a ring in the text color; a station
 * highlighted by hover or a first tap has one in the highlight color. Behind the dots,
 * blue shading and streaks mark areas with rain in the last hour (rainField()).
 *
 * When the user's position is known, it is shown by an arrowhead in the text color,
 * which also stands for "Najbliža": it is hovered, tapped and selected like a station,
 * and takes the highlight color when hovered or tapped. A thin line joins it to the
 * station nearest to it: solid when "Najbliža" is the selection (and that station then
 * has the selection ring), dotted otherwise.
 *
 * Interaction modes:
 * - Desktop: hover highlights nearest station + shows tooltip,
 *            single-click selects and closes map,
 *            scroll wheel to zoom, drag to pan when zoomed in
 * - Mobile:  tap highlights station + shows label, second tap selects,
 *            pinch to zoom, drag to pan when zoomed in; an interrupted touch
 *            sequence (touchcancel) ends any pan or pinch and is never a tap
 */
export const StationMap = {
    // --- Configuration ---
    config: {
        /** Visible map area in SVG units. The path data always occupies 100 x 100. */
        viewBox: { width: MAP_SIZE, height: MAP_SIZE },
        /** Croatia lat/lon bounding box (with padding) */
        bounds: { minLon: 13.2, maxLon: 19.6, minLat: 42.2, maxLat: 46.7 },
        /** Snap distance for station selection (km) at zoom level 1 */
        snapDistance: 20,
        /** Zoom limits (minZoom is recalculated based on station positions) */
        minZoom: 0.5,
        maxZoom: 100
    },

    // --- State ---
    /** Current zoom/pan state: scale and pan offset in base (unzoomed) coordinates */
    zoom: { scale: 1, x: 0, y: 0 },
    /** Zoom and pan rendered in the SVG, before the CSS transform during a gesture */
    paintedZoom: null,
    /** CSS pixels per visible map unit */
    pxPerUnit: 1,
    /** Pan bounds calculated from station positions (in base coordinates) */
    panBounds: null,
    /** Currently prehighlighted station name (desktop hover) */
    highlight: null,
    /** Currently tapped station name (mobile two-tap selection) */
    tapped: null,
    /** The user's position as of the last renderStations(), null if unknown */
    userCoords: null,
    /** Name of the station nearest to userCoords, null if either is unknown */
    nearestStation: null,
    /** Names of stations with confirmed rain in the last hour */
    rainStations: new Set(),
    /** Bounds of the rain image in base coordinates, or null when dry */
    rainBounds: null,
    /** Translation of the fixed-size rain pattern in SVG units */
    rainOffset: { x: 0, y: 0 },
    /** Active pan/drag state (shared by mouse and touch) */
    drag: null,
    /** Active pinch-to-zoom state (touch only) */
    pinch: null,
    /** Tracks if a gesture (pinch/pan) occurred during current touch sequence */
    gestureOccurred: false,
    /** Last station selection the map has "acknowledged" (to detect
     * dropdown changes since last open) */
    acknowledgedSelection: null,

    // --- State Queries ---
    isZoomed() { return this.zoom.scale > 1; },
    isDragging() { return this.drag?.moved === true; },
    isPinching() { return this.pinch !== null; },
    /** Check if panning is possible (content extends beyond viewport) */
    canPan() {
        if (this.zoom.scale > 1) return true;
        if (!this.panBounds) return false;
        const { viewBox } = this.config;
        const visibleWidth = viewBox.width / this.zoom.scale;
        const visibleHeight = viewBox.height / this.zoom.scale;
        const contentWidth = this.panBounds.maxX - this.panBounds.minX;
        const contentHeight = this.panBounds.maxY - this.panBounds.minY;
        return contentWidth > visibleWidth || contentHeight > visibleHeight;
    },

    // --- Coordinate Conversion ---
    /**
     * Converts lat/lon to base SVG coordinates (without zoom).
     * Uses equirectangular projection matching the path data.
     * @param {number} lat
     * @param {number} lon
     * @returns {{x: number, y: number}}
     */
    latLonToBase(lat, lon) {
        const { bounds } = this.config;
        return {
            x: (lon - bounds.minLon) / (bounds.maxLon - bounds.minLon) * MAP_SIZE,
            y: (bounds.maxLat - lat) / (bounds.maxLat - bounds.minLat) * MAP_SIZE
        };
    },

    /**
     * Converts lat/lon to SVG coordinates (with zoom applied).
     * @param {number} lat
     * @param {number} lon
     * @returns {{x: number, y: number}}
     */
    latLonToSvg(lat, lon) {
        return this.baseToSvg(this.latLonToBase(lat, lon));
    },

    /** Apply the same transform as the map layers to a point in base coordinates. */
    baseToSvg({ x, y }) {
        return {
            x: (x - this.zoom.x) * this.zoom.scale,
            y: (y - this.zoom.y) * this.zoom.scale
        };
    },

    /**
     * Converts SVG coordinates back to lat/lon (accounting for zoom).
     * @param {number} x - SVG x coordinate (in zoomed space)
     * @param {number} y - SVG y coordinate (in zoomed space)
     * @returns {{lat: number, lon: number}}
     */
    svgToLatLon(x, y) {
        const { bounds } = this.config;
        const baseX = x / this.zoom.scale + this.zoom.x;
        const baseY = y / this.zoom.scale + this.zoom.y;
        return {
            lon: (baseX / MAP_SIZE) * (bounds.maxLon - bounds.minLon) + bounds.minLon,
            lat: bounds.maxLat - (baseY / MAP_SIZE) * (bounds.maxLat - bounds.minLat)
        };
    },

    /** Measure input from the fixed viewport, even while the SVG moves inside it. */
    clientToSvg({ clientX, clientY }) {
        const rect = document.getElementById('map-content').getBoundingClientRect();
        return {
            x: (clientX - rect.left) / this.pxPerUnit,
            y: (clientY - rect.top) / this.pxPerUnit,
        };
    },

    // --- Core Operations ---
    /**
     * Match the viewBox to the screen without stretching the geography. The shorter
     * side fits the outline square at scale 1. Keep the center fixed on rotation.
     */
    sizeViewport() {
        const viewport = document.getElementById('map-content');
        const rect = viewport.getBoundingClientRect();
        const side = Math.min(rect.width, rect.height);
        if (!side) return;

        const width = MAP_SIZE * rect.width / side;
        const height = MAP_SIZE * rect.height / side;
        const { viewBox } = this.config;
        this.zoom.x += (viewBox.width - width) / (2 * this.zoom.scale);
        this.zoom.y += (viewBox.height - height) / (2 * this.zoom.scale);
        this.config.viewBox = { width, height };
        this.pxPerUnit = side / MAP_SIZE;

        // Keep the map scale unchanged when extending the SVG past the viewport.
        const svg = document.getElementById('station-map');
        const margin = PAN_MARGIN * this.pxPerUnit;
        svg.style.inset = `-${margin}px`;
        // Scale around the visible top left, just inside the extra margin.
        svg.style.transformOrigin = `${margin}px ${margin}px`;
        svg.style.width = `${rect.width + 2 * margin}px`;
        svg.style.height = `${rect.height + 2 * margin}px`;
        svg.setAttribute('viewBox', [
            -PAN_MARGIN, -PAN_MARGIN, width + 2 * PAN_MARGIN, height + 2 * PAN_MARGIN,
        ].join(' '));
    },

    /** Clamp pan to keep stations reachable (center when zoomed out beyond content) */
    clampPan() {
        const { viewBox } = this.config;
        const bounds = this.panBounds || { minX: 0, minY: 0, maxX: MAP_SIZE, maxY: MAP_SIZE };

        const visibleWidth = viewBox.width / this.zoom.scale;
        const visibleHeight = viewBox.height / this.zoom.scale;
        const contentWidth = bounds.maxX - bounds.minX;
        const contentHeight = bounds.maxY - bounds.minY;

        if (visibleWidth >= contentWidth) {
            // Zoomed out - center horizontally on content
            this.zoom.x = bounds.minX + (contentWidth - visibleWidth) / 2;
        } else {
            this.zoom.x = Math.max(bounds.minX, Math.min(this.zoom.x, bounds.maxX - visibleWidth));
        }

        if (visibleHeight >= contentHeight) {
            // Zoomed out - center vertically on content
            this.zoom.y = bounds.minY + (contentHeight - visibleHeight) / 2;
        } else {
            this.zoom.y = Math.max(bounds.minY, Math.min(this.zoom.y, bounds.maxY - visibleHeight));
        }
    },

    /** Reset zoom to default (scale 1, no pan) */
    resetZoom() {
        this.zoom = { scale: 1, x: 0, y: 0 };
    },

    /**
     * Center and zoom the map on the currently selected station.
     * Used when the selection changed via dropdown since the map was
     * last open.
     */
    centerOnSelected() {
        const sel = getSelectedLocation();
        let coords;
        if (sel === NEAREST_LOCATION) {
            coords = Geolocation.coords;
        } else if (cachedStations?.[sel]) {
            coords = cachedStations[sel];
        } else {
            coords = getSelectedLocationCoords();
        }
        if (!coords || !isFinite(coords.lat) || !isFinite(coords.lon)) return;

        const { viewBox } = this.config;
        this.zoom.scale = 3;
        const base = this.latLonToBase(coords.lat, coords.lon);
        // Pan so the station is at the center of the viewport
        this.zoom.x = base.x - viewBox.width / this.zoom.scale / 2;
        this.zoom.y = base.y - viewBox.height / this.zoom.scale / 2;
        this.clampPan();
    },

    /**
     * Calculate zoom and pan limits based on station positions.
     * Updates config.minZoom and stores station bounds for pan clamping.
     */
    calculateBoundsFromStations() {
        if (!cachedStations) return;

        const { viewBox } = this.config;
        let minLat = Infinity, maxLat = -Infinity;
        let minLon = Infinity, maxLon = -Infinity;

        // Find bounding box of all stations
        for (const station of Object.values(cachedStations)) {
            if (!isFinite(station.lat) || !isFinite(station.lon)) continue;
            minLat = Math.min(minLat, station.lat);
            maxLat = Math.max(maxLat, station.lat);
            minLon = Math.min(minLon, station.lon);
            maxLon = Math.max(maxLon, station.lon);
        }

        if (!isFinite(minLat)) return;

        // Add some padding (5%)
        const latPadding = (maxLat - minLat) * 0.05;
        const lonPadding = (maxLon - minLon) * 0.05;
        minLat -= latPadding;
        maxLat += latPadding;
        minLon -= lonPadding;
        maxLon += lonPadding;

        // Convert station bounds to base SVG coordinates
        const topLeft = this.latLonToBase(maxLat, minLon);
        const bottomRight = this.latLonToBase(minLat, maxLon);

        // Store pan bounds (in base coordinates)
        this.panBounds = {
            minX: Math.min(0, topLeft.x),
            minY: Math.min(0, topLeft.y),
            maxX: Math.max(MAP_SIZE, bottomRight.x),
            maxY: Math.max(MAP_SIZE, bottomRight.y)
        };

        // Calculate required zoom to fit all stations
        const stationWidth = bottomRight.x - topLeft.x;
        const stationHeight = bottomRight.y - topLeft.y;
        const zoomX = viewBox.width / stationWidth;
        const zoomY = viewBox.height / stationHeight;

        // Use the smaller zoom to ensure everything fits
        this.config.minZoom = Math.min(zoomX, zoomY, 1);
    },

    /**
     * Move a point on the map (base coordinates) to a spot on screen (SVG units).
     * The streaks keep their size, so follow the displacement of the point held
     * under the finger, pinch midpoint or mouse, after clamping at the map edges.
     * Following the map origin instead would send them racing across the screen
     * when zooming in far from it.
     */
    movePoint(baseX, baseY, screenX, screenY, scale) {
        const old = this.zoom;
        this.zoom = { x: baseX - screenX / scale, y: baseY - screenY / scale, scale };
        this.clampPan();

        const offset = this.rainOffset;
        offset.x += (baseX - this.zoom.x) * scale - (baseX - old.x) * old.scale;
        offset.y += (baseY - this.zoom.y) * scale - (baseY - old.y) * old.scale;

        if (this.transformPaintedMap()) {
            if (this.tapped) this.showLabel(this.tapped);
        } else {
            this.updatePositions();
        }
    },

    /**
     * Move the already painted map as one layer. During a pinch this also scales
     * the dots and rain temporarily, avoiding a style update on every station for
     * each touchmove. Redraw if the scale drifts too far or an edge would show.
     */
    transformPaintedMap() {
        const painted = this.paintedZoom;
        if (!painted) return false;
        const { x, y, scale } = this.zoom;
        const ratio = scale / painted.scale;
        if (ratio !== 1 && !this.pinch) return false;
        if (ratio > PINCH_SCALE_LIMIT || ratio < 1 / PINCH_SCALE_LIMIT) return false;

        const dx = (painted.x - x) * scale;
        const dy = (painted.y - y) * scale;
        const { width, height } = this.config.viewBox;
        const margin = PAN_MARGIN * ratio;
        if (dx > margin || dy > margin ||
            dx + width * ratio + margin < width || dy + height * ratio + margin < height) {
            return false;
        }

        document.getElementById('station-map').style.transform =
            `translate3d(${dx * this.pxPerUnit}px, ${dy * this.pxPerUnit}px, 0) scale(${ratio})`;
        return true;
    },

    /** Restore sharp outlines and exact marker sizes as soon as the pinch ends. */
    finishPinch() {
        if (!this.pinch) return;
        this.pinch = null;
        if (this.paintedZoom.scale !== this.zoom.scale) this.updatePositions();
    },

    /** Pan from the start of a mouse or single-finger drag. */
    pan(pointer, threshold) {
        const { drag, pxPerUnit } = this;
        const dx = pointer.clientX - drag.startX;
        const dy = pointer.clientY - drag.startY;
        if (Math.abs(dx) > threshold || Math.abs(dy) > threshold) drag.moved = true;

        this.movePoint(drag.initialX, drag.initialY,
            dx / pxPerUnit, dy / pxPerUnit, this.zoom.scale);
    },

    /**
     * Apply zoom centered on a point, keeping that point fixed on screen.
     * @param {number} newScale - Target zoom scale
     * @param {number} centerX - SVG x coordinate to keep fixed
     * @param {number} centerY - SVG y coordinate to keep fixed
     */
    zoomTo(newScale, centerX, centerY) {
        const oldScale = this.zoom.scale;
        newScale = Math.max(this.config.minZoom, Math.min(this.config.maxZoom, newScale));
        if (newScale === oldScale) return;

        // Convert center to base coordinates
        const baseX = centerX / oldScale + this.zoom.x;
        const baseY = centerY / oldScale + this.zoom.y;

        this.movePoint(baseX, baseY, centerX, centerY, newScale);
    },

    // --- Rendering ---
    /**
     * Limit the mask to the visible part of the rain image. Even an empty SVG mask
     * can cost a full screen of painting on every drag, so hide the layer altogether
     * when the map is dry or the rain is offscreen.
     */
    updateRainBounds() {
        const layer = document.getElementById('rain-layer');
        const bounds = this.rainBounds;
        if (!bounds) {
            layer.style.display = 'none';
            return;
        }
        const { x, y } = this.baseToSvg(bounds);
        const { width, height } = this.config.viewBox;
        const left = Math.max(-PAN_MARGIN, x), top = Math.max(-PAN_MARGIN, y);
        const right = Math.min(width + PAN_MARGIN, x + bounds.width * this.zoom.scale);
        const bottom = Math.min(height + PAN_MARGIN, y + bounds.height * this.zoom.scale);
        if (right <= left || bottom <= top) {
            layer.style.display = 'none';
            return;
        }
        layer.style.display = '';
        const mask = document.getElementById('rain-mask');
        mask.setAttribute('x', left);
        mask.setAttribute('y', top);
        mask.setAttribute('width', right - left);
        mask.setAttribute('height', bottom - top);
    },

    /** Pan the dots as a group. Only zooming changes their radii in map units. */
    updateMapTransform() {
        this.paintedZoom = { ...this.zoom };
        document.getElementById('station-map').style.transform = '';
        const offset = this.rainOffset;
        document.getElementById('rain-streaks').setAttribute('patternTransform',
            `translate(${offset.x} ${offset.y})`);
        const { x, y, scale } = this.zoom;
        const transform = `scale(${scale}) translate(${-x}, ${-y})`;
        for (const id of ['country-outlines', 'rain-field', 'station-dots']) {
            document.getElementById(id).setAttribute('transform', transform);
        }
        document.getElementById('station-dots').style.setProperty('--map-scale', scale);
        this.updateRainBounds();
    },

    /** Keep the map, user marker and label aligned during pan and zoom. */
    updatePositions() {
        // Update the user position marker and its line to the closest station
        const coords = this.userCoords;
        if (coords) {
            const { x, y } = this.latLonToSvg(coords.lat, coords.lon);
            document.querySelectorAll('.user-pulse').forEach(pulse => {
                pulse.setAttribute('cx', x);
                pulse.setAttribute('cy', y);
            });
            document.querySelectorAll('.user-arrow').forEach(arrow => {
                arrow.setAttribute('transform', `translate(${x} ${y})`);
            });
        }
        this.updateNearestLink();

        this.updateMapTransform();

        // Update station label position if one is shown
        if (this.tapped) {
            this.showLabel(this.tapped);
        }
    },

    /** Render all station dots and user location on the map */
    renderStations() {
        const dotsGroup = document.getElementById('station-dots');
        const userGroup = document.getElementById('user-location');
        const rainGroup = document.getElementById('rain-field');
        if (!dotsGroup || !cachedStations) return;

        // Calculate zoom/pan bounds based on station positions
        this.calculateBoundsFromStations();

        dotsGroup.innerHTML = '';
        userGroup.innerHTML = '';

        const { bounds } = this.config;
        const kmPerUnit = (bounds.maxLat - bounds.minLat) * 111.2 / MAP_SIZE;
        const field = rainField(cachedStations, Date.now(),
            s => this.latLonToBase(s.lat, s.lon), kmPerUnit);
        this.rainStations = field?.stations ?? new Set();
        this.rainBounds = field?.image ?? null;
        rainGroup.replaceChildren();
        if (field?.image) rainGroup.appendChild(createSvgElement('image', field.image));

        const selectedLocation = getSelectedLocation();
        const coords = this.userCoords = Geolocation.coords;
        this.nearestStation = coords
            ? findNearestStation(cachedStations, coords.lat, coords.lon)?.name ?? null
            : null;
        const selectedStation = selectedLocation === NEAREST_LOCATION
            ? this.nearestStation
            : selectedLocation;

        const self = this;

        // Add station dots
        for (const [name, station] of Object.entries(cachedStations)) {
            if (!isFinite(station.lat) || !isFinite(station.lon)) continue;

            const { x, y } = this.latLonToBase(station.lat, station.lon);
            const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            circle.setAttribute('cx', x);
            circle.setAttribute('cy', y);
            circle.setAttribute('class', 'station-dot' + (name === selectedStation ? ' selected' : ''));
            circle.setAttribute('data-station', name);
            circle.style.setProperty('--dot-fill', temperatureColor(station.temperature));
            circle.addEventListener('click', () => self.selectStation(name));
            circle.addEventListener('mouseenter', (e) => self.showTooltip(e, name));
            circle.addEventListener('mouseleave', () => self.hideTooltip());
            dotsGroup.appendChild(circle);
        }
        // The selected dot is drawn last, so that its neighbors do not cover its ring
        const selectedDot = selectedStation && dotsGroup.querySelector(
            `.station-dot[data-station="${CSS.escape(selectedStation)}"]`);
        if (selectedDot) dotsGroup.appendChild(selectedDot);

        // Add ghost dot for selected station not in current source
        if (selectedLocation !== NEAREST_LOCATION && !cachedStations[selectedLocation]) {
            const ghostCoords = getSelectedLocationCoords();
            if (ghostCoords) {
                const { x, y } = this.latLonToBase(ghostCoords.lat, ghostCoords.lon);
                const ghost = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                ghost.setAttribute('cx', x);
                ghost.setAttribute('cy', y);
                ghost.setAttribute('class', 'station-dot ghost selected');
                ghost.setAttribute('data-station', selectedLocation);
                ghost.addEventListener('mouseenter', (e) => self.showTooltip(e, selectedLocation));
                ghost.addEventListener('mouseleave', () => self.hideTooltip());
                dotsGroup.appendChild(ghost);
            }
        }

        // Add the user position marker if available (also acts as "Najbliža" selector),
        // with the line to the closest station beneath it
        if (coords) {
            const { x, y } = this.latLonToSvg(coords.lat, coords.lon);

            if (this.nearestStation) {
                const following = selectedLocation === NEAREST_LOCATION;
                userGroup.appendChild(createSvgElement('line', {
                    class: 'nearest-link' + (following ? ' following' : ''),
                }));
            }

            userGroup.appendChild(createSvgElement('circle', {
                class: 'user-pulse', cx: x, cy: y, r: DOT_RADIUS,
            }));

            const arrow = createSvgElement('g', {
                class: 'user-arrow', transform: `translate(${x} ${y})`,
                'data-station': NEAREST_LOCATION,
            });
            arrow.appendChild(createSvgElement('path', { d: USER_ARROW_PATH }));
            arrow.addEventListener('click', () => self.selectStation(NEAREST_LOCATION));
            arrow.addEventListener('mouseenter',
                (e) => self.showTooltip(e, NEAREST_LOCATION));
            arrow.addEventListener('mouseleave', () => self.hideTooltip());
            userGroup.appendChild(arrow);
        }
        this.updateNearestLink();

        this.updateMapTransform();
    },

    /**
     * Place the line from the user position arrow to the closest station: from just
     * outside the arrow to just short of the edge of the station's dot, which is larger
     * when it has a ring. Hidden when the two are too close for a line between them.
     */
    updateNearestLink() {
        const link = document.querySelector('.nearest-link');
        const coords = this.userCoords;
        const station = this.nearestStation && cachedStations?.[this.nearestStation];
        if (!link || !coords || !station) return;

        const from = this.latLonToSvg(coords.lat, coords.lon);
        const to = this.latLonToSvg(station.lat, station.lon);
        const length = Math.hypot(to.x - from.x, to.y - from.y);
        const dot = this.markerOf(this.nearestStation);
        const ringed = ['selected', 'prehighlight', 'tapped']
            .some(state => dot?.classList.contains(state));
        const start = USER_ARROW_REACH + NEAREST_LINK_GAP_START;
        const end = length - (ringed ? RINGED_DOT_EDGE : DOT_RADIUS) - NEAREST_LINK_GAP_END;
        if (end - start < NEAREST_LINK_MIN_LENGTH) {
            link.setAttribute('display', 'none');
            return;
        }
        const ux = (to.x - from.x) / length;
        const uy = (to.y - from.y) / length;
        link.removeAttribute('display');
        link.setAttribute('x1', from.x + ux * start);
        link.setAttribute('y1', from.y + uy * start);
        link.setAttribute('x2', from.x + ux * end);
        link.setAttribute('y2', from.y + uy * end);
    },

    /**
     * The element that stands for a station on the map: its dot, or the user position
     * arrow for "Najbliža".
     * @param {string} stationName
     * @returns {Element|null}
     */
    markerOf(stationName) {
        if (stationName === NEAREST_LOCATION) return document.querySelector('.user-arrow');
        return document.querySelector(
            `.station-dot[data-station="${CSS.escape(stationName)}"]`);
    },

    // --- Selection and Highlighting ---
    /**
     * Find the nearest station to given lat/lon within snap distance.
     * @param {number} lat
     * @param {number} lon
     * @returns {string|null} Station name or null if none within range
     */
    findNearestWithinSnap(lat, lon) {
        if (!cachedStations) return null;
        let nearest = null;
        // Divide by zoom scale so snap distance stays constant in screen space
        let minDist = this.config.snapDistance / this.zoom.scale;

        for (const [name, station] of Object.entries(cachedStations)) {
            if (!isFinite(station.lat) || !isFinite(station.lon)) continue;
            const dist = haversineDistance(lat, lon, station.lat, station.lon);
            if (dist < minDist) {
                minDist = dist;
                nearest = name;
            }
        }

        // Also consider the user's GPS location as the "Najbliža" candidate. Anywhere on
        // its arrow it wins over the stations, since those are hidden beneath it.
        const coords = this.userCoords;
        if (coords) {
            const dist = haversineDistance(lat, lon, coords.lat, coords.lon);
            const point = this.latLonToSvg(lat, lon);
            const user = this.latLonToSvg(coords.lat, coords.lon);
            if (dist < minDist
                || Math.hypot(point.x - user.x, point.y - user.y) < USER_ARROW_HIT) {
                nearest = NEAREST_LOCATION;
            }
        }

        return nearest;
    },

    /**
     * Update prehighlight based on SVG coordinates.
     * @param {number} svgX
     * @param {number} svgY
     * @returns {string|null} Nearest station name
     */
    updateHighlight(svgX, svgY) {
        const { lat, lon } = this.svgToLatLon(svgX, svgY);
        const nearest = this.findNearestWithinSnap(lat, lon);

        if (nearest !== this.highlight) {
            this.clearHighlight();
            if (nearest) this.markerOf(nearest)?.classList.add('prehighlight');
            this.highlight = nearest;
            this.updateNearestLink();
        }
        return nearest;
    },

    /** Clear prehighlight state */
    clearHighlight() {
        document.querySelectorAll('.prehighlight').forEach(el => {
            el.classList.remove('prehighlight');
        });
        this.highlight = null;
        this.updateNearestLink();
    },

    /** Clear tapped station state */
    clearTapped() {
        document.querySelectorAll('.tapped').forEach(el => {
            el.classList.remove('tapped');
        });
        this.tapped = null;
        this.hideLabel();
        this.updateNearestLink();
    },

    /**
     * Text of the tooltip and of the tap label for a station dot or the user position
     * arrow. A station shows its name and temperature, then the rain in the last hour if
     * confirmed, and "najbliža" if it is the station nearest to the user's position.
     * A station missing from the current source (the ghost dot) shows its name alone.
     * @param {string} stationName - Station name, or NEAREST_LOCATION for the arrow
     * @returns {string} e.g. "Rijeka, Kozala  9.1° · 1.4 mm · najbliža"
     */
    labelText(stationName) {
        if (stationName === NEAREST_LOCATION) return 'Moja lokacija';
        const station = cachedStations?.[stationName];
        if (!station) return stationName;
        // A gap of two no-break spaces sets the temperature apart from the name
        const parts = [isFinite(station.temperature)
            ? `${stationName}\u00a0\u00a0${station.temperature.toFixed(1)}°`
            : stationName];
        if (this.rainStations.has(stationName)) {
            parts.push(`${station.rain1h.toFixed(1)} mm`);
        }
        if (stationName === this.nearestStation) parts.push('najbliža');
        return parts.join(' · ');
    },

    /**
     * Handle tap on a station (mobile two-tap selection).
     * First tap highlights, second tap on same station selects.
     * @param {string} stationName
     */
    handleTap(stationName) {
        this.hideTooltip();
        if (this.tapped === stationName) {
            this.selectStation(stationName);
        } else {
            this.clearTapped();
            this.tapped = stationName;
            this.markerOf(stationName)?.classList.add('tapped');
            this.updateNearestLink();
            this.showLabel(stationName);
        }
    },

    /** Select a station and close the map */
    selectStation(stationName) {
        if (this.isDragging()) return;
        this.acknowledgedSelection = stationName;
        LocationPicker.select(stationName);
        this.closeModal();
    },

    // --- UI Helpers ---
    /**
     * Show tooltip near the cursor/touch position.
     * @param {MouseEvent|TouchEvent} event
     * @param {string} stationName - Station name, or NEAREST_LOCATION for the arrow
     */
    showTooltip(event, stationName) {
        const tooltip = document.getElementById('map-tooltip');
        const container = document.querySelector('.map-container');
        const rect = container.getBoundingClientRect();
        const clientX = event.touches ? event.touches[0].clientX : event.clientX;
        const clientY = event.touches ? event.touches[0].clientY : event.clientY;

        tooltip.textContent = this.labelText(stationName);
        tooltip.hidden = false;
        fitLabel(tooltip);
        // Right of the cursor, but never past the right edge of the map container
        const maxLeft = container.clientWidth - tooltip.offsetWidth - LABEL_MARGIN;
        const left = Math.max(LABEL_MARGIN, Math.min(clientX - rect.left + 10, maxLeft));
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${clientY - rect.top - 30}px`;
    },

    /** Hide tooltip */
    hideTooltip() {
        document.getElementById('map-tooltip').hidden = true;
    },

    /**
     * Show the station label for a tapped station dot or the user position arrow: above
     * it, or below it where it would cover the other end of the line between the arrow
     * and the closest station. It is moved sideways as needed to stay inside the map
     * container.
     * @param {string} stationName - Station name, or NEAREST_LOCATION for the arrow
     */
    showLabel(stationName) {
        const label = document.getElementById('station-label');
        const marker = this.markerOf(stationName);
        if (!label || !marker) return;

        const rect = document.getElementById('map-content').getBoundingClientRect();
        const container = document.querySelector('.map-container');
        const containerRect = container.getBoundingClientRect();
        const { pxPerUnit } = this;
        /** Position of a point on the map, in px within the container */
        const place = ({ x, y }) => ({
            x: x * pxPerUnit + (rect.left - containerRect.left),
            y: y * pxPerUnit + (rect.top - containerRect.top),
        });

        const coords = this.userCoords;
        const user = coords && this.latLonToSvg(coords.lat, coords.lon);
        const nearest = this.nearestStation && cachedStations?.[this.nearestStation];
        const closest = nearest && this.latLonToSvg(nearest.lat, nearest.lon);
        const isArrow = stationName === NEAREST_LOCATION;
        const at = place(isArrow ? user : this.baseToSvg({
            x: Number(marker.getAttribute('cx')),
            y: Number(marker.getAttribute('cy')),
        }));
        // How far the marker reaches beyond a ringed station dot, which the label clears
        const extra = isArrow ? (USER_ARROW_REACH - RINGED_DOT_EDGE) * pxPerUnit : 0;

        label.textContent = this.labelText(stationName);
        label.hidden = false;
        fitLabel(label);

        const height = label.offsetHeight;
        const link = document.querySelector('.nearest-link');
        const linkShown = link && link.getAttribute('display') !== 'none';
        const other = !linkShown ? null
            : isArrow ? closest
            : stationName === this.nearestStation ? user : null;
        let top = at.y - 35 - extra;
        const below = at.y + 6 + RINGED_DOT_EDGE * pxPerUnit + extra;
        if ((top < 0 || (other && place(other).y < at.y)) && below + height <= container.clientHeight) {
            top = below;
        }

        // Centered on the marker (the label is moved left by half its width in CSS)
        const half = label.offsetWidth / 2;
        const x = Math.max(LABEL_MARGIN + half,
            Math.min(at.x, container.clientWidth - LABEL_MARGIN - half));
        label.style.left = `${x}px`;
        label.style.top = `${top}px`;
    },

    /** Hide station label */
    hideLabel() {
        const label = document.getElementById('station-label');
        if (label) label.hidden = true;
    },

    /** Check if map modal is open */
    isOpen() {
        return !document.getElementById('map-modal').hidden;
    },

    /**
     * Open the map modal.
     * @param {boolean} [replaceState=false] - If true, replace current history state
     *        instead of pushing. Used when transitioning from dropdown to map.
     */
    openModal(replaceState = false) {
        document.getElementById('map-modal').hidden = false;
        this.sizeViewport();
        this.renderStations();
        const currentSelection = getSelectedLocation();
        if (this.acknowledgedSelection !== null &&
            currentSelection !== this.acknowledgedSelection) {
            // Station changed via dropdown since last open — center on it
            this.centerOnSelected();
        } else {
            // Preserve existing zoom/pan, just clamp to current bounds
            this.zoom.scale = Math.max(this.config.minZoom,
                Math.min(this.config.maxZoom, this.zoom.scale));
            this.clampPan();
        }
        this.acknowledgedSelection = currentSelection;
        this.updatePositions();
        // Push/replace state so Android back button closes modal instead of exiting app
        OverlayHistory.push({ mapModal: true }, replaceState);
    },

    /**
     * Close the map modal.
     * @param {boolean} [popHistory=true] - Whether to pop the history state.
     *        Set to false when closing in response to popstate (back button).
     */
    closeModal(popHistory = true) {
        if (!this.isOpen()) return;
        document.getElementById('map-modal').hidden = true;
        this.hideTooltip();
        this.clearHighlight();
        this.clearTapped();
        if (popHistory) OverlayHistory.pop();
    },

    // --- Mouse Input Handlers ---
    mouse: {
        onDown(event) {
            const map = StationMap;
            if (map.canPan()) {
                event.preventDefault();
                map.drag = {
                    startX: event.clientX,
                    startY: event.clientY,
                    initialX: map.zoom.x,
                    initialY: map.zoom.y,
                    moved: false
                };
                document.addEventListener('mouseup', map.mouse.onDocumentUp);
            }
        },

        onDocumentUp(event) {
            const map = StationMap;
            document.removeEventListener('mouseup', map.mouse.onDocumentUp);
            // IMPORTANT: Delay clearing drag state so click handlers can check isDragging().
            // The click event fires synchronously after mouseup, before this callback runs.
            // Without this delay, isDragging() would return false and clicks after drag
            // would incorrectly select stations or close the modal.
            setTimeout(() => { map.drag = null; }, 0);
        },

        onMove(event) {
            const map = StationMap;

            if (map.drag) {
                map.pan(event, 5);
                map.hideTooltip();
                return;
            }

            const { x, y } = map.clientToSvg(event);
            const nearest = map.updateHighlight(x, y);

            if (nearest) {
                map.showTooltip(event, nearest);
            } else {
                map.hideTooltip();
            }
        },

        onClick(event) {
            const map = StationMap;
            if (map.isDragging()) return;
            if (map.highlight) {
                map.selectStation(map.highlight);
            }
        },

        onLeave() {
            const map = StationMap;
            map.clearHighlight();
            map.hideTooltip();
        },

        onWheel(event) {
            event.preventDefault();
            const map = StationMap;

            // Use actual deltaY - mouse wheels have large values (~100), touchpads have small ones
            const zoomFactor = Math.pow(1.002, -event.deltaY);
            const newScale = map.zoom.scale * zoomFactor;

            const { x, y } = map.clientToSvg(event);
            map.zoomTo(newScale, x, y);
        }
    },

    // --- Touch Input Handlers ---
    touch: {
        /** Get distance between two touch points */
        getDistance(touches) {
            const dx = touches[0].clientX - touches[1].clientX;
            const dy = touches[0].clientY - touches[1].clientY;
            return Math.sqrt(dx * dx + dy * dy);
        },

        /** Get center point between two touches */
        getCenter(touches) {
            return {
                clientX: (touches[0].clientX + touches[1].clientX) / 2,
                clientY: (touches[0].clientY + touches[1].clientY) / 2
            };
        },

        onStart(event) {
            const map = StationMap;

            if (event.touches.length === 2) {
                event.preventDefault();
                map.drag = null; // Cancel any pan in progress
                const center = map.clientToSvg(this.getCenter(event.touches));
                map.pinch = {
                    initialDistance: this.getDistance(event.touches),
                    initialScale: map.zoom.scale,
                    baseX: center.x / map.zoom.scale + map.zoom.x,
                    baseY: center.y / map.zoom.scale + map.zoom.y,
                };
            } else if (event.touches.length === 1 && map.canPan()) {
                event.preventDefault();
                const touch = event.touches[0];
                map.drag = {
                    startX: touch.clientX,
                    startY: touch.clientY,
                    initialX: map.zoom.x,
                    initialY: map.zoom.y,
                    moved: false
                };
            }
        },

        onMove(event) {
            const map = StationMap;

            if (event.touches.length === 2 && map.pinch) {
                const currentDistance = this.getDistance(event.touches);
                const scaleChange = currentDistance / map.pinch.initialDistance;
                const newScale = Math.max(map.config.minZoom,
                    Math.min(map.config.maxZoom, map.pinch.initialScale * scaleChange));

                const { x, y } = map.clientToSvg(this.getCenter(event.touches));
                map.movePoint(map.pinch.baseX, map.pinch.baseY, x, y, newScale);
            } else if (event.touches.length === 1 && map.drag) {
                map.pan(event.touches[0], 10);
            }
        },

        onEnd(event) {
            const map = StationMap;

            // Track if a gesture occurred
            if (map.isPinching() || map.isDragging()) {
                map.gestureOccurred = true;
            }

            if (event.touches.length < 2) map.finishPinch();
            if (event.touches.length === 0) {
                map.drag = null;
                const wasGesture = map.gestureOccurred;
                map.gestureOccurred = false;

                // Handle tap if not a gesture
                if (!wasGesture) {
                    event.preventDefault();
                    const touch = event.changedTouches[0];
                    if (touch) {
                        const { x, y } = map.clientToSvg(touch);
                        const { lat, lon } = map.svgToLatLon(x, y);
                        const tappedNear = map.findNearestWithinSnap(lat, lon);

                        if (tappedNear) {
                            map.handleTap(tappedNear);
                        } else {
                            map.clearTapped();
                        }
                    }
                }
            }
        },

        /**
         * Handle an interrupted touch sequence (e.g. the browser or system took over the
         * gesture). Drops any pan or pinch in progress so that the next touch sequence
         * starts from a clean state. Fingers still down after the cancel belong to the
         * interrupted sequence, so lifting them does not count as a tap.
         */
        onCancel(event) {
            const map = StationMap;
            map.finishPinch();
            map.drag = null;
            map.gestureOccurred = event.touches.length > 0;
        }
    },

    // --- Initialization ---
    /** Create the SVG element and its structure */
    createSvg() {
        const container = document.getElementById('map-content');

        // Create main SVG element
        const { width, height } = this.config.viewBox;
        const svg = createSvgElement('svg', {
            id: 'station-map',
            viewBox: `0 0 ${width} ${height}`,
            preserveAspectRatio: 'xMidYMid meet'
        });

        // Convert the integer paths to base map units inside the pan and zoom group.
        // Borders shared with Croatia belong to its filled path alone.
        const outlines = createSvgElement('g', { id: 'country-outlines' });
        const transform = `scale(${outlinePaths.scale})`;
        outlines.appendChild(createSvgElement('path', {
            id: 'neighbor-outlines', d: outlinePaths.neighbors, transform,
        }));
        outlines.appendChild(createSvgElement('path', {
            id: 'croatia-outline', d: outlinePaths.croatia, transform,
        }));
        svg.appendChild(outlines);

        addRainLayer(svg);
        svg.appendChild(createSvgElement('g', { id: 'station-dots' }));
        svg.appendChild(createSvgElement('g', { id: 'user-location' }));

        container.appendChild(svg);

        return svg;
    },

    init() {
        this.acknowledgedSelection = getSelectedLocation();
        const svg = this.createSvg();
        const modal = document.getElementById('map-modal');
        const closeBtn = document.getElementById('map-close');
        const self = this;

        // Mouse events
        svg.addEventListener('mousedown', (e) => self.mouse.onDown(e));
        svg.addEventListener('mousemove', (e) => self.mouse.onMove(e));
        svg.addEventListener('click', (e) => self.mouse.onClick(e));
        svg.addEventListener('mouseleave', () => self.mouse.onLeave());
        svg.addEventListener('wheel', (e) => self.mouse.onWheel(e), { passive: false });

        // Touch events
        svg.addEventListener('touchstart', (e) => self.touch.onStart(e), { passive: false });
        // touch-action: none keeps the page still without blocking on each move.
        svg.addEventListener('touchmove', (e) => self.touch.onMove(e), { passive: true });
        svg.addEventListener('touchend', (e) => self.touch.onEnd(e));
        svg.addEventListener('touchcancel', (e) => self.touch.onCancel(e));

        window.addEventListener('resize', () => {
            if (!self.isOpen()) return;
            self.sizeViewport();
            self.calculateBoundsFromStations();
            self.zoom.scale = Math.max(self.config.minZoom, self.zoom.scale);
            self.clampPan();
            self.updatePositions();
        });

        // Modal events
        closeBtn.addEventListener('click', () => self.closeModal());
        modal.addEventListener('click', (e) => {
            if (self.isDragging()) return;
            if (e.target.id === 'map-modal') self.closeModal();
        });

        // Source switcher in map
        const sourceBtn = document.getElementById('map-source');
        if (sourceBtn) {
            sourceBtn.addEventListener('click', async () => {
                await SourceSwitcher.toggle();
                self.renderStations();
                // Clamp zoom to new source bounds
                self.zoom.scale = Math.max(self.config.minZoom,
                    Math.min(self.config.maxZoom, self.zoom.scale));
                self.clampPan();
                self.updatePositions();
                // Acknowledge the (possibly changed) selection so
                // in-map source switches don't trigger re-centering
                // on next open.
                self.acknowledgedSelection = getSelectedLocation();
            });
        }

        // Keyboard
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !modal.hidden) {
                self.closeModal();
            }
        });
    }
};
