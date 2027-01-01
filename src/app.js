/**
 * Weather Widget - Main Entry Point
 *
 * Wires together all modules and handles initialization.
 */

// Must stay the first import: installs the global error handlers before any other module
// runs.
import { setErrorRenderer, weatherOnScreen } from './safety-net.js';
import {
    DATA_SOURCE, DATA_SOURCES, fetchViaProxy, cachedStations, setCachedStations,
    setLastRefresh, lastRefresh, REFRESH_INTERVAL
} from './config.js';
import { log, warn, error } from './log.js';
import './parsers.js';  // Side-effect: registers parsers
import { Geolocation } from './geo.js';
import { LocationPicker, SourceSwitcher, OverlayHistory, hideToast, showToast } from './ui.js';
import { renderSelectedStation, renderError } from './render.js';
import { StationMap } from './map.js';

setErrorRenderer(renderError);

// =============================================================================
// RENDERING
// =============================================================================

/**
 * Renders the selected station, handling a failure of the render itself. If weather is
 * on screen, it stays and a toast reports the failure; otherwise the error screen is
 * shown. Every render goes through here, so a failing render never becomes an unhandled
 * rejection.
 * @param {boolean} [forceRender=false] - Passed to renderSelectedStation()
 * @returns {Promise<void>} Resolves when the render has finished or failed
 */
async function renderSafely(forceRender = false) {
    try {
        await renderSelectedStation(forceRender);
    } catch (e) {
        error('Render failed:', e);
        if (weatherOnScreen()) {
            showToast('Prikaz nije uspio');
        } else {
            renderError('Prikaz podataka nije uspio');
        }
    }
}

// =============================================================================
// DATA FETCHING
// =============================================================================

/**
 * Loads in flight, by source name -> promise of the parsed stations. A source has at
 * most one load at a time: a refresh of the current source and a switch to the other
 * source may run in parallel, and a switch to a source whose load is already running
 * shares that load.
 * @type {Map<string, Promise<Object<string, StationData>>>}
 */
const loads = new Map();

/**
 * Shows refresh activity for loads whose result will be shown: a refresh of the
 * current source, or the load of the source the user is switching to. A load the user
 * has abandoned by switching back does not count.
 */
function updateRefreshing() {
    const pending = SourceSwitcher.pendingSource;
    const busy = loads.has(DATA_SOURCE) || (pending !== null && loads.has(pending));
    document.getElementById('widget').classList.toggle('refreshing', busy);
}

/**
 * Fetches and parses the data of a source via CORS proxy, without touching the display
 * or the shared state. Concurrent calls for the same source share one fetch.
 * @param {'dhmz' | 'pljusak'} source
 * @returns {Promise<Object<string, StationData>>}
 */
function loadStations(source) {
    let load = loads.get(source);
    if (load) return load;

    const config = DATA_SOURCES[source];
    setLastRefresh(Date.now());
    log(`Fetching from ${source}...`);
    const cacheBuster = `?_=${Date.now()}`;
    load = fetchViaProxy(config.url + cacheBuster, { validate: config.parser.validate })
        .then(text => config.parser.parse(text))
        .finally(() => {
            loads.delete(source);
            updateRefreshing();
        });
    loads.set(source, load);
    updateRefreshing();
    return load;
}

/**
 * Refreshes the data of the current source and updates the display.
 *
 * If a load of the current source is already running, does nothing. If the source
 * changes while the load is running (a switch completes first), the result is
 * discarded. On failure, the data on screen stays and a toast is shown; only when no
 * data has been loaded yet is the error screen shown instead.
 *
 * Switching sources does not go through here; see SourceSwitcher.toggle().
 * @param {Object} [options={}]
 * @param {boolean} [options.forceRender=false] - If true, render even if data unchanged.
 *        Used for user-initiated refreshes to regenerate condition descriptions.
 */
async function fetchWeatherData({ forceRender = false } = {}) {
    if (loads.has(DATA_SOURCE)) {
        return;
    }
    const source = DATA_SOURCE;

    let stations;
    try {
        stations = await loadStations(source);
    } catch (e) {
        warn('Fetch error:', e.message);
        // Don't show errors for results that would have been discarded anyway
        if (source !== DATA_SOURCE) return;
        // If we have cached data, show toast and keep displaying old data
        if (cachedStations) {
            showToast('Učitavanje nije uspjelo');
        } else {
            renderError('Učitavanje podataka nije uspjelo');
        }
        return;
    }

    // If the user switched sources while we were fetching, drop the stale response; it
    // belongs to a source that is no longer displayed.
    if (source !== DATA_SOURCE) {
        log(`Source changed during fetch (${source} -> ${DATA_SOURCE}), discarding`);
        return;
    }

    setCachedStations(stations);

    const collator = new Intl.Collator('hr');
    const stationNames = Object.keys(cachedStations).sort(collator.compare);
    log(`Loaded ${stationNames.length} stations from ${source}`);

    // Clear any previous error toast on successful fetch
    hideToast();

    LocationPicker.populate(stationNames);
    Geolocation.request();
    // Not awaited: the render may wait for Open-Meteo, and renderSafely() handles its
    // failures itself.
    renderSafely(forceRender);
}

// =============================================================================
// MODULE WIRING
// =============================================================================

// Wire Geolocation callbacks
Geolocation.onUpdate = () => LocationPicker.updateDetectedLabel();
Geolocation.onRender = renderSafely;

// Wire LocationPicker callbacks
LocationPicker.onSelect = renderSafely;
LocationPicker.getStationMap = () => StationMap;

// Wire SourceSwitcher callbacks
SourceSwitcher.onLoad = loadStations;
SourceSwitcher.onPendingChange = updateRefreshing;
SourceSwitcher.onRender = renderSafely;

// =============================================================================
// INITIALIZATION
// =============================================================================

// Initialize UI components
LocationPicker.init();
SourceSwitcher.init();
StationMap.init();

// Initial data fetch
fetchWeatherData();

// Auto-refresh on interval while the page is visible. A hidden page is not refreshed;
// the handlers below refresh it when it is shown again.
setInterval(() => {
    if (document.visibilityState !== 'hidden') fetchWeatherData();
}, REFRESH_INTERVAL);

// Auto-refresh when returning to the app (mobile PWA)
// Multiple events for reliability; throttled via lastRefresh, set whenever a load starts
function refreshIfStale() {
    if (Date.now() - lastRefresh > 60000) {
        fetchWeatherData();
        return true;
    }
    return false;
}
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshIfStale();
});
window.addEventListener('pageshow', refreshIfStale);
window.addEventListener('focus', refreshIfStale);

// Register service worker
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js')
        .catch(err => error('SW registration failed:', err.message));
}

// Tap on conditions to refresh (always fetches, no throttle)
document.getElementById('refresh').addEventListener('click', () => {
    fetchWeatherData({ forceRender: true });
});

// Toast dismiss button
document.getElementById('toast-dismiss').addEventListener('click', hideToast);

// build.js stamps the running bundle so the ID is available even when offline.
document.getElementById('about-trigger')?.addEventListener('click', () => {
    document.getElementById('build-id').textContent = '__BUILD_ID__';
    document.getElementById('about').showModal();
});

// =============================================================================
// HISTORY MANAGEMENT (Android Back Button)
// =============================================================================

/**
 * On Android PWAs, the back button triggers a popstate event. We use the
 * History API to intercept this and close modals/dropdowns instead of
 * exiting the app.
 *
 * How it works:
 * - open()/openModal() push a history state (via OverlayHistory.push())
 * - close()/closeModal() pop history by default (popHistory=true), which
 *   calls history.back() via OverlayHistory.pop()
 * - The popstate handler ignores the popstates caused by those pops, since
 *   the overlay is already closed and another one may have been opened
 *   before the popstate arrived. Any other popstate comes from the back
 *   button, and the handler closes whatever is open (with popHistory=false
 *   since the browser already popped the state)
 *
 * Special case - dropdown -> map transition (LocationPicker.openMap(), called from the
 * dropdown's "Izaberi na karti..." entry, or from the map button while the dropdown
 * is open):
 * - close(false) skips history.back() to avoid triggering popstate
 * - openModal(true) uses replaceState instead of pushState
 * - This keeps a single history entry, so back closes the map cleanly
 *
 * OverlayHistory in ui.js documents how an overlay opened while a pop is
 * still pending gets its history entry.
 *
 * Source in the URL:
 * - A source switch updates the `source` URL parameter of the current entry
 *   only, which is an overlay's entry if one is open (or one whose pop is
 *   still pending)
 * - So every popstate first brings the URL of the entry it lands on up to
 *   date (SourceSwitcher.updateUrlOnPopstate()), before the deferred entries,
 *   which copy that URL, are pushed
 */
window.addEventListener('popstate', () => {
    SourceSwitcher.updateUrlOnPopstate();
    if (OverlayHistory.consumePopstate()) return;
    if (StationMap.isOpen()) {
        StationMap.closeModal(false);
    } else if (LocationPicker.isOpen()) {
        LocationPicker.close(false);
    }
});
