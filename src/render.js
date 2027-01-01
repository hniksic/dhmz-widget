/**
 * Weather Widget - Rendering Functions
 *
 * Functions for rendering weather data, errors, and status messages.
 */

import {
    getSourceConfig, cachedStations, OLD_THRESHOLD_MS,
    DISTANCE_WARNING_THRESHOLD, FEELS_LIKE_THRESHOLD, NEAREST_LOCATION, DATA_SOURCE,
    getSelectedLocation, setSelectedLocation,
    getSelectedLocationCoords, setSelectedLocationCoords
} from './config.js';
import { log, warn } from './log.js';
import {
    Geolocation, getStationForLocation, findNearestStation, getYrnoForecastUrl,
    getYrnoRetryFallbackUrl
} from './geo.js';
import { hide, show, setText, LocationPicker, temperatureColor } from './ui.js';
import { fetchCurrentWeather } from './current-weather.js';
import { generateWeatherDescription, feelsLike } from './nlg.js';

/** Counter to track render operations for race condition prevention */
let renderGeneration = 0;

/**
 * Key data fields from last render, for detecting unchanged data. Null while an error or
 * status message covers the weather, so that the next render is never skipped as
 * redundant.
 */
let lastRenderedData = null;

/**
 * Source and name of the station whose condition text is in #condition, as
 * "source:name", or null while #condition holds its initial placeholder. Lets a
 * re-render of the same station keep the previous text until the new one is ready.
 */
let conditionShownFor = null;

/** #condition before any text is shown: a non-breaking space, as in index.html */
const CONDITION_PLACEHOLDER = '\u00a0';

/**
 * Forgets the last rendered station. Called when an error or status message replaces
 * or covers the weather, so the next render of any station is not skipped as unchanged.
 * Also invalidates a render still waiting for asynchronous results, so that it does not
 * write to the weather display behind the message.
 */
function forgetRenderedStation() {
    lastRenderedData = null;
    renderGeneration++;
}

/**
 * Checks if station data is unchanged from last render.
 * Compares key fields that would indicate new measurements.
 */
function isDataUnchanged(station) {
    if (!lastRenderedData) return false;
    return lastRenderedData.name === station.name &&
           lastRenderedData.temperature === station.temperature &&
           lastRenderedData.humidity === station.humidity &&
           lastRenderedData.pressure === station.pressure &&
           lastRenderedData.windSpeed === station.windSpeed &&
           lastRenderedData.measurementTime?.getTime() === station.measurementTime?.getTime();
}

// =============================================================================
// STATION NAME PARSING
// =============================================================================

/**
 * Parses station name into display components.
 * For city stations (e.g., "Zagreb-Grič" or "Zagreb, Podsused"), returns city as title
 * and location as subtitle. Separator depends on data source.
 * For other stations, returns full name as title with no subtitle.
 * @param {string} name - Station name
 * @returns {{title: string, subtitle: string|null}}
 */
function parseStationName(name) {
    const config = getSourceConfig();
    const separator = config.nameSeparator;
    const sepIndex = name.indexOf(separator);
    if (sepIndex > 0) {
        const prefix = name.substring(0, sepIndex);
        // If cityPrefixes is null, always split; otherwise check whitelist
        if (config.cityPrefixes === null || config.cityPrefixes.includes(prefix)) {
            return {
                title: prefix,
                subtitle: name.substring(sepIndex + separator.length)
            };
        }
    }
    return { title: name, subtitle: null };
}

// =============================================================================
// TIME FORMATTING
// =============================================================================

/**
 * Formats measurement time for display and checks if data is stale, using the current
 * source's stale threshold.
 * @param {Date|null} measurementTime
 * @returns {{formattedTime: string, isStale: boolean}}
 */
function formatMeasurementTime(measurementTime) {
    if (!measurementTime) {
        return { formattedTime: '', isStale: false };
    }

    const ageMs = Date.now() - measurementTime;
    const config = getSourceConfig();

    // Use source-specific time formatting, or "staro" if too old
    const formattedTime = ageMs > OLD_THRESHOLD_MS
        ? 'staro'
        : config.parser.formatTime(measurementTime);

    return {
        formattedTime,
        isStale: ageMs > config.staleThresholdMs
    };
}

/**
 * Displays the measurement time, with the stale color if needed. Called on every render,
 * and also when a render is skipped because the data is unchanged, since the label
 * depends on the data's age as well as on the data.
 * @param {Date|null} measurementTime
 */
function renderMeasurementTime(measurementTime) {
    const { formattedTime, isStale } = formatMeasurementTime(measurementTime);
    const timeEl = document.getElementById('time');

    timeEl.textContent = formattedTime;
    timeEl.classList.toggle('stale', isStale);
    timeEl.classList.toggle('has-time', !!formattedTime && formattedTime !== 'staro');
    timeEl.hidden = !formattedTime;
}

/**
 * Displays the distance warning if the station is far away. Called on every render, and
 * also when a render is skipped because the data is unchanged, since the distance
 * depends on the user's position as well as on the data.
 * @param {number|null} distance - Distance to station in km (only for "nearest" mode)
 */
function renderDistanceWarning(distance) {
    const distanceWarning = document.getElementById('distance-warning');
    if (distance !== null && distance > DISTANCE_WARNING_THRESHOLD) {
        setText('distance-value', Math.round(distance));
        distanceWarning.hidden = false;
    } else {
        distanceWarning.hidden = true;
    }
}

// =============================================================================
// RENDERING FUNCTIONS
// =============================================================================

/**
 * Renders weather data to the widget.
 *
 * Everything that comes from the station data is written synchronously. For pljusak.com
 * stations the condition text is generated as the last step, once weather conditions
 * fetched in the background have arrived or failed.
 * @param {StationData} station
 * @param {number|null} distance - Distance to station in km (only for "nearest" mode)
 */
async function render(station, distance) {
    // Increment render generation to invalidate any pending async operations. A newer
    // render, an error and a status message all increment it. Every DOM write that
    // follows an `await` or happens in a callback must first check
    // `thisRender === renderGeneration`, so that a superseded render writes nothing.
    const thisRender = ++renderGeneration;

    // Track the displayed station's data to avoid redundant renders
    lastRenderedData = {
        name: station.name,
        temperature: station.temperature,
        humidity: station.humidity,
        pressure: station.pressure,
        windSpeed: station.windSpeed,
        measurementTime: station.measurementTime
    };

    hide('error');
    hide('status');

    // Reset optional containers
    document.getElementById('humidity-container').classList.add('empty');
    document.getElementById('pressure-container').classList.add('empty');
    document.getElementById('wind-container').classList.add('empty');

    // Parse station name for city stations (e.g., "Zagreb-Grič" -> "Zagreb" + "Grič")
    const { title, subtitle } = parseStationName(station.name);
    setText('title', title);
    const temperature = station.temperature.toFixed(1);
    setText('temperature', temperature);
    document.getElementById('widget').style.setProperty(
        '--temperature-color', temperatureColor(station.temperature));
    document.getElementById('temperature').classList.toggle('long', temperature.length > 4);

    renderMeasurementTime(station.measurementTime);

    // Show station subtitle for city stations (e.g., "Grič" for Zagreb-Grič)
    const subtitleEl = document.getElementById('station-subtitle');
    if (subtitle) {
        setText('subtitle-value', subtitle);
        subtitleEl.hidden = false;
    } else {
        subtitleEl.hidden = true;
    }

    renderDistanceWarning(distance);

    // Show the felt temperature (wind chill) only when it is well below the measured one,
    // in whole degrees, with the same ASCII minus as the big temperature
    const feelsLikeEl = document.getElementById('feels-like');
    const feel = feelsLike(station.temperature, station.windSpeed);
    if (station.temperature - feel >= FEELS_LIKE_THRESHOLD) {
        setText('feels-like-value', String(Math.round(feel)));
        feelsLikeEl.hidden = false;
    } else {
        feelsLikeEl.hidden = true;
    }

    // DHMZ supplies the condition text with the data. For pljusak.com it is generated at
    // the end of the render; until then, a re-render of the same station keeps its
    // previous text, while another station's text gives way to the placeholder.
    const conditionKey = `${DATA_SOURCE}:${station.name}`;
    if (DATA_SOURCE !== 'pljusak') {
        showCondition(station.condition, conditionKey);
    } else if (conditionShownFor !== null && conditionShownFor !== conditionKey) {
        setText('condition', CONDITION_PLACEHOLDER);
        conditionShownFor = null;
    }
    show('condition-container');

    if (station.humidity !== null) {
        setText('humidity', station.humidity);
        document.getElementById('humidity-container').classList.remove('empty');
    }

    if (station.pressure !== null) {
        setText('pressure', Math.round(station.pressure));
        const trend = station.pressureTrend;
        const arrow = trend > 0 ? '▲' : trend < 0 ? '▼' : '';
        setText('pressure-trend', arrow);
        document.getElementById('pressure-container').classList.remove('empty');
    }

    if (station.windSpeed !== null && station.windSpeed > 0) {
        const dir = station.windDirection;
        setText('wind-direction', dir && dir !== 'C' ? dir : '');
        setText('wind', station.windSpeed);
        document.getElementById('wind-container').classList.remove('empty');
    }

    // Update yr.no forecast link (reverse geocode coordinates, search yr.no). The link is
    // hidden until the lookup resolves, except while a lookup that failed before is
    // retried: its fallback URL is shown meanwhile.
    const forecastLink = document.getElementById('forecast-link');
    if (forecastLink) {
        forecastLink.style.visibility = 'hidden';
        if (isFinite(station.lat) && isFinite(station.lon)) {
            const retryFallbackUrl = getYrnoRetryFallbackUrl(station.lat, station.lon);
            if (retryFallbackUrl) {
                forecastLink.href = retryFallbackUrl;
                forecastLink.style.visibility = 'visible';
            }
            getYrnoForecastUrl(station.lat, station.lon, station.name).then(url => {
                if (thisRender === renderGeneration) {
                    forecastLink.href = url;
                    forecastLink.style.visibility = 'visible';
                }
            });
        }
    }

    show('weather');

    // pljusak.com reports no conditions, so the condition text is generated from the
    // station's measurements, the other stations' measurements (for comparison), and the
    // weather conditions from the weather API. The API is only used for the condition
    // text; the numbers (temperature, humidity, etc.) are solely from pljusak.com/DHMZ.
    // The text is set once per render: with the weather conditions if they arrive, or
    // from the measurements alone if the request fails or times out
    // (fetchCurrentWeather() has its own timeout). It is the last step so that nothing
    // else waits for it. Each render generates a new text, so a forced render (tap to
    // refresh) rephrases it.
    if (DATA_SOURCE === 'pljusak') {
        const weather = await fetchCurrentWeather(station.lat, station.lon);
        if (thisRender !== renderGeneration) return;
        const condition = generateWeatherDescription({
            station, weather, stations: cachedStations,
        });
        showCondition(condition, conditionKey);
    }
}

/**
 * Displays a condition text, capitalized, or a dash if there is none.
 * @param {string|null} condition
 * @param {string} key - Source and station name, as stored in conditionShownFor
 */
function showCondition(condition, key) {
    setText('condition', condition
        ? condition.charAt(0).toUpperCase() + condition.slice(1)
        : '—');
    conditionShownFor = key;
}

/**
 * Renders an error message to the widget.
 * @param {string} message
 */
export function renderError(message) {
    forgetRenderedStation();
    hide('weather');
    hide('status');
    document.getElementById('error-location').hidden = !LocationPicker.stationNames;
    setText('error-message', message);
    show('error');
}

/**
 * Renders a status/loading message as an overlay on the widget.
 * @param {string} message
 * @param {boolean} [showCancel=true] - Whether to show the cancel button
 */
function renderStatus(message, showCancel = true) {
    forgetRenderedStation();
    hide('error');
    // Don't hide weather - status overlays it
    setText('status-message', message);
    document.getElementById('status-cancel').hidden = !showCancel;
    show('status');
}

/**
 * Renders the currently selected station from cached data.
 * Async to support weather conditions fetching for pljusak.com stations.
 * @param {boolean} [forceRender=false] - If true, render even if data unchanged (for user-initiated refresh)
 */
export async function renderSelectedStation(forceRender = false) {
    if (!cachedStations) return;

    const stationNames = Object.keys(cachedStations);
    if (stationNames.length === 0) {
        renderError('Nema podataka o stanicama');
        return;
    }

    let selectedLocation = getSelectedLocation();
    let result = getStationForLocation(cachedStations, selectedLocation);

    // If NEAREST_LOCATION selected but no coords yet
    if (!result && selectedLocation === NEAREST_LOCATION) {
        if (Geolocation.status === 'denied') {
            renderError('Lokacija je onemogućena. Omogućite lokaciju u postavkama uređaja ili izaberite stanicu ručno.');
            return;
        }
        if (Geolocation.status === 'unavailable') {
            renderError('Lokacija nije dostupna. Izaberite stanicu ručno.');
            return;
        }
        // Still waiting for geolocation - show feedback
        renderStatus('Tražim lokaciju...');
        return;
    }

    // Handle station that disappeared from the data (e.g., temporarily offline).
    // Use saved coords to find the nearest available station, but keep the original
    // station name in localStorage so it's automatically restored if it reappears.
    let isSubstitute = false;
    if (!result) {
        const notFoundStation = selectedLocation;
        const savedCoords = getSelectedLocationCoords();
        if (savedCoords) {
            const nearest = findNearestStation(cachedStations, savedCoords.lat, savedCoords.lon);
            if (nearest) {
                warn(`Station "${notFoundStation}" not found, showing nearest "${nearest.name}" by saved coords`);
                result = { station: cachedStations[nearest.name], distance: nearest.distance };
                isSubstitute = true;
                // Don't update localStorage - keep original name for restoration
                LocationPicker.updateSelection(notFoundStation);
            }
        }
        // No saved coords - fall back to NEAREST_LOCATION
        if (!result) {
            selectedLocation = NEAREST_LOCATION;
            setSelectedLocation(selectedLocation);
            LocationPicker.updateSelection(selectedLocation);
            result = getStationForLocation(cachedStations, selectedLocation);
            if (result) {
                warn(`Station "${notFoundStation}" not found, using nearest`);
            }
            if (!result) return;
        }
    }

    // Save station coords so we can find nearest if this station disappears. A substitute
    // station's coords are not saved: the saved coords keep describing the selected
    // station, so that repeated fallbacks do not drift away from it. A station without
    // valid coords (DHMZ can report them as non-numeric) saves none.
    if (!isSubstitute && Number.isFinite(result.station.lat)
            && Number.isFinite(result.station.lon)) {
        setSelectedLocationCoords(result.station.lat, result.station.lon);
    }

    // Skip render if data is unchanged (unless explicitly forced by user action), but
    // bring the time label up to date, since the data may have aged into staleness, and
    // the distance warning, since the user may have moved
    if (!forceRender && isDataUnchanged(result.station)) {
        log('Data unchanged, skipping render');
        renderMeasurementTime(result.station.measurementTime);
        renderDistanceWarning(result.distance);
        return;
    }

    log('Displaying:', result.station.name, result.station.temperature + '°C');
    await render(result.station, result.distance);
}
