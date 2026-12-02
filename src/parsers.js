/**
 * Weather Widget - Data Parsers
 *
 * Parsers for DHMZ (vrijeme.hr) and pljusak.com data formats.
 */

import { DATA_SOURCES } from './config.js';
import { warn } from './log.js';

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Gets text content of a child element, or null if empty/missing.
 * @param {Element} parent
 * @param {string} selector
 * @returns {string|null}
 */
function getTextOrNull(parent, selector) {
    const el = parent.querySelector(selector);
    const text = el?.textContent.trim();
    return (text && text !== '-') ? text : null;
}

/**
 * Gets numeric content from an element, or null if missing/invalid.
 * @param {Element} parent
 * @param {string} selector
 * @returns {number|null}
 */
function getNumberOrNull(parent, selector) {
    const text = getTextOrNull(parent, selector);
    if (text === null) return null;
    const num = parseFloat(text);
    return isNaN(num) ? null : num;
}

/**
 * Parses a string value as a number, or returns null if invalid.
 * @param {string|number|null} value
 * @returns {number|null}
 */
function parseNumberOrNull(value) {
    if (value === null || value === undefined || value === '-' || value === '') return null;
    const num = parseFloat(value);
    return isNaN(num) ? null : num;
}

/** Formats instants as Europe/Zagreb wall-clock fields. */
const ZAGREB_FORMAT = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zagreb', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric',
});

/**
 * Returns the Europe/Zagreb wall-clock fields of an instant, regardless of the device's
 * timezone. Both data sources report times in Zagreb wall-clock time.
 * @param {Date|number} date
 * @returns {{year: number, month: number, day: number, hour: number, minute: number,
 *            second: number}} month is 1-based
 */
function zagrebWallClock(date) {
    const parts = Object.fromEntries(
        ZAGREB_FORMAT.formatToParts(date).map(p => [p.type, p.value])
    );
    return {
        year: parseInt(parts.year, 10),
        month: parseInt(parts.month, 10),
        day: parseInt(parts.day, 10),
        // Some engines emit "24" at midnight; normalize to 0.
        hour: parseInt(parts.hour, 10) % 24,
        minute: parseInt(parts.minute, 10),
        second: parseInt(parts.second, 10),
    };
}

/**
 * Converts a Europe/Zagreb wall-clock time to the instant it denotes. For a wall-clock
 * time that a DST change skips or repeats, returns one of the adjacent instants.
 * @param {number} year
 * @param {number} month - 1-based
 * @param {number} day
 * @param {number} hour
 * @param {number} [minute=0]
 * @returns {Date}
 */
function zagrebWallClockToDate(year, month, day, hour, minute = 0) {
    const asUtc = Date.UTC(year, month - 1, day, hour, minute);
    // Zagreb's offset from UTC at instant t, in milliseconds
    const offsetAt = t => {
        const z = zagrebWallClock(t);
        return Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second) - t;
    };
    // The offset at asUtc can differ from the one at the result near a DST change, so
    // take the offset again at the first guess.
    const guess = asUtc - offsetAt(asUtc);
    return new Date(asUtc - offsetAt(guess));
}

// =============================================================================
// DHMZ PARSER (vrijeme.hr XML format)
// =============================================================================

/*
 * DHMZ XML STRUCTURE (https://vrijeme.hr/hrvatska1_n.xml)
 *
 * <?xml version="1.0" encoding="UTF-8"?>
 * <Hrvatska>
 *   <DatumTermin>
 *     <Datum>DD.MM.YYYY</Datum>    <!-- Measurement date -->
 *     <Termin>HH</Termin>          <!-- Hour (0-23) -->
 *   </DatumTermin>
 *   <Grad autom="0|1">             <!-- autom: 0=manual, 1=automatic station -->
 *     <GradIme>Station Name</GradIme>
 *     <Lat>XX.XXX</Lat>            <!-- Latitude (42-47°N) -->
 *     <Lon>XX.XXX</Lon>            <!-- Longitude (13-19°E) -->
 *     <Podatci>
 *       <Temp>XX.X</Temp>          <!-- Temperature in °C -->
 *       <Vlaga>XX</Vlaga>          <!-- Relative humidity % -->
 *       <Tlak>XXXX.X</Tlak>        <!-- Pressure in hPa -->
 *       <TlakTend>+X.X</TlakTend>  <!-- Pressure tendency -->
 *       <VjetarSmjer>XX</VjetarSmjer>      <!-- Wind direction -->
 *       <VjetarBrzina>X.X</VjetarBrzina>   <!-- Wind speed in m/s -->
 *       <Vrijeme>description</Vrijeme>     <!-- Weather description -->
 *     </Podatci>
 *   </Grad>
 * </Hrvatska>
 */

/**
 * DhmzParser - Parses weather data from DHMZ (vrijeme.hr) XML format.
 */
export const DhmzParser = {
    /**
     * Validates that a proxy response body looks like DHMZ XML.
     * @param {string} text - Response body
     */
    validate(text) {
        if (!text.startsWith('<?xml')) {
            throw new Error('not XML');
        }
    },

    /**
     * Parses DHMZ XML response and returns station data.
     * @param {string} xmlText - Raw XML response
     * @returns {Object<string, StationData>}
     */
    parse(xmlText) {
        // Verify we got XML, not an error page
        if (!xmlText.startsWith('<?xml')) {
            warn('Invalid response (not XML)');
            throw new Error('Invalid response from proxy');
        }

        const xmlDoc = new DOMParser().parseFromString(xmlText, 'text/xml');

        // Check for XML parse errors
        const parseError = xmlDoc.querySelector('parsererror');
        if (parseError) {
            warn('XML parse error');
            throw new Error('XML parse error');
        }

        const measurementTime = this.extractMeasurementTime(xmlDoc);
        return this.extractStations(xmlDoc, measurementTime);
    },

    /**
     * Extracts measurement timestamp from DHMZ XML. Datum and Termin are Europe/Zagreb
     * wall-clock time.
     * @param {Document} xmlDoc
     * @returns {Date|null} null if the date or hour is missing or malformed
     */
    extractMeasurementTime(xmlDoc) {
        const datumTermin = xmlDoc.querySelector('DatumTermin');
        if (!datumTermin) return null;

        const datum = datumTermin.querySelector('Datum');
        const termin = datumTermin.querySelector('Termin');

        if (datum && termin) {
            // Datum format: "DD.MM.YYYY", Termin format: "HH"
            const dateMatch = datum.textContent.trim().match(/(\d{2})\.(\d{2})\.(\d{4})/);
            const hourMatch = termin.textContent.trim().match(/^\d{1,2}$/);
            if (!dateMatch || !hourMatch) return null;
            const [day, month, year] = dateMatch.slice(1).map(s => parseInt(s, 10));
            const hour = parseInt(hourMatch[0], 10);
            if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23) return null;
            return zagrebWallClockToDate(year, month, day, hour);
        }
        return null;
    },

    /**
     * Extracts all stations from DHMZ XML.
     * @param {Document} xmlDoc
     * @param {Date|null} measurementTime
     * @returns {Object<string, StationData>}
     */
    extractStations(xmlDoc, measurementTime) {
        const stations = xmlDoc.querySelectorAll('Grad');
        // No prototype, so that remote station names such as "__proto__" are plain keys
        /** @type {Object<string, StationData>} */
        const result = Object.create(null);

        stations.forEach(station => {
            const nameEl = station.querySelector('GradIme');
            if (!nameEl) return;

            const name = nameEl.textContent.trim();
            if (!name) return;
            // NaN if missing or malformed; such a station is still selectable by name
            const lat = parseFloat(station.querySelector('Lat')?.textContent);
            const lon = parseFloat(station.querySelector('Lon')?.textContent);
            const data = station.querySelector('Podatci');
            if (!data) return;

            // Skip if no valid temperature
            const temperature = getNumberOrNull(data, 'Temp');
            if (temperature === null) return;

            result[name] = {
                name,
                lat,
                lon,
                temperature,
                humidity: getNumberOrNull(data, 'Vlaga'),
                pressure: getNumberOrNull(data, 'Tlak'),
                pressureTrend: getNumberOrNull(data, 'TlakTend'),
                windDirection: getTextOrNull(data, 'VjetarSmjer'),
                windSpeed: getNumberOrNull(data, 'VjetarBrzina'),
                condition: getTextOrNull(data, 'Vrijeme'),
                measurementTime
            };
        });

        return result;
    },

    /**
     * Formats measurement time for display (hour precision), as the Zagreb hour that
     * DHMZ reports regardless of the device's timezone.
     * @param {Date} date
     * @returns {string} e.g., "19h"
     */
    formatTime(date) {
        return `${zagrebWallClock(date).hour}h`;
    }
};

// =============================================================================
// PLJUSAK PARSER (pljusak.com JavaScript array format)
// =============================================================================

/*
 * PLJUSAK.COM DATA STRUCTURE (https://pljusak.com/karta.php)
 *
 * The page contains a JavaScript array `var podaci = [...]` with weather
 * observations from amateur stations. Data updates every 5-15 minutes.
 *
 * Each station entry is an array:
 *   [0]  Type (lokalna, wu_05, wu_15, dhmz, arso, etc.)
 *   [1]  Station name
 *   [2]  Latitude (string)
 *   [3]  Longitude (string)
 *   [4]  Elevation in meters
 *   [5]  Priority/order number
 *   [6]  Station URL
 *   [7]  Device type (e.g., "Davis Vantage Pro2")
 *   [8]  Software (e.g., "WeatherLink")
 *   [9]  Notes
 *   [10] Measurement time (HH:MM:SS)
 *   [11] Webcam URL (optional)
 *   [12] Temperature in °C
 *   [13] Temperature trend in °C per hour
 *   [14] Pressure in hPa
 *   [15] Pressure trend in hPa per hour
 *   [16] Humidity %
 *   [17] Wind direction (e.g., "SSW", "N")
 *   [18] Wind speed in m/s
 *   [19] Precipitation this month in mm
 *   [20] Precipitation today in mm
 *   [21] Precipitation in the last 24 hours in mm
 *   [22] Precipitation in the last hour in mm
 *   [23] Precipitation in the last 6 hours in mm
 *   [24] Highest temperature today in °C
 *   [25] Lowest temperature today in °C
 *   [26] Strongest wind gust today in m/s
 *   [27] UV index
 *   [28] Temperature change from 24 hours ago in °C
 *   [29] Station identifier in pljusak.com URLs
 *
 * Columns from 13 on are null for stations that do not report the value; the
 * precipitation columns are missing for about a quarter of the stations and UV for more.
 * The meanings of columns 19 to 28 are those that pljusak.com's own map script
 * (js/markeri14.js) gives them.
 */

/**
 * PljusakParser - Parses weather data from pljusak.com JavaScript array format.
 */
export const PljusakParser = {
    /**
     * Validates that a proxy response body looks like pljusak.com data.
     * @param {string} text - Response body
     */
    validate(text) {
        if (!text.includes('var podaci')) {
            throw new Error('missing podaci data');
        }
    },

    /** Data array indices */
    INDICES: {
        TYPE: 0,
        NAME: 1,
        LAT: 2,
        LON: 3,
        ELEVATION: 4,
        TIME: 10,
        TEMPERATURE: 12,
        TEMP_TREND: 13,
        PRESSURE: 14,
        PRESSURE_TREND: 15,
        HUMIDITY: 16,
        WIND_DIR: 17,
        WIND_SPEED: 18,
        RAIN_DAY: 20,
        RAIN_1H: 22,
        RAIN_6H: 23,
        TEMP_MAX: 24,
        TEMP_MIN: 25,
        GUST_MAX: 26,
        UV: 27,
        TEMP_CHANGE_24H: 28,
        // Pljusak does not expose dewpoint; it can be computed from the temperature and
        // humidity.
    },

    /** Maximum age for readings - older stations are filtered out (12 hours) */
    MAX_AGE_MS: 12 * 60 * 60 * 1000,

    /**
     * How far a timestamp may be ahead of the current Zagreb time and still count as
     * current (15 minutes). This absorbs clock skew between a station and the device.
     * A timestamp further ahead is taken to be from the previous day.
     */
    FUTURE_TOLERANCE_MINUTES: 15,

    /**
     * Parses pljusak.com HTML response and returns station data.
     * @param {string} htmlText - Raw HTML response containing JavaScript
     * @returns {Object<string, StationData>}
     */
    parse(htmlText) {
        // Extract the podaci array from the JavaScript
        const podaciMatch = htmlText.match(/var\s+podaci\s*=\s*(\[[\s\S]*?\]);/);
        if (!podaciMatch) {
            warn('Could not find podaci array in response');
            throw new Error('Invalid response format');
        }

        let podaci;
        try {
            podaci = JSON.parse(podaciMatch[1]);
        } catch (e) {
            warn('Failed to parse podaci array');
            throw new Error('Failed to parse weather data');
        }

        return this.extractStations(podaci);
    },

    /**
     * Parses measurement time from pljusak.com format (HH:MM:SS).
     *
     * The timestamp is Europe/Zagreb wall-clock time. We compare it to the
     * current Europe/Zagreb wall-clock (read via zagrebWallClock) so the
     * result is correct regardless of the device's local timezone.
     *
     * The result has minute precision and does not depend on the current seconds and
     * milliseconds, so the same timestamp parses to the same instant on every fetch
     * within the day. The render path relies on this to recognize unchanged data.
     *
     * @param {string|null} timeStr - Time string like "18:10:00"
     * @returns {Date|null}
     */
    parseTime(timeStr) {
        if (!timeStr || typeof timeStr !== 'string') return null;
        const match = timeStr.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
        if (!match) return null;

        const measHour = parseInt(match[1], 10);
        const measMinute = parseInt(match[2], 10);

        // Start of the current minute. Zagreb's UTC offset is a whole number of hours,
        // so this is also the start of the current Zagreb wall-clock minute.
        const nowMs = Date.now();
        const minuteStart = nowMs - nowMs % (60 * 1000);
        const { hour: nowHour, minute: nowMinute } = zagrebWallClock(minuteStart);

        // Compute "minutes ago", wrapping across midnight. The result lies between
        // FUTURE_TOLERANCE_MINUTES in the future and 24 hours minus that tolerance in the
        // past, so a timestamp slightly ahead of now stays slightly ahead, also when the
        // two fall on either side of midnight. Stations whose readings are >12h old are
        // filtered upstream.
        const nowMinutesOfDay = nowHour * 60 + nowMinute;
        const measMinutesOfDay = measHour * 60 + measMinute;
        const tolerance = this.FUTURE_TOLERANCE_MINUTES;
        let diffMinutes = nowMinutesOfDay - measMinutesOfDay;
        if (diffMinutes < -tolerance) diffMinutes += 24 * 60;
        else if (diffMinutes > 24 * 60 - tolerance) diffMinutes -= 24 * 60;

        return new Date(minuteStart - diffMinutes * 60 * 1000);
    },

    /**
     * Extracts all stations from pljusak.com podaci array.
     * Filters out stations with readings older than 12 hours.
     * @param {Array[]} podaci - Array of station data arrays
     * @returns {Object<string, StationData>}
     */
    extractStations(podaci) {
        const I = this.INDICES;
        // No prototype, so that remote station names such as "__proto__" are plain keys
        /** @type {Object<string, StationData>} */
        const result = Object.create(null);
        const now = Date.now();

        for (const entry of podaci) {
            // Skip malformed entries rather than letting one abort the whole parse
            if (!Array.isArray(entry)) continue;

            const rawName = entry[I.NAME];
            if (typeof rawName !== 'string' && typeof rawName !== 'number') continue;
            const name = String(rawName);
            if (!name) continue;

            const tempStr = entry[I.TEMPERATURE];
            // Skip if no valid temperature
            if (tempStr === null || tempStr === undefined || tempStr === '-' || tempStr === '') continue;

            const temperature = parseFloat(tempStr);
            if (isNaN(temperature)) continue;

            const lat = parseFloat(entry[I.LAT]);
            const lon = parseFloat(entry[I.LON]);
            if (!isFinite(lat) || !isFinite(lon)) continue;

            const measurementTime = this.parseTime(entry[I.TIME]);

            // Filter out stations with stale readings (older than 12 hours)
            if (!measurementTime || (now - measurementTime) > this.MAX_AGE_MS) {
                continue;
            }

            const humidity = parseNumberOrNull(entry[I.HUMIDITY]);
            const windSpeed = parseNumberOrNull(entry[I.WIND_SPEED]);
            const windDirection = entry[I.WIND_DIR];

            result[name] = {
                name,
                lat,
                lon,
                temperature,
                humidity,
                pressure: parseNumberOrNull(entry[I.PRESSURE]),
                pressureTrend: parseNumberOrNull(entry[I.PRESSURE_TREND]),
                windDirection: (typeof windDirection === 'string' && windDirection) || null,
                windSpeed,
                // pljusak.com reports no conditions; the render generates the text
                condition: null,
                measurementTime,
                // Extra measurements, used for the generated condition text
                elevation: parseNumberOrNull(entry[I.ELEVATION]),
                tempTrend: parseNumberOrNull(entry[I.TEMP_TREND]),
                tempChange24h: parseNumberOrNull(entry[I.TEMP_CHANGE_24H]),
                tempMax: parseNumberOrNull(entry[I.TEMP_MAX]),
                tempMin: parseNumberOrNull(entry[I.TEMP_MIN]),
                gustMax: parseNumberOrNull(entry[I.GUST_MAX]),
                uv: parseNumberOrNull(entry[I.UV]),
                rain1h: parseNumberOrNull(entry[I.RAIN_1H]),
                rain6h: parseNumberOrNull(entry[I.RAIN_6H]),
                rainDay: parseNumberOrNull(entry[I.RAIN_DAY]),
            };
        }

        return result;
    },

    /**
     * Formats measurement time for display (minute precision), as the Zagreb wall-clock
     * time that pljusak.com reports regardless of the device's timezone.
     * @param {Date} date
     * @returns {string} e.g., "19:05"
     */
    formatTime(date) {
        const { hour, minute } = zagrebWallClock(date);
        return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
};

// =============================================================================
// PARSER REGISTRATION
// =============================================================================

// Register parsers with data sources
DATA_SOURCES.dhmz.parser = DhmzParser;
DATA_SOURCES.pljusak.parser = PljusakParser;
