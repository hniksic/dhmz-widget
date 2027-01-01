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
import { RAIN_CONFIRM_KM, RAIN_MIN_MM, isFresh, reportsRain } from './nlg.js';
import { LocationPicker, SourceSwitcher, OverlayHistory } from './ui.js';

// =============================================================================
// SVG MAP OUTLINE
// =============================================================================

const SVG_NS = 'http://www.w3.org/2000/svg';

import { outlinePaths } from './outlines.js';


/** Helper to create SVG elements with attributes */
function createSvgElement(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, value);
    }
    return el;
}

// =============================================================================
// TEMPERATURE SCALE
// =============================================================================

/**
 * Fixed scale on which the station dots are colored by temperature, so that a color
 * means the same temperature on every day: blue for frost and cold, neutral around 12 °C,
 * orange and red for heat. It has no green, so it stays readable with red-green color
 * blindness. Each stop names a CSS variable that style.css sets per theme. Between two
 * stops the color is mixed in Oklab; beyond the ends it stays at the end color.
 */
const TEMPERATURE_STOPS = [
    [-10, '--temp-frost'],
    [0, '--temp-cold'],
    [12, '--temp-mild'],
    [24, '--temp-warm'],
    [35, '--temp-hot'],
];

/**
 * CSS color of a station dot at the given temperature.
 * @param {number} t - Temperature in °C
 * @returns {string} e.g. "color-mix(in oklab, var(--temp-warm) 25%, var(--temp-mild))"
 */
function temperatureColor(t) {
    const [lowest, lowestColor] = TEMPERATURE_STOPS[0];
    if (t <= lowest) return `var(${lowestColor})`;
    for (let i = 1; i < TEMPERATURE_STOPS.length; i++) {
        const [upper, upperColor] = TEMPERATURE_STOPS[i];
        if (t < upper) {
            const [lower, lowerColor] = TEMPERATURE_STOPS[i - 1];
            const share = Math.round((t - lower) / (upper - lower) * 100);
            return `color-mix(in oklab, var(${upperColor}) ${share}%, `
                + `var(${lowerColor}))`;
        }
    }
    return `var(${TEMPERATURE_STOPS.at(-1)[1]})`;
}

// =============================================================================
// RAIN HALOS
// =============================================================================

/** Rain in the last hour at which a halo reaches its full strength (mm). */
const RAIN_FULL_MM = 4;

/** Strength of the halo at the least rain that shows one (RAIN_MIN_MM), from 0 to 1. */
const RAIN_FAINTEST = 0.4;

/** Radius of a halo (km), up to RAIN_HALO_MAX_ZOOM. */
const RAIN_HALO_KM = 18;

/**
 * Zoom up to which a halo keeps its size on the ground, so that a rain region keeps its
 * shape. Zoomed in further, it keeps its size on the screen, like the dots, so that it
 * does not cover the whole map.
 */
const RAIN_HALO_MAX_ZOOM = 3;

/**
 * The stations that show a rain halo on the map, with the strength of each halo (from
 * RAIN_FAINTEST to 1, growing with the logarithm of the rain). A station shows one if its
 * measurement is fresh and reportsRain(), and another such station within
 * RAIN_CONFIRM_KM confirms it. This drops a faulty gauge, at the cost of also dropping a
 * true isolated shower seen by a single station.
 * @param {Object<string, StationData>} stations
 * @param {number} nowMs - Current time
 * @returns {Array<{station: StationData, strength: number}>}
 */
function rainHalos(stations, nowMs) {
    const raining = Object.values(stations).filter(s =>
        isFinite(s.lat) && isFinite(s.lon) && isFresh(s, nowMs) && reportsRain(s));
    const confirmed = raining.filter(s => raining.some(other => other !== s
        && haversineDistance(s.lat, s.lon, other.lat, other.lon) <= RAIN_CONFIRM_KM));
    return confirmed.map(station => {
        const share = Math.log(station.rain1h / RAIN_MIN_MM)
            / Math.log(RAIN_FULL_MM / RAIN_MIN_MM);
        const strength = RAIN_FAINTEST + (1 - RAIN_FAINTEST) * Math.min(1, share);
        return { station, strength };
    });
}

/**
 * The halos form a single mask over both the blue shading and the rain streaks.
 * Overlapping halos bring out the same pattern more strongly, so a cluster of
 * stations doesn't pile up streaks. Only the mask changes with pan and zoom.
 */
function addRainLayer(svg, width, height) {
    const defs = createSvgElement('defs');
    const gradient = createSvgElement('radialGradient', { id: 'rain-halo-gradient' });
    for (const [offset, opacity] of [[0, 1], [0.35, 0.8], [0.7, 0.3], [1, 0]]) {
        gradient.appendChild(createSvgElement('stop', {
            offset, 'stop-color': 'white', 'stop-opacity': opacity,
        }));
    }
    defs.appendChild(gradient);
    defs.appendChild(createSvgElement('mask', {
        id: 'rain-halos', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width, height,
    }));

    // Two staggered rows of slanted streaks, each tapering toward the top.
    const pattern = createSvgElement('pattern', {
        id: 'rain-streaks', patternUnits: 'userSpaceOnUse', width: 3.05, height: 5.64,
    });
    for (const [x, y] of [[0.76, 1.41], [2.29, 4.23]]) {
        pattern.appendChild(createSvgElement('path', {
            d: 'M-.11,-.94 Q0,-1.16 .11,-.94 L.26,.68 A.26,.26 0 0 1 -.26,.68 Z',
            transform: `translate(${x} ${y}) rotate(24)`,
        }));
    }
    defs.appendChild(pattern);
    svg.appendChild(defs);

    const rain = createSvgElement('g', {
        mask: 'url(#rain-halos)', 'pointer-events': 'none',
    });
    rain.appendChild(createSvgElement('rect', { width, height, class: 'rain-shading' }));
    rain.appendChild(createSvgElement('rect', { width, height, fill: 'url(#rain-streaks)' }));
    svg.appendChild(rain);
}

// =============================================================================
// USER POSITION
// =============================================================================
// All sizes are in map units (the SVG viewBox is 100 units wide), and like the station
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
 * blue shading and streaks mark areas with rain in the last hour (rainHalos()).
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
        /** SVG viewBox dimensions (matches path coordinate system) */
        viewBox: { width: 100, height: 100 },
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
    /** Names of the stations that show a rain halo */
    rainStations: new Set(),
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
        const { bounds, viewBox } = this.config;
        return {
            x: (lon - bounds.minLon) / (bounds.maxLon - bounds.minLon) * viewBox.width,
            y: (bounds.maxLat - lat) / (bounds.maxLat - bounds.minLat) * viewBox.height
        };
    },

    /**
     * Converts lat/lon to SVG coordinates (with zoom applied).
     * @param {number} lat
     * @param {number} lon
     * @returns {{x: number, y: number}}
     */
    latLonToSvg(lat, lon) {
        const base = this.latLonToBase(lat, lon);
        return {
            x: (base.x - this.zoom.x) * this.zoom.scale,
            y: (base.y - this.zoom.y) * this.zoom.scale
        };
    },

    /**
     * Converts SVG coordinates back to lat/lon (accounting for zoom).
     * @param {number} x - SVG x coordinate (in zoomed space)
     * @param {number} y - SVG y coordinate (in zoomed space)
     * @returns {{lat: number, lon: number}}
     */
    svgToLatLon(x, y) {
        const { bounds, viewBox } = this.config;
        const baseX = x / this.zoom.scale + this.zoom.x;
        const baseY = y / this.zoom.scale + this.zoom.y;
        return {
            lon: (baseX / viewBox.width) * (bounds.maxLon - bounds.minLon) + bounds.minLon,
            lat: bounds.maxLat - (baseY / viewBox.height) * (bounds.maxLat - bounds.minLat)
        };
    },

    /**
     * Converts a DOM event (mouse or touch) to SVG coordinates.
     * @param {MouseEvent|TouchEvent} event
     * @returns {{x: number, y: number}}
     */
    eventToSvg(event) {
        const svg = document.getElementById('station-map');
        const rect = svg.getBoundingClientRect();
        const clientX = event.touches ? event.touches[0].clientX : event.clientX;
        const clientY = event.touches ? event.touches[0].clientY : event.clientY;
        return {
            x: (clientX - rect.left) / rect.width * this.config.viewBox.width,
            y: (clientY - rect.top) / rect.height * this.config.viewBox.height
        };
    },

    // --- Core Operations ---
    /** Clamp pan to keep stations reachable (center when zoomed out beyond content) */
    clampPan() {
        const { viewBox } = this.config;
        const bounds = this.panBounds || { minX: 0, minY: 0, maxX: viewBox.width, maxY: viewBox.height };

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
            maxX: Math.max(viewBox.width, bottomRight.x),
            maxY: Math.max(viewBox.height, bottomRight.y)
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

        // Update scale and pan to keep center fixed
        this.zoom.scale = newScale;
        this.zoom.x = baseX - centerX / newScale;
        this.zoom.y = baseY - centerY / newScale;

        this.clampPan();
        this.updatePositions();
    },

    // --- Rendering ---
    /** Update the Croatia and neighbor outline transforms based on current zoom */
    updateOutlineTransform() {
        const transform = `scale(${this.zoom.scale}) translate(${-this.zoom.x}, ${-this.zoom.y})`;

        const outline = document.getElementById('croatia-outline');
        if (outline) {
            outline.setAttribute('transform', transform);
        }

        const neighbors = document.getElementById('neighbor-outlines');
        if (neighbors) {
            neighbors.setAttribute('transform', transform);
        }
    },

    /** Radius of a rain halo in SVG coordinates at the current zoom */
    rainHaloRadius() {
        const { bounds, viewBox } = this.config;
        const kmPerUnit = (bounds.maxLat - bounds.minLat) * 111.2 / viewBox.height;
        return RAIN_HALO_KM / kmPerUnit * Math.min(this.zoom.scale, RAIN_HALO_MAX_ZOOM);
    },

    /** Update all circle positions based on current zoom (without recreating them) */
    updatePositions() {
        const self = this;

        // Update rain halos
        const haloRadius = this.rainHaloRadius();
        document.querySelectorAll('.rain-halo').forEach(halo => {
            const lat = parseFloat(halo.getAttribute('data-lat'));
            const lon = parseFloat(halo.getAttribute('data-lon'));
            const { x, y } = self.latLonToSvg(lat, lon);
            halo.setAttribute('cx', x);
            halo.setAttribute('cy', y);
            halo.setAttribute('r', haloRadius);
        });

        // Update station dots
        document.querySelectorAll('.station-dot').forEach(dot => {
            const lat = parseFloat(dot.getAttribute('data-lat'));
            const lon = parseFloat(dot.getAttribute('data-lon'));
            const { x, y } = self.latLonToSvg(lat, lon);
            dot.setAttribute('cx', x);
            dot.setAttribute('cy', y);
        });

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

        this.updateOutlineTransform();

        // Update station label position if one is shown
        if (this.tapped) {
            this.showLabel(this.tapped);
        }
    },

    /** Render all station dots and user location on the map */
    renderStations() {
        const dotsGroup = document.getElementById('station-dots');
        const userGroup = document.getElementById('user-location');
        const rainGroup = document.getElementById('rain-halos');
        if (!dotsGroup || !cachedStations) return;

        // Calculate zoom/pan bounds based on station positions
        this.calculateBoundsFromStations();

        dotsGroup.innerHTML = '';
        userGroup.innerHTML = '';
        rainGroup.innerHTML = '';

        // Add rain halos
        const haloRadius = this.rainHaloRadius();
        this.rainStations = new Set();
        for (const { station, strength } of rainHalos(cachedStations, Date.now())) {
            this.rainStations.add(station.name);
            const { x, y } = this.latLonToSvg(station.lat, station.lon);
            rainGroup.appendChild(createSvgElement('circle', {
                class: 'rain-halo', cx: x, cy: y, r: haloRadius,
                opacity: strength.toFixed(2), 'data-station': station.name,
                'data-lat': station.lat, 'data-lon': station.lon,
            }));
        }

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

            const { x, y } = this.latLonToSvg(station.lat, station.lon);
            const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            circle.setAttribute('cx', x);
            circle.setAttribute('cy', y);
            circle.setAttribute('r', 0.5);
            circle.setAttribute('class', 'station-dot' + (name === selectedStation ? ' selected' : ''));
            circle.setAttribute('data-station', name);
            circle.setAttribute('data-lat', station.lat);
            circle.setAttribute('data-lon', station.lon);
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
                const { x, y } = this.latLonToSvg(ghostCoords.lat, ghostCoords.lon);
                const ghost = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                ghost.setAttribute('cx', x);
                ghost.setAttribute('cy', y);
                ghost.setAttribute('r', 0.5);
                ghost.setAttribute('class', 'station-dot ghost selected');
                ghost.setAttribute('data-station', selectedLocation);
                ghost.setAttribute('data-lat', ghostCoords.lat);
                ghost.setAttribute('data-lon', ghostCoords.lon);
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

        this.updateOutlineTransform();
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
     * it shows a rain halo, and "najbliža" if it is the station nearest to the user's
     * position. A station missing from the current source (the ghost dot) shows its
     * name alone.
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

        const svg = document.getElementById('station-map');
        const svgRect = svg.getBoundingClientRect();
        const container = document.querySelector('.map-container');
        const containerRect = container.getBoundingClientRect();
        const { viewBox } = this.config;
        const pxPerUnit = svgRect.width / viewBox.width;
        /** Position of a point on the map, in px within the container */
        const place = ({ x, y }) => ({
            x: x * pxPerUnit + (svgRect.left - containerRect.left),
            y: y * svgRect.height / viewBox.height + (svgRect.top - containerRect.top),
        });

        const coords = this.userCoords;
        const user = coords && this.latLonToSvg(coords.lat, coords.lon);
        const nearest = this.nearestStation && cachedStations?.[this.nearestStation];
        const closest = nearest && this.latLonToSvg(nearest.lat, nearest.lon);
        const isArrow = stationName === NEAREST_LOCATION;
        const at = place(isArrow ? user : {
            x: parseFloat(marker.getAttribute('cx')),
            y: parseFloat(marker.getAttribute('cy')),
        });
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
        if (other && place(other).y < at.y && below + height <= container.clientHeight) {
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
        document.getElementById('map-modal').hidden = false;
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
                const svg = document.getElementById('station-map');
                const rect = svg.getBoundingClientRect();

                const deltaX = (event.clientX - map.drag.startX) / rect.width * map.config.viewBox.width / map.zoom.scale;
                const deltaY = (event.clientY - map.drag.startY) / rect.height * map.config.viewBox.height / map.zoom.scale;

                if (Math.abs(event.clientX - map.drag.startX) > 5 || Math.abs(event.clientY - map.drag.startY) > 5) {
                    map.drag.moved = true;
                }

                map.zoom.x = map.drag.initialX - deltaX;
                map.zoom.y = map.drag.initialY - deltaY;

                map.clampPan();
                map.updatePositions();
                map.hideTooltip();
                return;
            }

            const { x, y } = map.eventToSvg(event);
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

            const { x, y } = map.eventToSvg(event);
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
                map.pinch = {
                    initialDistance: this.getDistance(event.touches),
                    initialScale: map.zoom.scale,
                    initialX: map.zoom.x,
                    initialY: map.zoom.y,
                    initialCenter: this.getCenter(event.touches)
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
                event.preventDefault();

                const currentDistance = this.getDistance(event.touches);
                const scaleChange = currentDistance / map.pinch.initialDistance;
                const newScale = Math.max(map.config.minZoom,
                    Math.min(map.config.maxZoom, map.pinch.initialScale * scaleChange));

                const center = this.getCenter(event.touches);
                const svg = document.getElementById('station-map');
                const rect = svg.getBoundingClientRect();

                const centerDeltaX = (center.clientX - map.pinch.initialCenter.clientX) / rect.width * map.config.viewBox.width;
                const centerDeltaY = (center.clientY - map.pinch.initialCenter.clientY) / rect.height * map.config.viewBox.height;

                const initialCenterX = (map.pinch.initialCenter.clientX - rect.left) / rect.width * map.config.viewBox.width;
                const initialCenterY = (map.pinch.initialCenter.clientY - rect.top) / rect.height * map.config.viewBox.height;

                const baseCenterX = initialCenterX / map.pinch.initialScale + map.pinch.initialX;
                const baseCenterY = initialCenterY / map.pinch.initialScale + map.pinch.initialY;

                map.zoom.scale = newScale;

                const newScreenX = initialCenterX + centerDeltaX;
                const newScreenY = initialCenterY + centerDeltaY;
                map.zoom.x = baseCenterX - newScreenX / newScale;
                map.zoom.y = baseCenterY - newScreenY / newScale;

                map.clampPan();
                map.updatePositions();
            } else if (event.touches.length === 1 && map.drag) {
                event.preventDefault();

                const touch = event.touches[0];
                const svg = document.getElementById('station-map');
                const rect = svg.getBoundingClientRect();

                const deltaX = (touch.clientX - map.drag.startX) / rect.width * map.config.viewBox.width / map.zoom.scale;
                const deltaY = (touch.clientY - map.drag.startY) / rect.height * map.config.viewBox.height / map.zoom.scale;

                if (Math.abs(touch.clientX - map.drag.startX) > 10 || Math.abs(touch.clientY - map.drag.startY) > 10) {
                    map.drag.moved = true;
                }

                map.zoom.x = map.drag.initialX - deltaX;
                map.zoom.y = map.drag.initialY - deltaY;

                map.clampPan();
                map.updatePositions();
            }
        },

        onEnd(event) {
            const map = StationMap;

            // Track if a gesture occurred
            if (map.isPinching() || map.isDragging()) {
                map.gestureOccurred = true;
            }

            if (event.touches.length < 2) {
                map.pinch = null;
            }
            if (event.touches.length === 0) {
                map.drag = null;
                const wasGesture = map.gestureOccurred;
                map.gestureOccurred = false;

                // Handle tap if not a gesture
                if (!wasGesture) {
                    event.preventDefault();
                    const touch = event.changedTouches[0];
                    if (touch) {
                        const svg = document.getElementById('station-map');
                        const rect = svg.getBoundingClientRect();
                        const x = (touch.clientX - rect.left) / rect.width * map.config.viewBox.width;
                        const y = (touch.clientY - rect.top) / rect.height * map.config.viewBox.height;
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
            map.pinch = null;
            map.drag = null;
            map.gestureOccurred = event.touches.length > 0;
        }
    },

    // --- Initialization ---
    /** Create the SVG element and its structure */
    createSvg(outlinePaths) {
        const container = document.getElementById('map-content');

        // Create main SVG element
        const { width, height } = this.config.viewBox;
        const svg = createSvgElement('svg', {
            id: 'station-map',
            viewBox: `0 0 ${width} ${height}`,
            preserveAspectRatio: 'xMidYMid meet'
        });

        // Neighbor country outlines group (rendered first, so Croatia appears on top)
        const neighborGroup = createSvgElement('g', { id: 'neighbor-outlines' });
        // Croatia outline group with path
        const outlineGroup = createSvgElement('g', { id: 'croatia-outline' });

        // Add all country outlines from flat structure
        for (const [country, pathData] of Object.entries(outlinePaths)) {
            if (country === 'croatia') {
                const pathEl = createSvgElement('path', { d: pathData });
                outlineGroup.appendChild(pathEl);
            } else {
                const pathEl = createSvgElement('path', {
                    d: pathData,
                    'data-country': country
                });
                neighborGroup.appendChild(pathEl);
            }
        }

        // Add neighbor group first so Croatia appears on top
        svg.appendChild(neighborGroup);
        svg.appendChild(outlineGroup);

        addRainLayer(svg, width, height);
        svg.appendChild(createSvgElement('g', { id: 'station-dots' }));
        svg.appendChild(createSvgElement('g', { id: 'user-location' }));

        container.appendChild(svg);

        return svg;
    },

    init() {
        this.acknowledgedSelection = getSelectedLocation();
        const svg = this.createSvg(outlinePaths);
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
        svg.addEventListener('touchmove', (e) => {
            if (e.touches.length === 2 || (e.touches.length === 1 && self.drag)) {
                self.touch.onMove(e);
            } else {
                e.preventDefault();
            }
        }, { passive: false });
        svg.addEventListener('touchend', (e) => self.touch.onEnd(e));
        svg.addEventListener('touchcancel', (e) => self.touch.onCancel(e));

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
