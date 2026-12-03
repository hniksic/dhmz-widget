/**
 * Weather Widget - Configuration
 *
 * Data source configuration, constants, shared state, and access to saved settings.
 */

import { log, warn } from './log.js';

// =============================================================================
// PERSISTENT STORAGE
// =============================================================================

/**
 * Values whose last write did not reach localStorage (key -> value, null for a removed
 * key). localStorage can be unavailable altogether (access throws when storage is
 * blocked) or refuse writes (quota exceeded, some private modes). Values kept here take
 * precedence over localStorage, so the widget behaves consistently for the rest of the
 * session even though nothing is saved.
 * @type {Map<string, string|null>}
 */
const unsavedValues = new Map();

/** Whether a storage failure has been logged, so it is logged only once per session */
let storageFailureLogged = false;

/** Logs the first storage failure of the session. */
function logStorageFailure(e) {
    if (storageFailureLogged) return;
    storageFailureLogged = true;
    warn('localStorage unavailable, settings will not be saved:', e.message);
}

/**
 * Reads a value from localStorage, or from unsavedValues if its last write failed.
 * @param {string} key
 * @returns {string|null} The value, or null if absent or unreadable
 */
function storageGet(key) {
    if (unsavedValues.has(key)) return unsavedValues.get(key);
    try {
        return localStorage.getItem(key);
    } catch (e) {
        logStorageFailure(e);
        return null;
    }
}

/**
 * Writes a value to localStorage, keeping it in unsavedValues if that fails.
 * @param {string} key
 * @param {string|null} value - The value, or null to remove the key
 */
function storageSet(key, value) {
    try {
        if (value === null) {
            localStorage.removeItem(key);
        } else {
            localStorage.setItem(key, value);
        }
        unsavedValues.delete(key);
    } catch (e) {
        logStorageFailure(e);
        unsavedValues.set(key, value);
    }
}

// =============================================================================
// DATA SOURCE CONFIGURATION
// =============================================================================

/** LocalStorage key for source preference */
const SOURCE_KEY = 'weather-source';

/**
 * Source used when neither the URL nor localStorage names one. The URL omits the
 * `source` parameter for this source (see SourceSwitcher.updateUrl()).
 */
export const DEFAULT_SOURCE = 'pljusak';

/**
 * Get the source to start with: the `source` URL parameter if present, else the saved
 * preference, else DEFAULT_SOURCE.
 * @returns {'dhmz' | 'pljusak'}
 */
function getSavedSource() {
    const urlSource = new URLSearchParams(window.location.search).get('source');
    if (urlSource === 'pljusak' || urlSource === 'dhmz') {
        return urlSource;
    }
    const saved = storageGet(SOURCE_KEY);
    return saved === 'pljusak' || saved === 'dhmz' ? saved : DEFAULT_SOURCE;
}

/**
 * Save source preference to localStorage.
 * @param {'dhmz' | 'pljusak'} source
 */
export function saveSource(source) {
    storageSet(SOURCE_KEY, source);
}

/**
 * Current data source: the one whose data is in cachedStations. A switch via the UI
 * changes it only once the other source's data has loaded (see SourceSwitcher.toggle()).
 */
export let DATA_SOURCE = getSavedSource();

/**
 * Update the current data source.
 * @param {'dhmz' | 'pljusak'} source
 */
export function setDataSource(source) {
    DATA_SOURCE = source;
}

/**
 * Data source configurations.
 * Each source has a parser object (DhmzParser or PljusakParser) that handles
 * parsing the response and formatting measurement times.
 */
export const DATA_SOURCES = {
    dhmz: {
        url: 'https://vrijeme.hr/hrvatska1_n.xml',
        // Station name uses hyphen separator (e.g., "Zagreb-Grič")
        nameSeparator: '-',
        // Only split these city prefixes (others like "Bilogora-Bjelovar" stay as-is)
        cityPrefixes: [
            'Dubrovnik',
            'Osijek',
            'Pula',
            'Rijeka',
            'Split',
            'Zadar',
            'Zagreb',
        ],
        label: 'DHMZ',
        // Data older than this is shown as stale. DHMZ stamps each reading with the top
        // of the hour but publishes it about 45 minutes later, and the reading stays the
        // newest until the next one appears, so current data is routinely 1h45m old.
        staleThresholdMs: 2 * 60 * 60 * 1000,
        parser: null,  // Set by parsers.js
    },
    pljusak: {
        url: 'https://pljusak.com/karta.php',
        // Station name uses comma separator (e.g., "Zagreb, Podsused")
        nameSeparator: ', ',
        // null = always split on separator (all pljusak names with comma are "City, Location")
        cityPrefixes: null,
        label: 'pljusak',
        // Data older than this is shown as stale. Stations report every 5-15 minutes.
        staleThresholdMs: 60 * 60 * 1000,
        parser: null,  // Set by parsers.js
    }
};

/** Get current source configuration (dynamic lookup) */
export function getSourceConfig() {
    return DATA_SOURCES[DATA_SOURCE];
}

// =============================================================================
// CORS PROXY
// =============================================================================

/**
 * CORS proxies (neither vrijeme.hr nor pljusak.com send CORS headers).
 * Each proxy has a name for logging, a baseUrl, and whether to encodeURIComponent the URL.
 * The preferred proxy is self-hosted and is tried first whenever it is in good standing.
 */
const CORS_PROXIES = [
    { name: 'morestina', baseUrl: 'https://morestina.net:8080/', encode: false, preferred: true },
    { name: 'cors.lol', baseUrl: 'https://api.cors.lol/?url=', encode: true },
    { name: 'codetabs', baseUrl: 'https://api.codetabs.com/v1/proxy?quest=', encode: true },
    { name: 'corsproxy.dev', baseUrl: 'https://corsproxy-8uo5.onrender.com/?url=', encode: true },
];

/**
 * Time of the most recent failure of each proxy (proxy name -> Date.now() timestamp).
 * A proxy without an entry, or whose failure is older than PROXY_RECOVERY_MS, is in good
 * standing. Entries are written as each attempt settles, so concurrent requests see each
 * other's results and the latest event wins.
 */
const proxyFailures = new Map();

/** How long a failed proxy is put behind the others before it is trusted again (ms) */
const PROXY_RECOVERY_MS = 5 * 60 * 1000;

/**
 * How long to wait for a proxy to produce a valid response before also starting the next
 * one (ms). The earlier attempt keeps running.
 */
const PROXY_HEDGE_DELAY_MS = 1000;

/**
 * Hard deadline for a single proxy attempt, covering the headers and the whole body (ms).
 * Sized for a slow mobile link, where TLS setup plus the proxy hop plus a few hundred KB
 * of body can take several seconds.
 */
const PROXY_ATTEMPT_TIMEOUT_MS = 10000;

/**
 * Returns the proxies in the order a request should try them: proxies in good standing
 * first (the preferred one, then the rest in random order to spread the load), followed
 * by recently failed proxies, the one that failed longest ago first.
 * @returns {Array<Object>}
 */
function proxyOrder() {
    const now = Date.now();
    const recovered = p => !proxyFailures.has(p.name)
        || now - proxyFailures.get(p.name) >= PROXY_RECOVERY_MS;

    const good = CORS_PROXIES.filter(recovered);
    for (let i = good.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [good[i], good[j]] = [good[j], good[i]];
    }
    good.sort((a, b) => (b.preferred ? 1 : 0) - (a.preferred ? 1 : 0));

    const failed = CORS_PROXIES.filter(p => !recovered(p))
        .sort((a, b) => proxyFailures.get(a.name) - proxyFailures.get(b.name));
    return [...good, ...failed];
}

/**
 * Fetches `url` through a single proxy and reads the whole body, all under one deadline.
 * @param {Object} proxy - Entry of CORS_PROXIES
 * @param {string} url - The URL to fetch
 * @param {AbortController} controller - Aborts the attempt; also used for the deadline
 * @param {((text: string) => void)|null} validate - Throws if the body is unusable
 * @returns {Promise<string>} The response body
 */
async function fetchThroughProxy(proxy, url, controller, validate) {
    const proxyUrl = proxy.baseUrl + (proxy.encode ? encodeURIComponent(url) : url);
    const timeoutId = setTimeout(() => controller.abort(), PROXY_ATTEMPT_TIMEOUT_MS);
    try {
        const response = await fetch(proxyUrl, { signal: controller.signal });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const text = await response.text();
        if (validate) {
            validate(text);
        }
        return text;
    } catch (error) {
        throw error.name === 'AbortError' ? new Error('timeout') : error;
    } finally {
        clearTimeout(timeoutId);
    }
}

/**
 * Fetches a URL via CORS proxy, hedging across proxies, and returns the response body.
 *
 * Proxies are tried in the order given by proxyOrder(). The first attempt starts at
 * once. If no attempt has produced a valid response PROXY_HEDGE_DELAY_MS after the latest
 * start, the next proxy is started as well, without aborting the ones in flight. If an
 * attempt fails while no other is in flight, the next proxy starts right away. The first
 * valid response wins, and the attempts still in flight are aborted.
 *
 * An attempt fails on a network error, a non-OK status, a body rejected by `validate`,
 * or when it exceeds PROXY_ATTEMPT_TIMEOUT_MS (headers plus body). A failure is recorded
 * in proxyFailures, which puts the proxy behind the others for PROXY_RECOVERY_MS; a
 * success clears the record. An attempt aborted because another proxy won is recorded as
 * neither.
 *
 * @param {string} url - The URL to fetch
 * @param {Object} [options]
 * @param {((text: string) => void)|null} [options.validate] - Called with the body of
 *        each OK response; if it throws, that attempt counts as failed.
 * @param {boolean} [options.updateRanking=true] - Whether the outcome of the attempts
 *        updates proxyFailures. Pass false for upstreams whose own errors would otherwise
 *        be blamed on the proxy.
 * @param {number} [options.maxAttempts] - Try at most this many proxies (default: all)
 * @returns {Promise<string>} The body of the first valid response
 * @throws {Error} If every attempted proxy fails
 */
export function fetchViaProxy(url, {
    validate = null, updateRanking = true, maxAttempts = CORS_PROXIES.length,
} = {}) {
    const queue = proxyOrder().slice(0, maxAttempts);
    const inFlight = new Map();  // proxy -> AbortController
    const errors = [];
    let hedgeTimer = null;
    let settled = false;

    return new Promise((resolve, reject) => {
        function startNext() {
            clearTimeout(hedgeTimer);
            const proxy = queue.shift();
            if (inFlight.size > 0) {
                log(`Proxy ${proxy.name}: starting alongside ${[...inFlight.keys()]
                    .map(p => p.name).join(', ')}`);
            }
            const controller = new AbortController();
            inFlight.set(proxy, controller);
            hedgeTimer = queue.length > 0
                ? setTimeout(startNext, PROXY_HEDGE_DELAY_MS)
                : null;
            fetchThroughProxy(proxy, url, controller, validate)
                .then(text => onSuccess(proxy, text), error => onFailure(proxy, error));
        }

        function onSuccess(proxy, text) {
            if (settled) return;
            settled = true;
            clearTimeout(hedgeTimer);
            inFlight.delete(proxy);
            log(`Proxy ${proxy.name}: success`);
            if (updateRanking) proxyFailures.delete(proxy.name);
            for (const [loser, controller] of inFlight) {
                log(`Proxy ${loser.name}: canceled, ${proxy.name} answered first`);
                controller.abort();
            }
            resolve(text);
        }

        function onFailure(proxy, error) {
            if (settled) return;
            inFlight.delete(proxy);
            warn(`Proxy ${proxy.name}: ${error.message}`);
            errors.push(`${proxy.name}: ${error.message}`);
            if (updateRanking) proxyFailures.set(proxy.name, Date.now());
            if (inFlight.size > 0) return;
            if (queue.length > 0) {
                startNext();
            } else {
                settled = true;
                reject(new Error(`All proxies failed: ${errors.join(', ')}`));
            }
        }

        startNext();
    });
}

// =============================================================================
// CONSTANTS
// =============================================================================

/** Special location that uses geolocation to find nearest station */
export const NEAREST_LOCATION = 'Najbliža';

/** Refresh interval in milliseconds (15 minutes) */
export const REFRESH_INTERVAL = 15 * 60 * 1000;

/** Data older than this shows "staro" instead of the hour (23 hours) */
export const OLD_THRESHOLD_MS = 23 * 60 * 60 * 1000;

/** Type-ahead search buffer timeout (ms) */
export const TYPEAHEAD_TIMEOUT_MS = 2000;

/** Distance (km) at which to warn user about station distance */
export const DISTANCE_WARNING_THRESHOLD = 20;

/** How far (°C) the felt temperature must be below the measured one to be shown */
export const FEELS_LIKE_THRESHOLD = 3;

// =============================================================================
// SHARED STATE
// =============================================================================

/** Cached station data from last fetch */
export let cachedStations = null;

/**
 * Update cached stations.
 * @param {Object<string, StationData>|null} stations
 */
export function setCachedStations(stations) {
    cachedStations = stations;
}

/** Timestamp of last fetch start (for throttling auto-refresh) */
export let lastRefresh = 0;

/**
 * Set last refresh timestamp.
 * @param {number} timestamp
 */
export function setLastRefresh(timestamp) {
    lastRefresh = timestamp;
}

// =============================================================================
// LOCATION STORAGE
// =============================================================================

/** LocalStorage key for selected location (shared across sources) */
const LOCATION_KEY = 'selected-location';

/** Check if user has explicitly chosen a location */
export function hasSelectedLocation() {
    return storageGet(LOCATION_KEY) !== null;
}

/** Get selected location from localStorage */
export function getSelectedLocation() {
    return storageGet(LOCATION_KEY) || NEAREST_LOCATION;
}

/** Save selected location to localStorage */
export function setSelectedLocation(location) {
    storageSet(LOCATION_KEY, location);
    // Clear cached coords; they'll be re-saved on next render
    storageSet(LOCATION_KEY + '-coords', null);
}

/**
 * Save coordinates of the currently displayed station.
 * Used to find the nearest station if the saved station disappears from the data.
 */
export function setSelectedLocationCoords(lat, lon) {
    storageSet(LOCATION_KEY + '-coords', JSON.stringify({ lat, lon }));
}

/**
 * Get saved coordinates of the selected station.
 * @returns {{lat: number, lon: number} | null} null unless both saved values are finite
 *          numbers
 */
export function getSelectedLocationCoords() {
    const raw = storageGet(LOCATION_KEY + '-coords');
    if (!raw) return null;
    try {
        const { lat, lon } = JSON.parse(raw);
        if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
    } catch { /* ignore */ }
    return null;
}

// =============================================================================
// RECENT STATIONS
// =============================================================================

/** Most stations kept in a source's list of recent stations */
const MAX_RECENT_STATIONS = 4;

/** LocalStorage key prefix for the recent stations; the source name follows it */
const RECENT_STATIONS_KEY = 'recent-stations-';

/**
 * Get the stations the user chose most recently in a source, most recent first. Station
 * names differ between the sources, so each source has its own list. A station missing
 * from the current data stays in the list, so that it returns when the station does.
 * @param {'dhmz' | 'pljusak'} [source=DATA_SOURCE]
 * @returns {string[]}
 */
export function getRecentStations(source = DATA_SOURCE) {
    try {
        const list = JSON.parse(storageGet(RECENT_STATIONS_KEY + source));
        if (Array.isArray(list)) return list.filter(name => typeof name === 'string');
    } catch { /* ignore */ }
    return [];
}

/**
 * Record a station the user chose, making it the most recent one of its source. Beyond
 * MAX_RECENT_STATIONS, the station chosen longest ago is dropped. "Najbliža" is not a
 * station and is never recorded.
 * @param {string} name - Station name or NEAREST_LOCATION
 * @param {'dhmz' | 'pljusak'} [source=DATA_SOURCE]
 */
export function addRecentStation(name, source = DATA_SOURCE) {
    if (name === NEAREST_LOCATION) return;
    const list = [name, ...getRecentStations(source).filter(n => n !== name)];
    storageSet(RECENT_STATIONS_KEY + source,
        JSON.stringify(list.slice(0, MAX_RECENT_STATIONS)));
}

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

/**
 * @typedef {Object} StationData
 * @property {string} name - Station name
 * @property {number} lat - Latitude
 * @property {number} lon - Longitude
 * @property {number} temperature - Temperature in °C
 * @property {number|null} humidity - Relative humidity %
 * @property {number|null} pressure - Atmospheric pressure in hPa
 * @property {number|null} pressureTrend - Pressure tendency (+/- value)
 * @property {string|null} windDirection - Wind direction
 * @property {number|null} windSpeed - Wind speed in m/s
 * @property {string|null} condition - Weather condition description, or null if the
 *           source supplies none (always null for pljusak.com)
 * @property {Date|null} measurementTime - When the measurement was taken
 *
 * The rest are only supplied by pljusak.com, and each is null where the station does not
 * report it. They feed the generated condition text.
 * @property {number|null} [elevation] - Elevation in m
 * @property {number|null} [tempTrend] - Temperature trend in °C per hour
 * @property {number|null} [tempChange24h] - Temperature change from 24 hours ago in °C
 * @property {number|null} [tempMax] - Highest temperature today in °C
 * @property {number|null} [tempMin] - Lowest temperature today in °C
 * @property {number|null} [gustMax] - Strongest wind gust today in m/s
 * @property {number|null} [uv] - UV index
 * @property {number|null} [rain1h] - Precipitation in the last hour in mm
 * @property {number|null} [rain6h] - Precipitation in the last 6 hours in mm
 * @property {number|null} [rainDay] - Precipitation today in mm
 */
