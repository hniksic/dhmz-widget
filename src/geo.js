/**
 * Weather Widget - Geolocation and Distance Utilities
 *
 * Handles user geolocation, distance calculations, station finding,
 * and yr.no forecast URL resolution.
 */

import {
    NEAREST_LOCATION, getSourceConfig, fetchViaProxy, cachedStations,
    hasSelectedLocation, getSelectedLocation, setSelectedLocation
} from './config.js';
import { getCurrentlyDisplayedStation } from './render.js';
import { log, warn } from './log.js';

// =============================================================================
// DISTANCE CALCULATIONS
// =============================================================================

/**
 * Calculates distance between two coordinates using Haversine formula.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number} Distance in kilometers
 */
export function haversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371; // Earth's radius in km
    const toRad = deg => deg * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Finds the nearest station to given coordinates.
 * @param {Object<string, StationData>} stations
 * @param {number} lat
 * @param {number} lon
 * @returns {{name: string, distance: number}|null} Station name and distance in km, or null if none found
 */
export function findNearestStation(stations, lat, lon) {
    let nearest = null;
    let minDist = Infinity;

    for (const [name, station] of Object.entries(stations)) {
        if (!isFinite(station.lat) || !isFinite(station.lon)) continue;
        const dist = haversineDistance(lat, lon, station.lat, station.lon);
        if (dist < minDist) {
            minDist = dist;
            nearest = name;
        }
    }

    return nearest ? { name: nearest, distance: minDist } : null;
}

/**
 * Gets station data for the selected location.
 * @param {Object<string, StationData>} allStations
 * @param {string} location
 * @returns {{station: StationData, distance: number|null}|null}
 */
export function getStationForLocation(allStations, location) {
    if (location === NEAREST_LOCATION) {
        // Use geolocation to find nearest station
        if (Geolocation.hasCoords()) {
            const nearest = findNearestStation(allStations, Geolocation.coords.lat, Geolocation.coords.lon);
            return nearest ? { station: allStations[nearest.name], distance: nearest.distance } : null;
        }
        return null;
    }
    const station = allStations[location];
    return station ? { station, distance: null } : null;
}

// =============================================================================
// GEOLOCATION
// =============================================================================

/**
 * Geolocation - Handles user location detection.
 *
 * Flow when user selects "Najbliža" (nearest station):
 * 1. If coords available → show weather for nearest station
 * 2. If coords not available:
 *    - status 'unknown' → show "Tražim lokaciju..." with cancel button
 *      - Cancel hides the status overlay and opens dropdown for manual selection
 *        (sets cancelledByUser flag to prevent geolocation timeout from showing error)
 *      - Re-selecting "Najbliža" retries geolocation (resets status and cancelledByUser)
 *    - status 'denied' → show error with instructions to enable in device settings
 *    - status 'unavailable' → show error suggesting manual selection
 * 3. When geolocation resolves:
 *    - Success → set status='granted', cache coords, render weather
 *    - Permission denied (code 1) → set status='denied', show error
 *    - Other failure (timeout, etc.) → set status='unavailable', show error
 */
export const Geolocation = {
    /** Status: 'unknown' | 'granted' | 'denied' | 'unavailable' */
    status: 'unknown',
    /** Cached coordinates from last successful geolocation */
    coords: null,
    /** Set to true when user cancels geolocation prompt to prevent UI updates */
    cancelledByUser: false,

    /** Callbacks set by UI components */
    onUpdate: null,
    onRender: null,

    /** Check if coordinates are available */
    hasCoords() {
        return this.coords !== null;
    },

    /**
     * Request user's geolocation and cache coordinates.
     * On first visit, auto-selects "Najbliža" location.
     */
    request() {
        if (!('geolocation' in navigator)) {
            this.status = 'unavailable';
            if (this.onUpdate) this.onUpdate();
            return;
        }

        const self = this;
        navigator.geolocation.getCurrentPosition(
            (position) => {
                self.status = 'granted';
                self.coords = {
                    lat: position.coords.latitude,
                    lon: position.coords.longitude
                };
                log('User location:', self.coords.lat.toFixed(4), self.coords.lon.toFixed(4));

                // On first visit, auto-select "Najbliža"
                if (!hasSelectedLocation()) {
                    setSelectedLocation(NEAREST_LOCATION);
                }

                // Update dropdown and re-render if "Najbliža" is selected
                if (self.onUpdate) self.onUpdate();
                // cachedStations is null while no data has been loaded yet, e.g. when the
                // first fetch failed and the user picked "Najbliža" on the error screen.
                if (getSelectedLocation() === NEAREST_LOCATION && self.onRender && cachedStations) {
                    // Only re-render if the nearest station is different from what's
                    // displayed. While an error or status message is shown, no station
                    // counts as displayed, so the render always happens.
                    const nearest = findNearestStation(cachedStations, self.coords.lat, self.coords.lon);
                    if (!nearest || nearest.name !== getCurrentlyDisplayedStation()) {
                        self.onRender();
                    }
                }
            },
            (error) => {
                // error.code: 1=PERMISSION_DENIED, 2=POSITION_UNAVAILABLE, 3=TIMEOUT
                self.status = error.code === 1 ? 'denied' : 'unavailable';
                if (self.onUpdate) self.onUpdate();

                // If "Najbliža" is currently selected and we can't get location, render error
                // (unless user cancelled and is manually selecting a station)
                if (getSelectedLocation() === NEAREST_LOCATION && !self.cancelledByUser && self.onRender) {
                    self.onRender();
                }
            },
            { timeout: 10000, maximumAge: 300000 }
        );
    },

    /**
     * Retry geolocation (resets status to allow fresh attempt).
     * Called when user re-selects "Najbliža" after a previous failure.
     */
    retry() {
        this.status = 'unknown';
        this.cancelledByUser = false;
        if (this.onUpdate) this.onUpdate();
        this.request();
    }
};

// =============================================================================
// YR.NO FORECAST LINK
// =============================================================================

/**
 * Forecast link lookups, keyed by coordinates. Each entry is the promise of a lookup's
 * outcome, so that overlapping renders of one station share a single lookup. An entry
 * whose lookup failed is removed once it settles, so that the next render tries again;
 * a lookup that succeeded is kept for the session, also when it found no close match.
 * @type {Map<string, Promise<{url: string, failed: boolean}>>}
 */
const yrnoUrlCache = new Map();

/**
 * Coordinates, keyed like yrnoUrlCache, whose most recent lookup failed. While such a
 * lookup is retried, its fallback URL is already known to be usable.
 * @type {Set<string>}
 */
const failedYrnoLookups = new Set();

/** Maximum distance in km to accept a yr.no location match */
const YRNO_MAX_DISTANCE_KM = 5;

/** Deadline for the Nominatim reverse geocoding request, headers and body (ms) */
const NOMINATIM_TIMEOUT_MS = 10000;

/**
 * Searches yr.no for a location name and returns the closest match to given coordinates.
 * @param {string} query - Search query
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<{id: string, dist: number} | null>} The closest match, or null if
 *          yr.no knows no location by that name
 * @throws {Error} If the search request fails
 */
async function searchYrnoLocation(query, lat, lon) {
    let data;
    try {
        const apiUrl = `https://www.yr.no/api/v0/locations/Search?q=${encodeURIComponent(query)}&language=en`;
        // yr.no's own errors must not count against the proxies used for weather data,
        // and since the forecast link has a fallback, two proxies are enough.
        const text = await fetchViaProxy(apiUrl, { updateRanking: false, maxAttempts: 2 });
        data = JSON.parse(text);
    } catch (e) {
        warn(`yr.no search "${query}": ${e.message}`);
        throw e;
    }
    const locations = data?._embedded?.location;
    if (!locations?.length) return null;
    let closest = null;
    let minDist = Infinity;
    for (const loc of locations) {
        if (loc.id && loc.position) {
            const dist = haversineDistance(lat, lon, loc.position.lat, loc.position.lon);
            if (dist < minDist) {
                minDist = dist;
                closest = loc;
            }
        }
    }
    return closest ? { id: closest.id, dist: minDist } : null;
}

/**
 * Reverse geocodes coordinates using Nominatim to get a place name.
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<string[] | null>} Array of progressively shorter location queries, or
 *          null if the place has no usable name
 * @throws {Error} If the request fails or exceeds NOMINATIM_TIMEOUT_MS
 */
async function reverseGeocode(lat, lon) {
    let data;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), NOMINATIM_TIMEOUT_MS);
    try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18`;
        const response = await fetch(url, {
            headers: { 'User-Agent': 'dhmz-widget/1.0' },
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        data = await response.json();
    } catch (e) {
        const error = e.name === 'AbortError' ? new Error('timeout') : e;
        warn(`Nominatim reverse geocode: ${error.message}`);
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }

    const addr = data?.address;
    if (!addr) return null;

    // Nominatim returns different fields for cities vs towns:
    // - Cities (e.g., Zagreb): quarter, suburb, city_district, city
    // - Towns (e.g., Daruvar): neighbourhood, quarter, town, municipality
    // We collect all fields that might be present, from most specific to most general.
    // See: https://nominatim.org/release-docs/latest/api/Output/
    const parts = [
        addr.neighbourhood,
        addr.quarter,
        addr.suburb,
        addr.city_district,
        addr.city || addr.town || addr.village,
        addr.municipality,
    ].filter(Boolean);

    if (parts.length < 2) return null;

    // Generate queries from full to minimal, dropping the most specific part each time.
    // Stop at 2 parts - single-part queries rarely succeed if 2-part ones failed.
    // Example: ["Kantari, Daruvar, Grad Daruvar", "Daruvar, Grad Daruvar"]
    const queries = [];
    for (let i = 0; i < parts.length - 1; i++) {
        queries.push(parts.slice(i).join(', '));
    }
    return queries.length > 0 ? queries : null;
}

/**
 * Fetches the yr.no forecast URL for given coordinates.
 *
 * yr.no doesn't support reverse geocoding (search by coordinates), so we use
 * two parallel search strategies and pick the closer result:
 * 1. Nominatim reverse geocoding -> try queries on yr.no until first match
 * 2. Direct yr.no search using the station name
 *
 * This ensures we link to a named location page (clean layout) rather than a
 * coordinate-based page (shows a large map). We only use the search result if
 * it's very close (~5km) to avoid linking to a wrong location.
 *
 * Lookups are cached per coordinates as described at yrnoUrlCache: a lookup in
 * progress is shared, and a failed one is retried on the next call.
 *
 * @param {number} lat
 * @param {number} lon
 * @param {string | null} [stationName] - Station name for parallel search
 * @returns {Promise<string>}
 */
export function getYrnoForecastUrl(lat, lon, stationName = null) {
    const cacheKey = yrnoCacheKey(lat, lon);
    let lookup = yrnoUrlCache.get(cacheKey);
    if (!lookup) {
        lookup = lookUpYrnoForecastUrl(lat, lon, stationName, cacheKey);
        yrnoUrlCache.set(cacheKey, lookup);
        lookup.then(({ failed }) => {
            if (failed) {
                failedYrnoLookups.add(cacheKey);
                if (yrnoUrlCache.get(cacheKey) === lookup) yrnoUrlCache.delete(cacheKey);
            } else {
                failedYrnoLookups.delete(cacheKey);
            }
        });
    }
    return lookup.then(({ url }) => url);
}

/**
 * Returns the forecast URL to show while getYrnoForecastUrl() runs for the given
 * coordinates: the coordinate-based fallback if the most recent lookup for them failed,
 * so the retry has a usable link in the meantime.
 * @param {number} lat
 * @param {number} lon
 * @returns {string | null} The fallback URL, or null if there has been no lookup for
 *          these coordinates or the most recent one succeeded
 */
export function getYrnoRetryFallbackUrl(lat, lon) {
    const cacheKey = yrnoCacheKey(lat, lon);
    return failedYrnoLookups.has(cacheKey) ? yrnoFallbackUrl(cacheKey) : null;
}

/** Rounds coordinates to the key used by yrnoUrlCache and in the fallback URL. */
function yrnoCacheKey(lat, lon) {
    return `${lat.toFixed(4)},${lon.toFixed(4)}`;
}

/**
 * Coordinate-based forecast URL, which works but shows a large map at the top.
 * @param {string} cacheKey - Rounded coordinates
 */
function yrnoFallbackUrl(cacheKey) {
    return `https://www.yr.no/en/forecast/daily-table/${cacheKey}`;
}

/**
 * Performs the lookup for getYrnoForecastUrl().
 * @param {number} lat
 * @param {number} lon
 * @param {string | null} stationName
 * @param {string} cacheKey - Rounded coordinates, used in the fallback URL
 * @returns {Promise<{url: string, failed: boolean}>} The forecast URL; `failed` is true
 *          if a search failed and no close match was found, so the URL is the fallback
 *          only for want of an answer
 */
async function lookUpYrnoForecastUrl(lat, lon, stationName, cacheKey) {
    const fallbackUrl = yrnoFallbackUrl(cacheKey);

    // Helper: search Nominatim then try yr.no queries until first match
    async function searchViaNominatim() {
        const queries = await reverseGeocode(lat, lon);
        if (!queries) return null;
        for (const query of queries) {
            const result = await searchYrnoLocation(query, lat, lon);
            if (result) {
                return { ...result, query };
            }
        }
        return null;
    }

    // Helper: search yr.no directly with station name
    // Try full name first, then just the part before comma
    // (e.g. "Golubić, brana" -> "Golubić")
    async function searchViaStationName() {
        if (!stationName) return null;
        const result = await searchYrnoLocation(stationName, lat, lon);
        if (result) {
            return { ...result, query: stationName };
        }
        // Try the part before comma (handles "Golubić, brana", "Grmeč, Crni vrh", etc.)
        const commaIdx = stationName.indexOf(',');
        if (commaIdx > 0) {
            const shortName = stationName.substring(0, commaIdx).trim();
            const shortResult = await searchYrnoLocation(shortName, lat, lon);
            if (shortResult) {
                return { ...shortResult, query: shortName };
            }
        }
        return null;
    }

    // Run both searches in parallel, pick closer result. Each search gives up at its
    // first failed request; a match found by the other one is still used.
    const outcomes = await Promise.allSettled([
        searchViaNominatim(),
        searchViaStationName(),
    ]);
    const failed = outcomes.some(o => o.status === 'rejected');

    const best = outcomes
        .map(o => o.value)
        .filter(Boolean)
        .sort((a, b) => a.dist - b.dist)[0];

    if (best && best.dist < YRNO_MAX_DISTANCE_KM) {
        log(`yr.no: ${best.id} (${best.dist.toFixed(1)}km)`);
        const url = `https://www.yr.no/en/forecast/daily-table/${best.id}`;
        return { url, failed: false };
    }

    if (failed) {
        warn('yr.no: lookup failed, using coordinate fallback until the next try');
    } else {
        warn(`yr.no: no close match (best: ${best ? best.dist.toFixed(1) + 'km' : 'none'}), using coordinate fallback`);
    }
    return { url: fallbackUrl, failed };
}
