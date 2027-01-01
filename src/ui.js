/**
 * Weather Widget - UI Components
 *
 * Location picker dropdown, source switcher, and toast notifications.
 */

import {
    DATA_SOURCES, DATA_SOURCE, DEFAULT_SOURCE, setDataSource, saveSource,
    NEAREST_LOCATION, TYPEAHEAD_TIMEOUT_MS, cachedStations, setCachedStations,
    getSelectedLocation, setSelectedLocation, getRecentStations, addRecentStation
} from './config.js';
import { Geolocation, findNearestStation } from './geo.js';
import { log, warn } from './log.js';

// =============================================================================
// DOM HELPERS
// =============================================================================

/** Show an element by id */
export function show(id) {
    document.getElementById(id).hidden = false;
}

/** Hide an element by id */
export function hide(id) {
    document.getElementById(id).hidden = true;
}

/** Set text content of an element by id */
export function setText(id, text) {
    document.getElementById(id).textContent = text;
}

// =============================================================================
// TEMPERATURE SCALE
// =============================================================================

/**
 * The widget background and station dots use a fixed temperature scale so that a color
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
 * CSS color for a temperature on the station map and in the widget background.
 * @param {number} t - Temperature in °C
 * @returns {string} e.g. "color-mix(in oklab, var(--temp-warm) 25%, var(--temp-mild))"
 */
export function temperatureColor(t) {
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
// TOAST NOTIFICATIONS
// =============================================================================

/** Timer for auto-hiding toast */
let toastTimeout = null;

/**
 * Shows a toast notification with the given message.
 * Auto-hides after 5 seconds, or can be manually dismissed.
 * @param {string} message
 */
export function showToast(message) {
    // Clear any existing timeout
    if (toastTimeout) {
        clearTimeout(toastTimeout);
    }
    setText('toast-message', message);
    show('toast');
    toastTimeout = setTimeout(hideToast, 5000);
}

/** Hides the toast notification */
export function hideToast() {
    hide('toast');
    if (toastTimeout) {
        clearTimeout(toastTimeout);
        toastTimeout = null;
    }
}

// =============================================================================
// SPECIAL VALUES
// =============================================================================

/** Special value for "show map" option in dropdown */
const SHOW_MAP_OPTION = '__show_map__';

// =============================================================================
// OVERLAY HISTORY
// =============================================================================

/**
 * OverlayHistory - History entries of the dropdown and the map modal, so that the
 * Android back button closes them instead of leaving the app (see HISTORY MANAGEMENT in
 * app.js).
 *
 * Closing an overlay from the UI pops its entry with history.back(), whose popstate
 * arrives asynchronously. If an overlay is opened before that popstate arrives, the
 * popstate must not close it, and it cannot simply push its entry either: Chromium
 * then lands the pending back on the entry before the closed overlay's, so the new
 * overlay is left without an entry. So while a back is pending:
 * - push() defers the new entry until all pending popstates have arrived
 * - pop() drops the most recent deferred entry if there is one, like history.back()
 *   would drop the most recent real entry
 * - consumePopstate() recognizes the popstate as ours, so the popstate handler ignores it
 */
export const OverlayHistory = {
    /** Number of history.back() calls whose popstate has not arrived yet */
    pendingBacks: 0,
    /** States of the entries to push once the pending backs are done, oldest first */
    deferred: [],

    /**
     * Add a history entry for an overlay that was just opened.
     * @param {Object} state - History state of the entry
     * @param {boolean} [replace=false] - Replace the current entry instead of pushing
     *        one. Used when one overlay takes over the entry of another.
     */
    push(state, replace = false) {
        if (this.pendingBacks > 0) {
            if (replace && this.deferred.length > 0) {
                this.deferred[this.deferred.length - 1] = state;
            } else {
                this.deferred.push(state);
            }
        } else if (replace) {
            history.replaceState(state, '');
        } else {
            history.pushState(state, '');
        }
    },

    /** Remove the history entry of an overlay that was just closed from the UI. */
    pop() {
        if (this.deferred.length > 0) {
            this.deferred.pop();
        } else {
            this.pendingBacks++;
            history.back();
        }
    },

    /**
     * Called first by the popstate handler.
     * @returns {boolean} True if the popstate was caused by pop() rather than the back
     *          button; the overlay it belongs to is already closed.
     */
    consumePopstate() {
        if (this.pendingBacks === 0) return false;
        this.pendingBacks--;
        if (this.pendingBacks === 0) {
            for (const state of this.deferred) history.pushState(state, '');
            this.deferred = [];
        }
        return true;
    },
};

// =============================================================================
// LOCATION PICKER
// =============================================================================

/**
 * LocationPicker - Handles the station selection dropdown.
 *
 * The dropdown lists, from the top:
 * - "Najbliža", the station nearest to the user
 * - "Izaberi na karti...", which opens the map
 * - the recent stations: those the user chose most recently in the current source (see
 *   getRecentStations()), in alphabetical order, leaving out any missing from the current
 *   data. The section has no heading and is absent when there are none.
 * - all stations, in alphabetical order, the recent ones included
 * A thin rule follows the map entry and the recent stations. A station listed twice has
 * the check mark in both places when selected.
 *
 * A station becomes recent when the user chooses it here or on the map (both go through
 * select()), and when a source switch maps the selection to it (SourceSwitcher.commit()).
 */
export const LocationPicker = {
    // --- State ---
    /** Station names the dropdown was last populated with */
    stationNames: null,
    /** Type-ahead search buffer */
    searchBuffer: '',
    /** Timer for clearing search buffer */
    searchTimeout: null,

    // --- Callbacks (set by app.js) ---
    onSelect: null,
    getStationMap: null,

    // --- DOM Helpers ---
    getDropdown() {
        return document.getElementById('location-dropdown');
    },

    getOptions() {
        return [...this.getDropdown().querySelectorAll('.location-option')];
    },

    // --- Dropdown State ---
    isOpen() {
        return !this.getDropdown().hidden;
    },

    open() {
        this.getDropdown().hidden = false;
        document.getElementById('location-trigger').setAttribute('aria-expanded', 'true');
        // Push state so Android back button closes dropdown instead of exiting app
        OverlayHistory.push({ dropdown: true });
        // Scroll selected station into view. A recent station is near the top, so the
        // list is shown from the top, with the entries above it in view.
        const selected = this.getDropdown().querySelector('.location-option.selected');
        if (selected?.classList.contains('recent-option')) {
            this.getDropdown().scrollTop = 0;
        } else if (selected) {
            selected.scrollIntoView({ block: 'nearest' });
        }
    },

    /**
     * Close the dropdown.
     * @param {boolean} [popHistory=true] - Whether to pop the history state.
     *        Set to false when closing in response to popstate (back button).
     */
    close(popHistory = true) {
        if (!this.isOpen()) return;
        this.getDropdown().hidden = true;
        document.getElementById('location-trigger').setAttribute('aria-expanded', 'false');
        if (popHistory) OverlayHistory.pop();
    },

    toggle() {
        if (this.isOpen()) {
            this.close();
        } else {
            this.open();
        }
    },

    /**
     * Open the map modal. If the dropdown is open, it is closed and the map takes over
     * its history entry instead of pushing another, so that only the map is open and
     * back closes it with nothing left open.
     */
    openMap() {
        if (!this.getStationMap) return;
        const fromDropdown = this.isOpen();
        this.close(false);
        this.getStationMap().openModal(fromDropdown);
    },

    // --- Option Management ---
    /**
     * Populate dropdown with station options.
     * @param {string[]} stationNames - Sorted list of station names
     */
    populate(stationNames) {
        this.stationNames = stationNames;
        const dropdown = this.getDropdown();
        const currentValue = getSelectedLocation();
        const self = this;
        const collator = new Intl.Collator('hr');

        // Build entry list, inserting grayed-out entry for selected station
        // if it's not in the current source's station list (e.g. came from other source)
        const entries = stationNames.map(name => ({
            name, label: name, clickable: true, selected: name === currentValue,
        }));
        if (currentValue !== NEAREST_LOCATION && !stationNames.includes(currentValue)) {
            // Insert at correct alphabetical position
            let lo = 0, hi = entries.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (collator.compare(entries[mid].name, currentValue) < 0) lo = mid + 1;
                else hi = mid;
            }
            entries.splice(lo, 0, {
                name: currentValue,
                label: currentValue,
                clickable: false,
                selected: true,
            });
        }

        dropdown.innerHTML = '';

        // Add "Najbliža" first
        const nearestOpt = document.createElement('div');
        nearestOpt.className = 'location-option' + (NEAREST_LOCATION === currentValue ? ' selected' : '');
        nearestOpt.setAttribute('role', 'option');
        nearestOpt.dataset.value = NEAREST_LOCATION;
        nearestOpt.textContent = this.getLabel(NEAREST_LOCATION);
        nearestOpt.addEventListener('click', () => self.select(NEAREST_LOCATION));
        dropdown.appendChild(nearestOpt);

        // Add "Show map" option second
        const mapOpt = document.createElement('div');
        mapOpt.className = 'location-option map-option';
        mapOpt.setAttribute('role', 'option');
        mapOpt.dataset.value = SHOW_MAP_OPTION;
        mapOpt.textContent = 'Izaberi na karti...';
        mapOpt.addEventListener('click', () => self.openMap());
        dropdown.appendChild(mapOpt);

        const addOption = (entry, extraClass = '') => {
            const opt = document.createElement('div');
            let cls = 'location-option' + extraClass;
            if (entry.selected) cls += ' selected';
            if (!entry.clickable) cls += ' unavailable';
            opt.className = cls;
            opt.setAttribute('role', 'option');
            opt.dataset.value = entry.name;
            opt.textContent = entry.label;
            if (entry.clickable) {
                opt.addEventListener('click', () => self.select(entry.name));
            }
            dropdown.appendChild(opt);
        };

        // Add the recent stations that are in the current data, followed by a rule
        const recent = getRecentStations()
            .filter(name => stationNames.includes(name))
            .sort(collator.compare);
        recent.forEach(name => addOption(
            { name, label: name, clickable: true, selected: name === currentValue },
            ' recent-option'));
        if (recent.length > 0) {
            const rule = document.createElement('div');
            rule.className = 'location-separator';
            rule.setAttribute('role', 'separator');
            dropdown.appendChild(rule);
        }

        // Add all station options (including unavailable entries)
        entries.forEach(entry => addOption(entry));
    },

    /**
     * Get display label for an option.
     * @param {string} location
     * @returns {string}
     */
    getLabel(location) {
        if (location === NEAREST_LOCATION) {
            if (Geolocation.hasCoords() && cachedStations) {
                const nearest = findNearestStation(cachedStations, Geolocation.coords.lat, Geolocation.coords.lon);
                if (nearest) return `${NEAREST_LOCATION} (${nearest.name})`;
            }
            if (Geolocation.status === 'denied') return `${NEAREST_LOCATION} (lokacija onemogućena)`;
            if (Geolocation.status === 'unavailable') return `${NEAREST_LOCATION} (lokacija nedostupna)`;
            return NEAREST_LOCATION;
        }
        return location;
    },

    /** Update the "Najbliža" option text after geolocation resolves */
    updateDetectedLabel() {
        const opt = this.getDropdown().querySelector(`[data-value="${NEAREST_LOCATION}"]`);
        if (opt) {
            opt.textContent = this.getLabel(NEAREST_LOCATION);
        }
    },

    /** Update visual selection state in dropdown */
    updateSelection(value) {
        this.getOptions().forEach(opt => {
            opt.classList.toggle('selected', opt.dataset.value === value);
        });
    },

    /**
     * Handle a choice made in the dropdown or on the map.
     * @param {string} value - Station name or NEAREST_LOCATION
     */
    select(value) {
        setSelectedLocation(value);
        addRecentStation(value);
        this.close();
        // Rebuild the list so that the recent stations include this one
        if (this.stationNames) {
            this.populate(this.stationNames);
        } else {
            this.updateSelection(value);
        }

        // If selecting "Najbliža" without coords, retry geolocation
        // (user may have just enabled permissions in settings)
        if (value === NEAREST_LOCATION && !Geolocation.hasCoords()) {
            Geolocation.retry();
        }

        if (this.onSelect) {
            this.onSelect();
        }
    },

    // --- Keyboard Navigation ---
    /** Focus an option by index */
    focusOption(index) {
        const options = this.getOptions();
        options.forEach((opt, i) => {
            opt.classList.toggle('focused', i === index);
        });
        if (index >= 0 && options[index]) {
            options[index].scrollIntoView({ block: 'nearest' });
        }
    },

    /** Get currently focused option index */
    getFocusedIndex() {
        return this.getOptions().findIndex(opt => opt.classList.contains('focused'));
    },

    /** Handle keyboard events */
    handleKeydown(e) {
        if (!this.isOpen()) return;

        const options = this.getOptions();
        const currentIndex = this.getFocusedIndex();

        switch (e.key) {
            case 'Escape':
                this.close();
                document.activeElement?.blur();
                e.preventDefault();
                break;

            case 'ArrowDown':
                e.preventDefault();
                this.focusOption(currentIndex < options.length - 1 ? currentIndex + 1 : 0);
                break;

            case 'ArrowUp':
                e.preventDefault();
                this.focusOption(currentIndex > 0 ? currentIndex - 1 : options.length - 1);
                break;

            case 'Enter':
                e.preventDefault();
                // An unavailable entry can be focused with the arrow keys and type-ahead,
                // so the user can see where the saved station sits, but like a click,
                // Enter does nothing on it.
                if (currentIndex >= 0 &&
                    !options[currentIndex].classList.contains('unavailable')) {
                    const value = options[currentIndex].dataset.value;
                    if (value === SHOW_MAP_OPTION) {
                        this.openMap();
                    } else {
                        this.select(value);
                    }
                }
                break;

            default:
                // Type-ahead search
                if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    this.searchBuffer += e.key.toLowerCase();
                    clearTimeout(this.searchTimeout);
                    this.searchTimeout = setTimeout(() => { this.searchBuffer = ''; }, TYPEAHEAD_TIMEOUT_MS);

                    const match = options.findIndex(opt =>
                        opt.textContent.toLowerCase().startsWith(this.searchBuffer)
                    );
                    if (match >= 0) {
                        this.focusOption(match);
                    }
                }
                break;
        }
    },

    // --- Initialization ---
    init() {
        const self = this;

        // Map trigger opens the map modal
        document.getElementById('map-trigger').addEventListener('click', (e) => {
            e.stopPropagation();
            e.currentTarget.blur();
            self.openMap();
        });

        for (const id of ['location-trigger', 'error-location']) {
            document.getElementById(id).addEventListener('click', (e) => {
                e.stopPropagation();
                self.toggle();
            });
        }

        // Cancel button opens dropdown for manual selection. Propagation is stopped so
        // the outside-click handler below doesn't close the dropdown in the same click.
        document.getElementById('status-cancel').addEventListener('click', (e) => {
            e.stopPropagation();
            Geolocation.cancelledByUser = true;
            hide('status');
            self.open();
        });

        // Close when clicking outside
        document.addEventListener('click', (e) => {
            if (!e.target.closest('.location-dropdown')) {
                self.close();
            }
        });

        // Keyboard navigation
        document.addEventListener('keydown', (e) => self.handleKeydown(e));

    }
};

// =============================================================================
// SOURCE SWITCHER
// =============================================================================

/**
 * SourceSwitcher - Handles toggling between data sources (DHMZ/pljusak).
 *
 * A switch is committed only once the new source's data has loaded:
 * 1. Toggling records the other source as `pendingSource` and shows its label on the
 *    buttons, while the current source's data stays on screen.
 * 2. When the load succeeds, the new source becomes current: its data replaces the old,
 *    the choice is saved and reflected in the URL, the selection is mapped to the new
 *    source (see below), and the station is rendered.
 * 3. When the load fails, nothing changes: the label returns to the current source and a
 *    toast tells the user. Nothing about the failed source is saved.
 * 4. Toggling again while a switch is loading cancels it: the label returns to the
 *    current source and the result of that load is ignored when it arrives. Toggling once
 *    more starts the switch again, sharing the load if it is still running.
 *
 * Refreshes of the current source may run during a switch. A refresh that completes
 * first updates the old data as usual; one that completes after the switch is discarded
 * (see fetchWeatherData() in app.js).
 *
 * When switching sources, finds the nearest station in the new source:
 * - If "Najbliža" was selected: uses user's GPS to find nearest
 * - Otherwise: uses old station's coordinates to find nearest in new source, which also
 *   becomes a recent station of the new source, so the place stays one tap away there
 */
export const SourceSwitcher = {
    // --- Callbacks (set by app.js) ---
    /**
     * Loads and parses a source's data without changing any state:
     * (source) => Promise<Object<string, StationData>>
     */
    onLoad: null,
    /** Called whenever `pendingSource` changes */
    onPendingChange: null,
    /** Renders the selected station from cachedStations */
    onRender: null,

    // --- State ---
    /** Source the user is switching to whose data is still loading, or null */
    pendingSource: null,
    /** Whether a switch has been committed, so the URL names the current source */
    switched: false,

    /** Update button labels to show the pending source, else the current one */
    updateLabel() {
        const label = DATA_SOURCES[this.pendingSource ?? DATA_SOURCE].label;
        const btn = document.getElementById('source-label');
        if (btn) btn.textContent = label;
        const mapBtn = document.getElementById('map-source');
        if (mapBtn) mapBtn.textContent = label;
    },

    /**
     * Set the pending source and update the labels.
     * @param {'dhmz' | 'pljusak' | null} source
     */
    setPending(source) {
        this.pendingSource = source;
        this.updateLabel();
        if (this.onPendingChange) this.onPendingChange();
    },

    /**
     * Update URL to reflect current source (without page reload). The `source` parameter
     * is omitted for the default source, so the URL without it means the same thing on a
     * device with no saved preference.
     *
     * Only the current history entry is changed, keeping its state. While the dropdown
     * or the map is open, that is the overlay's entry, and the entry below it keeps its
     * old URL; see updateUrlOnPopstate().
     */
    updateUrl() {
        const url = new URL(window.location.href);
        if (DATA_SOURCE === DEFAULT_SOURCE) {
            url.searchParams.delete('source');
        } else {
            url.searchParams.set('source', DATA_SOURCE);
        }
        if (url.href === window.location.href) return;
        history.replaceState(history.state, '', url);
    },

    /**
     * Called by the popstate handler for every popstate, before anything else. Once a
     * switch has been committed, brings the URL of the entry just landed on up to date,
     * since a switch made while an overlay was open (or while the back that closes it
     * was still pending) updated only the overlay's entry. Without this, closing the
     * overlay would bring back the old `source` parameter, which on the next start
     * overrides the saved choice. Before any switch, the URL is left as it was opened.
     */
    updateUrlOnPopstate() {
        if (this.switched) this.updateUrl();
    },

    /**
     * Toggle to the other source, or cancel a switch that is still loading. Resolves
     * once the switch is committed, has failed, or has been superseded.
     */
    async toggle() {
        const shown = this.pendingSource ?? DATA_SOURCE;
        const target = shown === 'dhmz' ? 'pljusak' : 'dhmz';
        if (target === DATA_SOURCE) {
            // A switch away from the current source is loading; abandon it
            this.setPending(null);
            return;
        }

        this.setPending(target);
        let stations;
        try {
            stations = await this.onLoad(target);
        } catch (e) {
            warn(`Switch to ${target} failed:`, e.message);
            if (this.pendingSource !== target) return;
            this.setPending(null);
            showToast(`Učitavanje izvora ${DATA_SOURCES[target].label} nije uspjelo`);
            return;
        }
        // Canceled meanwhile, or committed by another toggle sharing the same load
        if (this.pendingSource !== target) return;
        this.commit(target, stations);
    },

    /**
     * Make a loaded source current and show the station that corresponds to the
     * selection in the old source.
     * @param {'dhmz' | 'pljusak'} source
     * @param {Object<string, StationData>} stations - The source's parsed data
     */
    commit(source, stations) {
        // Capture old station info before switching
        const oldLocation = getSelectedLocation();
        const oldStation = cachedStations?.[oldLocation] ?? null;
        const wasNearest = oldLocation === NEAREST_LOCATION;

        setDataSource(source);
        setCachedStations(stations);
        saveSource(source);
        this.setPending(null);
        this.switched = true;
        this.updateUrl();
        hideToast();

        // Map to nearest station in new source
        let newLocation = oldLocation;
        if (wasNearest) {
            // "Najbliža" was selected - keep it (nearest logic uses GPS automatically)
            newLocation = NEAREST_LOCATION;
        } else if (oldStation && isFinite(oldStation.lat) && isFinite(oldStation.lon)) {
            // Find station nearest to old station's coordinates
            const nearest = findNearestStation(cachedStations, oldStation.lat, oldStation.lon);
            if (nearest) {
                newLocation = nearest.name;
                addRecentStation(newLocation);
            }
        }
        if (newLocation !== oldLocation) {
            setSelectedLocation(newLocation);
        }

        const stationNames = Object.keys(cachedStations).sort(new Intl.Collator('hr').compare);
        log(`Switched to ${source}, ${stationNames.length} stations`);
        LocationPicker.populate(stationNames);
        Geolocation.request();

        if (this.onRender) {
            this.onRender();
        }
    },

    init() {
        const self = this;
        const btn = document.getElementById('source-trigger');

        if (btn) {
            this.updateLabel();
            btn.addEventListener('click', () => self.toggle());
        }
    }
};
