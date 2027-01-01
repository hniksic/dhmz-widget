/**
 * Weather Widget - Croatian Natural Language Generation
 *
 * Generates the short condition text for stations whose source supplies none, in the
 * style of the "Vrijeme" field that DHMZ observers fill in ("pretežno oblačno", "vedro,
 * vjetrovito"), with an occasional colloquial turn.
 *
 * The text is assembled from facets, each describing one aspect of the weather:
 *
 * - primary: sky state, fog or precipitation, from the weather conditions (if available)
 * - temperature: how it feels, from the measured temperature, wind and humidity
 * - wind: strength by the Beaufort scale and, where direction and region allow, the
 *   local name of the wind (bura, jugo, maestral...)
 * - time: part of the day and season, from the clock and the position of the sun
 * - facts: events that say something about the weather now, such as rain measured in
 *   the last hours, a large change since yesterday, a fast temperature trend or strong
 *   gusts. A fact accompanies the conditions ("Vedro, hladnije nego jučer"), or the
 *   temperature when the conditions are unknown.
 *
 * Every text says what it is like outside. When the weather conditions are known, every
 * text states the primary, and the other facets are added to it: the primary alone, with
 * temperature, with wind, with the part of day, or with a fact. Without weather
 * conditions there is no primary, and every text says how warm or cold it is instead,
 * alone or with wind, the part of day or a fact. Idioms are offered only where they
 * themselves state what the text must ("Zubato sunce": sunny and cold), and stay rare.
 * Some combinations have their own wording, such as "Dan se budi u magli" at dawn.
 *
 * weatherDescriptionCandidates() combines the facets into groups of complete texts. Each
 * group has a weight that grows with how remarkable its facets are, shared equally among
 * its texts up to a cap per text. A facet that should not go unmentioned (a strong wind,
 * say) has an urgency, which scales down the texts that leave it out.
 * generateWeatherDescription() draws one text by weight.
 *
 * Variety comes from the number of texts that fit a situation, typically a few dozen to
 * over a hundred, none of them likely: nothing is remembered between calls.
 *
 * Grammar: adjectives are stored in the three nominative genders and agree with the noun
 * they are attached to; the neuter form doubles as the adverb ("hladno"). Wind names
 * carry the accusative, for "uz buru".
 *
 * This module imports nothing, so that it can be tested on its own.
 */

// =============================================================================
// CONFIGURATION
// =============================================================================

/** Longest text offered, in characters; longer combinations are dropped. */
export const MAX_LENGTH = 30;

/**
 * Rain nearby and the rain shown on the map only consider measurements at most this old
 * (ms).
 */
const FRESH_MS = 60 * 60 * 1000;

/**
 * Base weights of the candidate groups. Only their ratios matter. Fact weights are set
 * where the facts are built, on the same scale.
 */
const WEIGHT = {
    plain: 2.2,          // primary alone: "Vedro"
    primaryTemp: 2.0,    // "Vedro i hladno"
    primaryWind: 1.6,    // "Vedro uz buru"; multiplied by the wind's salience
    triple: 0.5,         // "Vedro, hladno i vjetrovito"; multiplied by wind salience
    time: 2.2,           // "Vedra i hladna noć"
    factTail: 0.8,       // "Vedro, hladnije nego jučer", relative to the fact's weight
    quips: 1.0,          // all idioms together
    quipEach: 0.2,       // but no single idiom more than this
    // No single text gets more than this, however few texts share its group's weight.
    textCap: 0.22,
    // Without weather conditions there is no primary, and the temperature carries the
    // text.
    tempAlone: 3.0,      // "Ispod nule"
    tempTime: 3.0,       // "Hladno jutro"
    windTemp: 1.0,       // "Hladno uz buru"; multiplied by the wind's salience
    windTempTime: 0.33,  // "Vjetrovito i hladno jutro"; multiplied by the wind's salience
};

const NBSP = '\u00a0';

// =============================================================================
// SMALL HELPERS
// =============================================================================

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const degrees = n => `${Math.round(n)}${NBSP}°C`;
const millimeters = n => `${Math.round(n)}${NBSP}mm`;

/** Returns the number if it is finite and within [min, max], otherwise null. */
function inRange(value, min, max) {
    return typeof value === 'number' && value >= min && value <= max ? value : null;
}

// =============================================================================
// LEXICON
// =============================================================================

/**
 * @typedef {Object} Adj
 * @property {string} m - Masculine nominative ("hladan")
 * @property {string} f - Feminine nominative ("hladna")
 * @property {string} n - Neuter nominative, also the adverb ("hladno")
 * @property {boolean} [pleasant] - Praises the weather, so it does not go with rain
 */

/** @returns {Adj} */
const adj = (m, f, n, extra = {}) => ({ m, f, n, ...extra });

/** Prefixes each form of an adjective with an adverb: "pretežno vedar". */
const modified = (adverb, a) => adj(`${adverb} ${a.m}`, `${adverb} ${a.f}`, `${adverb} ${a.n}`);

/** Feminine accusative of an adjective: "jaka" -> "jaku". */
const feminineAccusative = a => a.f.slice(0, -1) + 'u';

const ADJ = {
    // Sky
    vedar: adj('vedar', 'vedra', 'vedro'),
    sunčan: adj('sunčan', 'sunčana', 'sunčano'),
    bistar: adj('bistar', 'bistra', 'bistro'),
    zvjezdan: adj('zvjezdan', 'zvjezdana', 'zvjezdano'),
    oblačan: adj('oblačan', 'oblačna', 'oblačno'),
    tmuran: adj('tmuran', 'tmurna', 'tmurno'),
    siv: adj('siv', 'siva', 'sivo'),
    sumoran: adj('sumoran', 'sumorna', 'sumorno'),
    maglovit: adj('maglovit', 'maglovita', 'maglovito'),
    kišan: adj('kišan', 'kišna', 'kišno'),
    kišovit: adj('kišovit', 'kišovita', 'kišovito'),
    snježan: adj('snježan', 'snježna', 'snježno'),
    olujan: adj('olujan', 'olujna', 'olujno'),

    // Temperature
    leden: adj('leden', 'ledena', 'ledeno'),
    mrazan: adj('mrazan', 'mrazna', 'mrazno'),
    studen: adj('studen', 'studena', 'studeno'),
    hladan: adj('hladan', 'hladna', 'hladno'),
    prohladan: adj('prohladan', 'prohladna', 'prohladno'),
    svjež: adj('svjež', 'svježa', 'svježe'),
    blag: adj('blag', 'blaga', 'blago'),
    ugodan: adj('ugodan', 'ugodna', 'ugodno', { pleasant: true }),
    topao: adj('topao', 'topla', 'toplo'),
    vruć: adj('vruć', 'vruća', 'vruće'),
    vreo: adj('vreo', 'vrela', 'vrelo'),
    sparan: adj('sparan', 'sparna', 'sparno'),

    // Wind
    vjetrovit: adj('vjetrovit', 'vjetrovita', 'vjetrovito'),
    miran: adj('miran', 'mirna', 'mirno'),
    tih: adj('tih', 'tiha', 'tiho'),
    slab: adj('slab', 'slaba', 'slabo'),
    umjeren: adj('umjeren', 'umjerena', 'umjereno'),
    umjerenoJak: adj('umjereno jak', 'umjereno jaka', 'umjereno jako'),
    jak: adj('jak', 'jaka', 'jako'),
    žestok: adj('žestok', 'žestoka', 'žestoko'),
    olujni: adj('olujni', 'olujna', 'olujno'),
    orkanski: adj('orkanski', 'orkanska', 'orkansko'),

    // Seasons
    zimski: adj('zimski', 'zimska', 'zimsko'),
    proljetni: adj('proljetni', 'proljetna', 'proljetno'),
    ljetni: adj('ljetni', 'ljetna', 'ljetno'),
    jesenski: adj('jesenski', 'jesenska', 'jesensko'),
};

/**
 * Seasons that qualify a standalone temperature word ("zimski hladno"). In a longer
 * description the season goes with the part of day instead ("vedro zimsko jutro").
 */
const SEASON_ADVERB = new Map([
    [ADJ.zimski, ['zimski', [ADJ.hladan]]],
    [ADJ.proljetni, ['proljetno', [ADJ.svjež, ADJ.blag, ADJ.topao]]],
    [ADJ.ljetni, ['ljetno', [ADJ.topao, ADJ.vruć, ADJ.sparan]]],
    [ADJ.jesenski, ['jesenski', [ADJ.hladan, ADJ.prohladan, ADJ.svjež]]],
]);

/**
 * @typedef {Object} Noun
 * @property {string} nom - Nominative
 * @property {string} acc - Accusative
 * @property {'m'|'f'|'n'} g - Gender
 */

/** @returns {Noun} */
const noun = (nom, g, acc = nom) => ({ nom, acc, g });

/** Parts of the day, as nouns that take an adjective: "hladno jutro". */
const PART = {
    jutro: noun('jutro', 'n'),
    prijepodne: noun('prijepodne', 'n'),
    popodne: noun('popodne', 'n'),
    večer: noun('večer', 'f'),
    noć: noun('noć', 'f'),
    dan: noun('dan', 'm'),
};

/** Winds with a local name. */
const LOCAL_WIND = {
    bura: noun('bura', 'f', 'buru'),
    jugo: noun('jugo', 'n'),
    maestral: noun('maestral', 'm'),
    tramontana: noun('tramontana', 'f', 'tramontanu'),
    lebić: noun('lebić', 'm'),
    košava: noun('košava', 'f', 'košavu'),
};

const VJETAR = noun('vjetar', 'm');
const POVJETARAC = noun('povjetarac', 'm');
const LAHOR = noun('lahor', 'm');

/** Names of a wind by the sector it blows from, clockwise from north in 45° steps. */
const SECTOR_WIND = [
    [noun('sjeverac', 'm'), noun('sjeverni vjetar', 'm')],
    [noun('sjeveroistočnjak', 'm'), noun('sjeveroistočni vjetar', 'm')],
    [noun('istočnjak', 'm'), noun('istočni vjetar', 'm')],
    [noun('jugoistočnjak', 'm'), noun('jugoistočni vjetar', 'm')],
    [noun('južni vjetar', 'm')],
    [noun('jugozapadnjak', 'm'), noun('jugozapadni vjetar', 'm')],
    [noun('zapadnjak', 'm'), noun('zapadni vjetar', 'm')],
    [noun('sjeverozapadnjak', 'm'), noun('sjeverozapadni vjetar', 'm')],
];

/** The 16 compass points in the order the sources spell them, clockwise from north. */
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
                 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

// =============================================================================
// SUN, MOON AND CLOCK
// =============================================================================

const RAD = Math.PI / 180;

/**
 * Position of the sun, by the low-accuracy NOAA formulas (good to about a degree).
 * @param {Date} date
 * @param {number} lat
 * @param {number} lon
 * @returns {{elevation: number, beforeNoon: boolean}} Elevation above the horizon in
 *          degrees, and whether the sun is still climbing
 */
export function sunPosition(date, lat, lon) {
    const dayOfYear = (date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000;
    const g = 2 * Math.PI * (dayOfYear - 0.5) / 365;
    const equationOfTime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
        - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const declination = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g)
        - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g)
        - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
    // True solar time in minutes, 720 at solar noon
    const solarMinutes = (((utcMinutes + equationOfTime + 4 * lon) % 1440) + 1440) % 1440;
    const hourAngle = (solarMinutes / 4 - 180) * RAD;
    const sinElevation = Math.sin(lat * RAD) * Math.sin(declination)
        + Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(hourAngle);
    return {
        elevation: Math.asin(Math.max(-1, Math.min(1, sinElevation))) / RAD,
        beforeNoon: solarMinutes < 720,
    };
}

/** Sun elevation at which its upper edge touches the horizon, with refraction. */
const SUNRISE_ELEVATION = -0.83;

/** Sun elevation below which the sky is dark enough for stars (end of civil twilight). */
const DARK_ELEVATION = -6;

/**
 * Whether the moon is within about a day of full, from the mean length of the lunar
 * month. Around full moon it is up for most of the night.
 */
function isFullMoon(date) {
    const SYNODIC_DAYS = 29.530588853;
    const KNOWN_NEW_MOON = Date.UTC(2000, 0, 6, 18, 14);
    const age = ((date.getTime() - KNOWN_NEW_MOON) / 86400000) % SYNODIC_DAYS;
    return Math.abs(age - SYNODIC_DAYS / 2) < 1.1;
}

const ZAGREB_CLOCK = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zagreb', hourCycle: 'h23',
    month: 'numeric', day: 'numeric', hour: 'numeric',
});

/**
 * Month (1-12), day of month and hour of an instant on the Europe/Zagreb wall clock,
 * which all the covered stations share, whatever the device's timezone.
 */
function zagrebClock(date) {
    const parts = Object.fromEntries(
        ZAGREB_CLOCK.formatToParts(date).map(p => [p.type, p.value])
    );
    return {
        month: parseInt(parts.month, 10),
        day: parseInt(parts.day, 10),
        hour: parseInt(parts.hour, 10) % 24,
    };
}

// =============================================================================
// GEOGRAPHY
// =============================================================================

/**
 * Rough outline of the Adriatic side of the Dinaric Alps as [lon, lat] points: inland
 * along the ridge from the Karst above Trieste to Montenegro, then back over the open
 * sea. Stations inside it get the coastal wind names. The ridge is traced so that the
 * coast under Velebit is in (Senj, Karlobag) and Lika behind it is out (Otočac, Gospić);
 * the Dalmatian hinterland, where bura and jugo blow as well, is in.
 */
const ADRIATIC_OUTLINE = [
    [13.0, 46.0], [14.05, 45.95], [14.3, 45.6], [14.6, 45.4], [14.75, 45.25],
    [14.98, 45.08], [15.02, 44.8], [15.2, 44.52], [15.55, 44.33], [15.95, 44.25],
    [16.35, 44.15], [16.75, 43.9], [17.3, 43.55], [17.95, 43.45], [18.3, 42.95],
    [18.9, 42.65], [19.45, 42.15], [19.7, 41.7], [13.0, 41.7],
];

/** Point-in-polygon test by ray casting. */
function insideOutline(outline, lon, lat) {
    let inside = false;
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
        const [xi, yi] = outline[i];
        const [xj, yj] = outline[j];
        if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

/** Whether the coordinates are on the Adriatic side, where winds have coastal names. */
export function isAdriatic(lat, lon) {
    return insideOutline(ADRIATIC_OUTLINE, lon, lat);
}

/** Whether the coordinates are in the eastern plains, where the košava blows. */
function isKosavaRegion(lat, lon) {
    return lon >= 18.4 && lat >= 44.4;
}

/** Distance in km between two nearby points, by the flat-earth approximation. */
function nearbyDistance(lat1, lon1, lat2, lon2) {
    const dx = (lon2 - lon1) * Math.cos((lat1 + lat2) / 2 * RAD) * 111.32;
    const dy = (lat2 - lat1) * 110.57;
    return Math.sqrt(dx * dx + dy * dy);
}

// =============================================================================
// CONTEXT
// =============================================================================

/**
 * Wind chill by the JAG/TI formula, which is defined up to 10 °C and from 1.34 m/s;
 * outside that range the air temperature stands. Also used by the renderer for the
 * felt temperature in the info line.
 */
export function feelsLike(temp, windSpeed) {
    if (windSpeed === null || temp > 10 || windSpeed < 1.34) return temp;
    const v = Math.pow(windSpeed * 3.6, 0.16);
    return Math.min(temp, 13.12 + 0.6215 * temp - 11.37 * v + 0.3965 * temp * v);
}

/** Dew point in °C by the Magnus formula. */
function dewPointOf(temp, humidity) {
    const gamma = Math.log(humidity / 100) + 17.625 * temp / (243.04 + temp);
    return 243.04 * gamma / (17.625 - gamma);
}

/** Lower bounds of Beaufort forces 1 to 12 in m/s. */
const BEAUFORT_LIMITS = [0.3, 1.6, 3.4, 5.5, 8.0, 10.8, 13.9, 17.2, 20.8, 24.5, 28.5, 32.7];

function beaufortOf(windSpeed) {
    return BEAUFORT_LIMITS.filter(limit => windSpeed >= limit).length;
}

/** Whether the station's measurement is at most FRESH_MS old at `nowMs`. */
export function isFresh(station, nowMs) {
    return Boolean(station.measurementTime)
        && Math.abs(nowMs - station.measurementTime.getTime()) <= FRESH_MS;
}

/** Least rain in the last hour that counts as rain (mm): one tip of most gauges. */
export const RAIN_MIN_MM = 0.2;

/**
 * A single report of rain may come from a faulty gauge, so rain is only believed where
 * another station within this distance reports it too (km).
 */
export const RAIN_CONFIRM_KM = 25;

/**
 * Whether the gauge can tell us about the last hour, including a reading of zero.
 * A gauge under snow or ice says little, so only readings above freezing count.
 */
export function hasRainReading(station) {
    return station.temperature > 1 && Number.isFinite(station.rain1h) && station.rain1h >= 0;
}

/** Whether the station reports rain in the last hour. */
export function reportsRain(station) {
    return hasRainReading(station) && station.rain1h >= RAIN_MIN_MM;
}

/**
 * Whether at least two other stations within RAIN_CONFIRM_KM report rain, by fresh
 * measurements.
 */
function rainNearby(station, stations, nowMs) {
    if (!stations || !isFresh(station, nowMs)) return false;
    const raining = Object.values(stations).filter(s =>
        s.name !== station.name && isFresh(s, nowMs) && reportsRain(s)
        && nearbyDistance(station.lat, station.lon, s.lat, s.lon) <= RAIN_CONFIRM_KM);
    return raining.length >= 2;
}

/**
 * Turns the inputs into the facts the facets work from. Measured values that are missing
 * or out of any plausible range (amateur sensors fail in creative ways) become null.
 */
function buildContext({ station, weather = null, stations = null, now = new Date() }) {
    const t = station.temperature;
    const wind = inRange(station.windSpeed, 0, 75);
    const humidity = inRange(station.humidity, 1, 100);
    const { month, day, hour } = zagrebClock(now);
    const sun = sunPosition(now, station.lat, station.lon);
    const isDay = sun.elevation > SUNRISE_ELEVATION;
    const isDark = sun.elevation < DARK_ELEVATION;

    let part;
    if (hour >= 22 || hour < 5) part = PART.noć;
    else if (hour < 10) part = PART.jutro;
    else if (hour < 12) part = PART.prijepodne;
    else if (!isDay) part = PART.večer;
    else if (hour < 18) part = PART.popodne;
    else part = PART.večer;

    let season;
    if (month === 12 || month <= 2) season = t <= 8 ? ADJ.zimski : null;
    else if (month <= 5) season = t >= 8 && t <= 24 ? ADJ.proljetni : null;
    else if (month <= 8) season = t >= 18 ? ADJ.ljetni : null;
    else season = t >= 3 && t <= 20 ? ADJ.jesenski : null;

    const category = weather?.category ?? null;
    const isPrecip = ['drizzle', 'rain', 'snow', 'thunderstorm'].includes(category);
    const direction = COMPASS.indexOf(String(station.windDirection ?? '').toUpperCase());

    const tMin = inRange(station.tempMin, -60, 60);
    const tMax = inRange(station.tempMax, -60, 60);
    // A gauge under snow or ice says little, and one that reports rain into dry air is
    // broken, so rain is only read above freezing and in humid air.
    const gaugeReliable = t > 1 && (humidity === null || humidity >= 60);
    // The day's extremes are only believed if the current temperature lies between them.
    const extremesValid = tMin !== null && tMax !== null && tMin <= t + 0.5 && tMax >= t - 0.5;

    return {
        t,
        feel: feelsLike(t, wind),
        humidity,
        dewPoint: humidity === null ? null : dewPointOf(t, humidity),
        wind,
        beaufort: wind === null ? null : beaufortOf(wind),
        direction: direction >= 0 ? direction : null,
        adriatic: isAdriatic(station.lat, station.lon),
        kosavaRegion: isKosavaRegion(station.lat, station.lon),

        month, day, hour, part, season,
        coldSeason: month >= 10 || month <= 3,
        isDay, isDark,
        isDawn: !isDay && !isDark && sun.beforeNoon,
        isDusk: !isDay && !isDark && !sun.beforeNoon,
        sunLow: isDay && sun.elevation <= 6,
        sunRising: sun.beforeNoon,
        sunHigh: sun.elevation > 10,
        fullMoon: isFullMoon(now),

        weather,
        sky: ['clear', 'partly_cloudy', 'cloudy'].includes(category) ? category : null,
        fog: category === 'fog',
        precip: isPrecip ? category : null,
        wet: isPrecip || category === 'fog',

        change24: inRange(station.tempChange24h, -40, 40),
        trend: inRange(station.tempTrend, -15, 15),
        tMin: extremesValid ? tMin : null,
        tMax: extremesValid ? tMax : null,
        gustMax: inRange(station.gustMax, 0, 75),
        uv: inRange(station.uv, 0, 16),
        rain1h: gaugeReliable ? inRange(station.rain1h, 0, 200) : null,
        rain6h: gaugeReliable ? inRange(station.rain6h, 0, 500) : null,
        rainDay: gaugeReliable ? inRange(station.rainDay, 0, 800) : null,
        rainNearby: rainNearby(station, stations, now.getTime()),
    };
}

// =============================================================================
// PRIMARY FACET: SKY, FOG, PRECIPITATION
// =============================================================================

/**
 * @typedef {Object} Primary
 * @property {string[]} plain - Complete descriptions: "Nebo bez oblačka"
 * @property {string[]} heads - Phrases that take a continuation: "Vedro" + " uz buru"
 * @property {string[]} advs - Adverbs that pair with other adverbs: "vedro i hladno"
 * @property {Adj[]} adjs - Adjectives for the part of day: "vedra noć"
 * @property {Noun|null} noun - For "sunce i mraz" and "hladna kiša"
 * @property {string[]} [inTime] - Phrases that follow the part of day: "jutro" +
 *           " u magli"
 */

/** @returns {Primary} */
function skyFacet(ctx) {
    const light = ctx.isDay ? 'day' : ctx.isDark ? 'dark' : 'twilight';
    const pretežno = a => modified('pretežno', a);
    const djelomice = a => modified('djelomice', a);
    const promjenljivo = modified('promjenljivo', ADJ.oblačan);
    let plain, adjs, inTime, name = null;

    if (ctx.sky === 'clear' && !ctx.weather.mostly) {
        inTime = ['bez oblačka'];
        if (light === 'day') {
            plain = ['Vedro', 'Sunčano', 'Vedro i sunčano', 'Vedro nebo', 'Nebo bez oblačka',
                     'Sunce sja', 'Plavo nebo'];
            adjs = [ADJ.vedar, ADJ.sunčan];
            name = noun('sunce', 'n');
        } else if (light === 'dark') {
            plain = ['Vedro', 'Vedro nebo', 'Zvjezdano nebo', 'Nebo puno zvijezda',
                     'Nebo bez oblačka', 'Zvijezde sjaje', 'Nebo posuto zvijezdama'];
            adjs = [ADJ.vedar, ADJ.bistar, ADJ.zvjezdan];
            name = noun('zvijezde', 'f');
            if (ctx.fullMoon) plain.push('Mjesečina', 'Noć punog Mjeseca', 'Vedro uz pun Mjesec');
        } else {
            plain = ['Vedro', 'Vedro nebo', 'Nebo bez oblačka'];
            adjs = [ADJ.vedar];
        }
    } else if (ctx.sky === 'clear') {
        inTime = ['uz poneki oblak'];
        if (light === 'day') {
            plain = ['Pretežno vedro', 'Pretežno sunčano', 'Većinom sunčano',
                     'Uglavnom sunčano', 'Sunčano uz poneki oblak', 'Vedro uz poneki oblak'];
            adjs = [pretežno(ADJ.vedar), pretežno(ADJ.sunčan), ADJ.sunčan];
            name = noun('sunce', 'n');
        } else {
            plain = ['Pretežno vedro', 'Uglavnom vedro', 'Vedro uz poneki oblak'];
            adjs = [pretežno(ADJ.vedar), ADJ.vedar];
            if (light === 'dark') name = noun('zvijezde', 'f');
        }
    } else if (ctx.sky === 'partly_cloudy') {
        if (light === 'day') {
            plain = ['Djelomice sunčano', 'Promjenljivo oblačno', 'Umjereno oblačno',
                     'Djelomice oblačno', 'Sunce i oblaci', 'Malo sunca, malo oblaka',
                     'Sunčana razdoblja', 'Sunce kroz oblake',
                     'Sunce proviruje iza oblaka', 'Sunce se probija kroz oblake'];
            inTime = ['uz sunce i oblake'];
            adjs = [djelomice(ADJ.sunčan), promjenljivo, modified('umjereno', ADJ.oblačan)];
        } else {
            plain = ['Djelomice vedro', 'Promjenljivo oblačno', 'Umjereno oblačno',
                     'Djelomice oblačno', 'Poneki oblak'];
            adjs = [djelomice(ADJ.vedar), promjenljivo, modified('umjereno', ADJ.oblačan)];
            if (light === 'dark') plain.push('Zvijezde i oblaci');
        }
        name = noun('oblaci', 'm');
    } else {
        plain = ['Oblačno', 'Pretežno oblačno', 'Potpuno oblačno', 'Tmurno', 'Sivo',
                 'Sivo nebo', 'Olovno nebo', 'Sivilo', 'Gusta naoblaka',
                 'Oblaci prekrivaju nebo'];
        if (light === 'day') plain.push('Bez sunca');
        inTime = ['pod oblacima'];
        adjs = [ADJ.oblačan, ADJ.tmuran, ADJ.siv, ADJ.sumoran, pretežno(ADJ.oblačan)];
        name = noun('oblaci', 'm');
    }
    // "Bistra noć" and "zvjezdana noć" work better with a noun than on their own.
    const advs = adjs.filter(a => a !== ADJ.bistar && a !== ADJ.zvjezdan).map(a => a.n);
    const heads = advs.map(cap);
    // Leave room for a fact even when "promjenljivo oblačno" would crowd it out.
    if (ctx.sky === 'partly_cloudy') {
        if (ctx.isDay) heads.push('Malo sunca', 'Sunce i oblaci');
        else heads.push('Poneki oblak');
    }
    return { plain, heads, advs, adjs, noun: name, inTime };
}

/** @returns {Primary} */
function fogFacet(ctx) {
    const plain = ['Magla', 'Maglovito', 'Maglovito vrijeme', 'U magli', 'Sve je u magli',
                   'Magla posvuda', 'Sve je obavila magla', 'Smanjena vidljivost'];
    if (ctx.t < 0) plain.push('Ledena magla', 'Magla i mraz');
    if (ctx.t <= 0 && ctx.weather.rime) plain.push('Magla i inje', 'Magla s injem');
    return {
        plain,
        heads: ['Magla', 'Maglovito'],
        advs: ['maglovito'],
        adjs: [ADJ.maglovit],
        noun: noun('magla', 'f'),
        inTime: ['u magli', 's maglom'],
    };
}

/** @returns {Primary} */
function precipitationFacet(ctx) {
    const { intensity, freezing, hail, showers } = ctx.weather;
    const strong = ctx.beaufort !== null && ctx.beaufort >= 5;

    // Keep freezing explicit even in combinations. "Kišovito" or "kišan dan" would
    // lose the most important part of the report.
    if (freezing) {
        const [type, acc] = ctx.precip === 'rain' ? ['kiša', 'kišu'] : ['rosulja', 'rosulju'];
        const ice = `Ledena ${type}`;
        return {
            plain: [ice, `${cap(type)} koja se ledi`, `${cap(type)} se ledi na tlu`,
                    `Pada ledena ${type}`],
            heads: [ice], advs: [], adjs: [], noun: null,
            inTime: [`uz ledenu ${acc}`],
        };
    }

    if (ctx.precip === 'thunderstorm') {
        const plain = hail
            ? ['Grmljavina s tučom', 'Nevrijeme s tučom', 'Tuča', 'Tuča i grmljavina',
               'Pljusak s tučom']
            : ['Grmljavina', 'Grmi', 'Grmi i sijeva', 'Sijeva i grmi', 'Munje i gromovi',
               'Munje paraju nebo', 'Nevrijeme', 'Grmljavinsko nevrijeme',
               'Grmljavinski pljusak', 'Pljusak s grmljavinom', 'Kiša s grmljavinom'];
        return {
            plain,
            heads: hail ? ['Tuča', 'Nevrijeme s tučom'] : ['Grmljavina', 'Nevrijeme', 'Grmi'],
            advs: [],
            adjs: hail ? [] : [ADJ.olujan],
            noun: noun(hail ? 'tuča' : 'grmljavina', 'f'),
            inTime: hail ? ['s tučom'] : ['uz grmljavinu', 's grmljavinom'],
        };
    }

    if (ctx.precip === 'snow') {
        let plain, heads;
        if (intensity === 'heavy') {
            plain = ['Jak snijeg', 'Obilan snijeg', 'Gust snijeg', 'Snijeg zatrpava'];
            heads = ['Jak snijeg', 'Obilan snijeg'];
            if (strong) plain.push('Mećava', 'Snježna mećava', 'Vije snijeg');
        } else if (intensity === 'light') {
            plain = ['Slab snijeg', 'Lagani snijeg', 'Sitan snijeg', 'Prši snijeg', 'Pahulje',
                     'Poneka pahulja', 'Pomalo sniježi', 'Lagano sniježi'];
            if (!strong) plain.push('Pahulje lepršaju', 'Snijeg tiho pada');
            heads = ['Slab snijeg', 'Pomalo sniježi'];
        } else {
            plain = ['Snijeg', 'Pada snijeg', 'Snijeg pada', 'Sniježi', 'Umjeren snijeg'];
            heads = ['Snijeg', 'Pada snijeg', 'Sniježi'];
        }
        if (showers) plain.push('Snježni pljusak', 'Snijeg na mahove');
        if (ctx.t >= 1) plain.push('Mokar snijeg', 'Susnježica');
        return {
            plain, heads, advs: [], adjs: [ADJ.snježan], noun: noun('snijeg', 'm'),
            inTime: ['uz snijeg', 'sa snijegom'],
        };
    }

    // Even "vlažno jutro" would lose the distinction between drizzle and damp air.
    if (ctx.precip === 'drizzle') {
        return {
            plain: ['Rosulja', 'Rominja', 'Rosi', 'Pada rosulja', 'Sipi rosulja',
                    'Sivo, rosi', 'Sitno rosi'],
            heads: ['Rosulja', 'Rominja', 'Rosi'], advs: [], adjs: [],
            noun: noun('rosulja', 'f'),
            inTime: ['uz rosulju'],
        };
    }

    // Rain
    const rainy = { advs: ['kišovito'], adjs: [ADJ.kišan, ADJ.kišovit] };
    let plain, heads;
    if (showers) {
        if (intensity === 'heavy') {
            plain = ['Jak pljusak', 'Obilan pljusak', 'Prolom oblaka', 'Pljušti',
                     'Lije kao iz kabla'];
            heads = ['Jak pljusak', 'Pljušti'];
        } else if (intensity === 'light') {
            plain = ['Slab pljusak', 'Prolazni pljusak', 'Kratkotrajni pljusak',
                     'Kiša na mahove', 'Povremena kiša'];
            heads = ['Slab pljusak'];
        } else {
            plain = ['Pljusak', 'Pljuskovi', 'Pljusak kiše', 'Pljušti', 'Kiša na mahove'];
            heads = ['Pljusak'];
        }
        return {
            plain, heads, ...rainy, noun: noun('pljusak', 'm'),
            inTime: ['uz pljuskove', 's pljuskovima'],
        };
    }
    if (intensity === 'heavy') {
        plain = ['Jaka kiša', 'Obilna kiša', 'Lije', 'Kiša lije', 'Pljušti',
                 'Lije kao iz kabla', 'Kiša nemilice pada'];
        heads = ['Jaka kiša', 'Obilna kiša', 'Lije'];
    } else if (intensity === 'light') {
        plain = ['Slaba kiša', 'Lagana kiša', 'Kišica', 'Pomalo kiši', 'Kiši', 'Kišovito',
                 'Pada slaba kiša', 'Kišno'];
        heads = ['Slaba kiša', 'Kišica', 'Pomalo kiši'];
    } else {
        plain = ['Kiša', 'Pada kiša', 'Kiša pada', 'Kiši', 'Kišovito', 'Kišno',
                 'Umjerena kiša', 'Kišno vrijeme'];
        heads = ['Kiša', 'Pada kiša'];
    }
    if (ctx.rain1h >= 0.4 && ctx.rain6h >= 3 && ctx.rain6h >= 2 * ctx.rain1h) {
        plain.push('Kiša ne prestaje', 'Kiša pada satima');
    }
    return {
        plain, heads: [...heads, 'Kišovito'], ...rainy, noun: noun('kiša', 'f'),
        inTime: ['uz kišu', 's kišom'],
    };
}

/** @returns {Primary|null} null without weather conditions */
function primaryFacet(ctx) {
    if (ctx.precip) return precipitationFacet(ctx);
    if (ctx.fog) return fogFacet(ctx);
    if (ctx.sky) return skyFacet(ctx);
    return null;
}

// =============================================================================
// TEMPERATURE FACET
// =============================================================================

/**
 * @returns {{adjs: Adj[], advs: string[], alone: string[], noun: string|null,
 *            salience: number, urgency: number}} With precipitation or fog, adjectives
 *          that praise the weather are left out.
 */
function temperatureFacet(ctx) {
    const { t, feel } = ctx;
    const muggy = t >= 24 && ctx.dewPoint !== null && ctx.dewPoint >= 18;
    // Frost is a matter of the air temperature, the other cold words of how it feels.
    const frost = t <= -1 && ctx.precip !== 'rain' && ctx.precip !== 'drizzle'
        && ctx.precip !== 'thunderstorm';

    let adjs = [];
    if (feel <= -4) adjs.push(ADJ.leden);
    if (frost && !ctx.wet) adjs.push(ADJ.mrazan);
    if (feel > -12 && feel <= 2) adjs.push(ADJ.studen);
    if (feel > -7 && feel <= 7) adjs.push(ADJ.hladan);
    if (feel > 3 && feel <= 12) adjs.push(ADJ.prohladan);
    // The same temperature is fresh in the warm half of the year, mild in the cold one.
    if (feel > 8 && feel <= (ctx.coldSeason ? 13 : 17)) adjs.push(ADJ.svjež);
    if (feel > (ctx.coldSeason ? 9 : 13) && feel <= 19 && (ctx.coldSeason || !ctx.isDay)) {
        adjs.push(ADJ.blag);
    }
    if (feel >= 17 && feel <= 26 && !muggy) adjs.push(ADJ.ugodan);
    if (t >= 20 && t < 31) adjs.push(ADJ.topao);
    if (t >= 29) adjs.push(ADJ.vruć);
    if (t >= 35) adjs.push(ADJ.vreo);
    if (muggy) adjs.push(ADJ.sparan);
    if (ctx.wet) adjs = adjs.filter(a => !a.pleasant);

    const advs = adjs.map(a => a.n);
    if (feel <= -1) advs.push('vrlo hladno');
    if (t >= 27 && t < 31) advs.push('vrlo toplo');
    if (t >= 34) advs.push('vrlo vruće');
    if (t >= 22 && t <= 27 && !ctx.wet && !muggy) advs.push('ugodno toplo');

    // "Hladno je", but not "ugodno toplo je": the verb follows the first word.
    const alone = advs.flatMap(a =>
        [a, ...(a.includes(' ') ? [] : [`${a} je`]), `vani je ${a}`, `${a} vrijeme`]);
    if (ctx.season) {
        const [adverb, fitting] = SEASON_ADVERB.get(ctx.season);
        for (const a of adjs) if (fitting.includes(a)) alone.push(`${adverb} ${a.n}`);
    }
    if (t <= -8) alone.push('Debeli minus', 'Jak mraz');
    if (t <= -4) alone.push('Mraz steže');
    if (t < 0) alone.push('Ispod nule', 'U minusu', 'Temperatura ispod nule');
    if (frost) alone.push('Mraz');
    if (Math.abs(t) <= 1) alone.push('Oko nule', 'Temperatura oko nule');
    if (t > 0 && t <= 2) alone.push('Tek iznad nule');
    if (t >= 30) alone.push('Vrućina');
    if (t >= 34) alone.push('Velika vrućina');
    if (muggy) alone.push('Sparina');

    let name = null;
    if (frost && t <= -2) name = 'mraz';
    else if (muggy) name = 'sparina';
    else if (t >= 31 && !ctx.wet) name = 'vrućina';

    return {
        adjs, advs, alone, noun: name,
        salience: feel <= -5 || t >= 32 ? 1.5 : feel > 9 && feel < 21 ? 0.7 : 1,
        urgency: t <= -10 || t >= 36 ? 0.4 : 0,
    };
}

// =============================================================================
// WIND FACET
// =============================================================================

/**
 * The local name of the wind, if its direction, the region and the season give it one.
 * @returns {Noun|null}
 */
function localWind(ctx) {
    if (ctx.direction === null) return null;
    const point = COMPASS[ctx.direction];
    const b = ctx.beaufort;
    if (ctx.adriatic && b >= 2) {
        if (['NNE', 'NE', 'ENE'].includes(point)) return LOCAL_WIND.bura;
        if (['ESE', 'SE', 'SSE'].includes(point)) return LOCAL_WIND.jugo;
        if (point === 'N' && b >= 3) return LOCAL_WIND.tramontana;
        if (['SW', 'WSW'].includes(point) && b >= 4) return LOCAL_WIND.lebić;
        // The summer sea breeze of fair afternoons
        if (['WNW', 'NW', 'NNW'].includes(point) && b <= 5 && ctx.month >= 5 && ctx.month <= 9
                && ctx.isDay && ctx.hour >= 11 && !ctx.wet) {
            return LOCAL_WIND.maestral;
        }
    }
    if (ctx.kosavaRegion && b >= 3 && ctx.coldSeason && ['ESE', 'SE', 'SSE'].includes(point)) {
        return LOCAL_WIND.košava;
    }
    return null;
}

/** Wind salience by Beaufort force: how much the wind deserves a mention. */
const WIND_SALIENCE = [0.3, 0.3, 0.45, 0.7, 1.4, 2.4, 3.5, 4.5, 5];

/** Wind urgency by Beaufort force: the share of weight taken from texts without it. */
const WIND_URGENCY = [0, 0, 0, 0, 0.3, 0.6, 0.85, 0.9];

/** No urgency takes more than this share, so that some variety is always left. */
const MAX_URGENCY = 0.9;

/**
 * @returns {{beaufort: number, local: Noun|null, uz: string[], verbs: string[],
 *            nouns: string[], advs: string[], adjs: Adj[], salience: number,
 *            urgency: number}|null} null if the wind is not measured.
 *          `uz` holds "uz buru" continuations, `verbs` clauses that follow a comma
 *          ("puše bura", "bez vjetra") and `nouns` noun phrases for "sunce i bura".
 */
function windFacet(ctx) {
    if (ctx.wind === null) return null;
    const b = ctx.beaufort;
    const facet = {
        beaufort: b, local: null, uz: [], verbs: [], nouns: [], advs: [], adjs: [],
        salience: WIND_SALIENCE[Math.min(b, WIND_SALIENCE.length - 1)],
        urgency: WIND_URGENCY[Math.min(b, WIND_URGENCY.length - 1)],
    };

    if (b === 0) {
        facet.advs.push('mirno');
        facet.verbs.push('bez vjetra');
        facet.adjs.push(ADJ.miran);
        if (ctx.isDark) {
            facet.advs.push('tiho');
            facet.adjs.push(ADJ.tih);
        }
        return facet;
    }

    const local = localWind(ctx);
    facet.local = local;
    if (b <= 2 && !local) {
        const breeze = b === 1 ? LAHOR : POVJETARAC;
        facet.uz.push(`uz ${breeze.acc}`);
        facet.nouns.push(breeze.nom);
        if (b === 2) facet.verbs.push('pirka povjetarac');
        return facet;
    }

    let strength;
    if (b <= 3) strength = ADJ.slab;
    else if (b === 4) strength = ADJ.umjeren;
    else if (b === 5) strength = local ? ADJ.jak : ADJ.umjerenoJak;
    else if (b === 6) strength = ADJ.jak;
    else if (b === 7) strength = ADJ.žestok;
    else if (b <= 9) strength = ADJ.olujni;
    else strength = ADJ.orkanski;

    let names;
    if (local) names = [local];
    else if (ctx.direction === null) names = [VJETAR];
    else names = [VJETAR, ...SECTOR_WIND[Math.round(ctx.direction / 2) % 8]];

    for (const name of names) {
        const phrase = `${strength[name.g]} ${name.nom}`;
        const accusative = name.g === 'f' ? feminineAccusative(strength) : strength[name.g];
        facet.uz.push(`uz ${accusative} ${name.acc}`);
        facet.verbs.push(`puše ${phrase}`);
        facet.nouns.push(phrase);
    }
    if (local) {
        facet.uz.push(`uz ${local.acc}`);
        facet.verbs.push(`puše ${local.nom}`);
        facet.nouns.push(local.nom);
        facet.salience *= 1.4;
        facet.urgency = Math.min(MAX_URGENCY, facet.urgency + 0.15);
    }
    // Keep "vjetrovit dan" even on the coast, but let "uz buru" take the place of
    // "i vjetrovito" when the wind has a name.
    if (b >= 4) facet.adjs.push(ADJ.vjetrovit);
    if (!local) {
        if (b >= 4) facet.advs.push('vjetrovito');
        if (b >= 6) facet.advs.push('vrlo vjetrovito');
    }
    return facet;
}

/** Texts about wind and temperature together: "Hladno uz buru", "Ledena bura". */
function windWithTemperature(ctx, wind, temp) {
    const texts = [];
    for (const ta of temp.advs) {
        for (const uz of wind.uz) texts.push(`${ta} ${uz}`);
        for (const wa of wind.advs) texts.push(`${ta} i ${wa}`, `${wa} i ${ta}`);
    }
    const b = wind.beaufort;
    if (wind.local === LOCAL_WIND.bura && ctx.t <= 3) texts.push('Ledena bura');
    if (b >= 4 && ctx.feel <= 6) texts.push('Hladan vjetar');
    if (b >= 4 && ctx.feel <= -3) texts.push('Leden vjetar', 'Vjetar ledi lice');
    if (wind.local !== LOCAL_WIND.maestral) {
        if (b >= 3 && ctx.t >= 26 && ctx.t < 32) texts.push('Topao vjetar');
        if (b >= 3 && ctx.t >= 32) texts.push('Vruć vjetar');
    }
    return texts;
}

// =============================================================================
// TIME FACET
// =============================================================================

/**
 * Texts built on the part of the day: "Vedra noć", "Hladno jutro", "Vedra i hladna noć",
 * "Tmuran jesenski dan", "Hladno jutro u magli". Each kind goes into the group it belongs
 * to by the facets it mentions.
 *
 * @returns {{primary: string[], primaryTemp: string[], primaryWind: string[],
 *            temp: string[], windTemp: string[]}}
 */
function timeForms(ctx, primary, temp, wind) {
    const out = { primary: [], primaryTemp: [], primaryWind: [], temp: [], windTemp: [] };
    const nouns = [ctx.part];
    if (ctx.isDay && ctx.hour >= 9 && ctx.hour < 17) nouns.push(PART.dan);
    const skyAdjs = primary?.adjs ?? [];
    const windAdjs = wind?.adjs ?? [];
    const season = ctx.season;

    for (const { nom, g } of nouns) {
        for (const sa of skyAdjs) {
            out.primary.push(`${sa[g]} ${nom}`);
            if (season) out.primary.push(`${sa[g]} ${season[g]} ${nom}`);
            for (const ta of temp.adjs) {
                out.primaryTemp.push(`${sa[g]} i ${ta[g]} ${nom}`, `${ta[g]} i ${sa[g]} ${nom}`);
            }
            for (const wa of windAdjs) out.primaryWind.push(`${sa[g]} i ${wa[g]} ${nom}`);
        }
        for (const phrase of primary?.inTime ?? []) {
            out.primary.push(`${nom} ${phrase}`);
            for (const ta of temp.adjs) out.primaryTemp.push(`${ta[g]} ${nom} ${phrase}`);
            for (const wa of windAdjs) out.primaryWind.push(`${wa[g]} ${nom} ${phrase}`);
        }
        for (const ta of temp.adjs) {
            out.temp.push(`${ta[g]} ${nom}`);
            if (season) out.temp.push(`${ta[g]} ${season[g]} ${nom}`);
            for (const wa of windAdjs) out.windTemp.push(`${wa[g]} i ${ta[g]} ${nom}`);
        }
    }
    // Daybreak: "Sviće vedar dan"
    if (ctx.isDawn) {
        for (const sa of skyAdjs) out.primary.push(`sviće ${sa.m} dan`);
        for (const ta of temp.adjs) out.temp.push(`sviće ${ta.m} dan`);
    }
    return out;
}

/**
 * Descriptions specific to a combination of conditions. Give each set its own share
 * so a brief event like sunset stands out among the many forms of "vedro i toplo".
 */
function addObservations(ctx, temp, wind, add) {
    const time = (...texts) => add(1, ['primary', 'time'], texts);
    const temperature = (...texts) => add(1, ['primary', 'temp'], texts);
    const calm = (...texts) => add(1, ['primary', 'wind'], texts);

    if (ctx.fog) {
        if (ctx.isDawn) time('Dan se budi u magli', 'Svitanje u magli', 'Sviće u magli');
        if (ctx.isDusk) time('Spušta se maglovita večer', 'Suton u magli');
    }
    if (ctx.sky === 'cloudy' && wind?.beaufort === 0) {
        calm('Pod oblacima, bez daška vjetra');
    }
    if (ctx.sky !== 'clear') return;

    if (ctx.isDawn) time('Vedra zora', 'Vedro svitanje', 'Rađa se vedar dan');
    if (ctx.isDusk) {
        time('Vedar suton', 'Pada vedra večer');
        if (!ctx.weather.mostly) time('Suton bez oblačka');
    }
    if (ctx.sunLow) {
        time('Sunce nisko nad obzorom', ctx.sunRising
            ? 'Vedro, sunce izlazi' : 'Vedro, sunce na zalasku');
    }
    if (ctx.isDark && (ctx.part === PART.večer || ctx.part === PART.noć)) {
        const { nom, g } = ctx.part;
        time(`${nom} pod zvijezdama`);
        add(1, ['primary', 'temp', 'time'],
            temp.adjs.map(a => `${a[g]} ${nom} pod zvijezdama`));
        if (ctx.t <= -8) temperature('Zvijezde i ljuti mraz');
        if (ctx.t <= -2 && ctx.fullMoon && !ctx.weather.mostly) {
            temperature('Mjesečina i mraz');
        }
    }
    if (temp.adjs.includes(ADJ.sparan)) temperature('Vedro, ali sparno');
    if (ctx.part === PART.večer && ctx.t >= 29 && ctx.trend !== null && ctx.trend >= 0) {
        add(1, ['primary', 'temp', 'time', 'trend'], ['Vedro, vrućina ne popušta']);
    }
    if (!ctx.isDay) return;

    if (ctx.t <= 4) temperature('Sunce sja, ali ne grije');
    if (ctx.t >= 30 && ctx.sunHigh) temperature('Sunce prži', 'Sunce peče');
    if (ctx.t >= 15 && (ctx.month === 12 || ctx.month <= 2)) {
        temperature('Sunčano, gotovo proljetno');
    }
    if (wind?.beaufort === 0) calm('Sunčano, ni daška vjetra');
    if (wind && wind.beaufort >= 4 && ctx.feel <= 2) {
        const cold = ['Sunčano, a na vjetru zima'];
        if (wind.local === LOCAL_WIND.bura && wind.beaufort >= 5) {
            cold.push('Sunce sja, bura reže', 'Sunčano, a na buri zima');
        }
        add(1, ['primary', 'temp', 'wind'], cold);
    }
}

// =============================================================================
// FACTS
// =============================================================================

/**
 * @typedef {Object} Fact
 * @property {number} weight - Weight of the group of texts that mention it
 * @property {string[]} tags - Facets it mentions
 * @property {string[]} tails - Continuations of a head that states the conditions or the
 *           temperature, with their separator: ", hladnije nego jučer", " nakon kiše"
 * @property {number} [urgency] - See the module comment; applies to its first tag
 * @property {string[]} extra - Complete descriptions specific to the fact
 */

/**
 * Events that tell something about the weather now. What it was like earlier in the day,
 * how the station compares to others, a forecast-like hint such as the pressure trend,
 * or that nothing has changed, are not facts: they do not say what it is like outside.
 * @returns {Fact[]}
 */
function collectFacts(ctx, wind) {
    const facts = [];
    const fact = (weight, tags, tails, urgency = 0, extra = []) =>
        facts.push({ weight, tags, tails, urgency, extra });

    // A large change since the same time yesterday
    const change = ctx.change24;
    if (change !== null && Math.abs(change) >= 6) {
        const size = Math.abs(change);
        const word = change < 0 ? 'hladnije' : 'toplije';
        const verb = change < 0 ? 'zahladilo' : 'zatoplilo';
        if (size >= 9) {
            fact(3, ['change'], [`, znatno ${word} nego jučer`,
                `, ${degrees(size)} ${word} nego jučer`, `, jako ${verb}`, `, ${verb}`]);
        } else {
            fact(2, ['change'],
                [`, osjetno ${word} nego jučer`, `, ${word} nego jučer`, `, ${verb}`]);
        }
    }

    // Fast temperature change, in °C per hour. Mornings warm and evenings cool by a few
    // degrees an hour on any clear day, so the limits depend on the sun.
    const trend = ctx.trend;
    if (trend !== null) {
        if (trend <= (ctx.sunHigh ? -2 : -3.5)) {
            fact(2.5, ['trend'], [', naglo zahlađuje', ', temperatura naglo pada',
                                  ', sve hladnije']);
        } else if (trend >= (ctx.isDay ? 5 : 2)) {
            fact(2.5, ['trend'], [', naglo zatopljuje', ', temperatura naglo raste',
                                  ', sve toplije']);
        }
    }

    // A day that has stayed below zero
    if (ctx.tMax !== null && ctx.hour >= 14 && ctx.tMax < 0) {
        fact(1.5, ['extreme', 'temp'], [', cijeli dan u minusu']);
    }

    // Rain measured by the station's gauge and by those around it
    const { rain1h, rain6h, rainDay } = ctx;
    if (ctx.precip === 'rain' || ctx.precip === 'drizzle' || ctx.precip === 'thunderstorm') {
        if (rain1h >= 5) {
            fact(1.5, ['rain'], [`, ${millimeters(rain1h)} u sat vremena`]);
        }
        if (rainDay >= 10) {
            fact(1.0, ['rain'], [`, danas već ${millimeters(rainDay)}`]);
        }
    } else if (!ctx.precip) {
        const sun = ctx.sky === 'clear' && ctx.isDay
            ? ['Sunce nakon kiše', 'Nakon kiše sunce'] : [];
        if (rain1h >= RAIN_MIN_MM) {
            fact(rain1h >= 1 ? 3 : 2, ['rain'],
                [' nakon kiše', ', nedavno je kišilo', ', kišilo je'],
                rain1h >= 1 ? 0.75 : 0.3, sun);
        } else if (rain1h === 0 && rain6h >= 0.5) {
            fact(1.5, ['rain'], [' nakon kiše'], 0, sun);
        }
        if (ctx.rainNearby && !(rain1h > 0)) {
            fact(1.5, ['rain'], [', u okolici kiša', ', u blizini kiši']);
        }
    }

    // Strong gusts, while the wind is still blowing
    if (ctx.gustMax !== null && ctx.gustMax >= 14 && wind !== null && wind.beaufort >= 4) {
        const speed = `${Math.round(ctx.gustMax)}${NBSP}m/s`;
        fact(ctx.gustMax >= 20 ? 1.8 : 1.0, ['wind'], [`, udari do ${speed}`]);
    }

    // Strong sunshine, where the sky lets it through
    if (ctx.uv !== null && ctx.uv >= 8 && ctx.isDay && !ctx.wet && ctx.sky !== 'cloudy') {
        fact(1.2, ['uv'], [`, UV indeks ${Math.round(ctx.uv)}`]);
    }

    // Humidity
    const still = wind === null || wind.beaufort <= 2;
    if (ctx.humidity !== null && !ctx.wet) {
        if (ctx.humidity >= 93 && still && ctx.t < 24) {
            const tail = ctx.sky === 'partly_cloudy' ? ', vlažan zrak' : ' i vlažno';
            fact(0.5, ['humidity'], [tail]);
        } else if (ctx.humidity <= 30 && ctx.humidity >= 12 && ctx.t >= 12) {
            fact(0.5, ['humidity'], [', suh zrak']);
        }
    }

    return facts;
}

// =============================================================================
// IDIOMS
// =============================================================================

/**
 * Colloquial texts, each with the facets it states and the condition under which it
 * fits. `c` is the context, `b` the Beaufort force (0 if the wind is not measured) and
 * `w` the wind facet (possibly null). An idiom is used only if it states what every text
 * must: the primary when the weather conditions are known, the temperature otherwise.
 * Idioms that give advice or name an activity ("Vrijeme za jaknu") do not describe the
 * weather and have no place here.
 */
const QUIPS = [
    // Cold
    ['Zubato sunce', ['primary', 'temp'], c => c.sky === 'clear' && c.isDay && c.t <= 4],
    ['Ciča zima', ['temp'], c => c.t <= -7],
    ['Ljuta zima', ['temp'], c => c.t <= -5 && (c.month >= 11 || c.month <= 3)],
    ['Štipa za obraze', ['temp'], c => c.feel <= -3],

    // Mild
    ['Baš taman', ['temp'], c => c.t >= 20 && c.t <= 25],
    ['Ni vruće ni hladno', ['temp'], c => c.t >= 17 && c.t <= 23],
    ['Babje ljeto', ['primary', 'temp'],
        c => c.sky === 'clear' && c.isDay && c.t >= 18
            && (c.month === 10 || (c.month === 9 && c.day >= 20)
                || (c.month === 11 && c.day <= 10))],
    ['Proljeće usred zime', ['temp'],
        c => c.isDay && c.t >= 15 && (c.month === 12 || c.month <= 2)],
    ['Jesen usred ljeta', ['temp'],
        c => c.isDay && c.t <= 15 && c.month >= 6 && c.month <= 8 && c.hour >= 11 && c.hour < 18],
    ['Pravo aprilsko vrijeme', ['primary'], c => c.month === 4 && c.sky === 'partly_cloudy'],

    // Hot
    ['Pasja vrućina', ['temp'], c => c.t >= 33],
    ['Pakleno vruće', ['temp'], c => c.t >= 36],
    ['Topi se asfalt', ['temp'], c => c.t >= 35 && c.isDay],
    ['Zvizdan', ['primary', 'temp'],
        c => c.sky === 'clear' && c.isDay && c.t >= 30 && c.hour >= 11 && c.hour < 17],
    ['Upeklo je', ['primary', 'temp'], c => c.sky === 'clear' && c.isDay && c.t >= 30],
    ['Tropska noć', ['temp', 'time'], c => c.isDark && c.t >= 20 && (c.hour >= 23 || c.hour < 6)],

    // Sky
    ['Sunca ni za lijek', ['primary'], c => c.sky === 'cloudy' && c.isDay],

    // Wind
    ['Bura reže', ['wind', 'temp'],
        (c, b, w) => w?.local === LOCAL_WIND.bura && b >= 5 && c.t <= 6],
    ['Bura čisti nebo', ['primary', 'wind'],
        (c, b, w) => w?.local === LOCAL_WIND.bura && b >= 4 && c.sky === 'clear'],

    // Fog and precipitation
    ['Magla da je režeš', ['primary'], c => c.fog],
    ['Ne vidi se prst pred nosom', ['primary'], c => c.fog],
    ['Nebo se otvorilo', ['primary'],
        c => (c.precip === 'thunderstorm' && !c.weather.hail)
            || (c.precip === 'rain' && !c.weather.freezing && c.weather.intensity === 'heavy')],
    ['Vjetar čupa kišobrane', ['primary', 'wind'],
        (c, b) => c.precip === 'rain' && !c.weather.freezing && b >= 5],
];

// =============================================================================
// CANDIDATES
// =============================================================================

/**
 * @typedef {Object} DescriptionInput
 * @property {StationData} station - The station to describe
 * @property {WeatherConditions|null} [weather] - Weather conditions, if available
 * @property {Object<string, StationData>|null} [stations] - All stations of the source,
 *           for rain reported around the station
 * @property {Date} [now] - The current time (default: the device clock)
 */

/**
 * Lists every text that fits the situation, with the probability of it being chosen.
 *
 * @param {DescriptionInput} input
 * @returns {Array<{text: string, weight: number, tags: string[]}>} Weights sum to 1.
 *          `tags` name the facets a text mentions: 'primary', 'temp', 'wind', 'time',
 *          or the kind of a fact; idioms also carry 'quip'.
 */
export function weatherDescriptionCandidates(input) {
    const ctx = buildContext(input);
    const primary = primaryFacet(ctx);
    const temp = temperatureFacet(ctx);
    const wind = windFacet(ctx);
    const facts = collectFacts(ctx, wind);
    const time = timeForms(ctx, primary, temp, wind);
    const windSalience = wind?.salience ?? 0;

    const groups = [];
    const add = (weight, tags, texts) => groups.push({ weight, tags, texts });

    if (primary) {
        add(WEIGHT.plain, ['primary'], primary.plain);
        addObservations(ctx, temp, wind, add);

        // Primary with temperature
        const withTemp = [];
        const sunnyButCold = ctx.sky === 'clear' && ctx.isDay && ctx.feel <= 5;
        for (const sa of primary.advs) {
            for (const ta of temp.advs) {
                // Avoid stacking modifiers as in "umjereno oblačno, ugodno toplo".
                if (sa.includes(' ') && ta.includes(' ')) continue;
                withTemp.push(`${sa} i ${ta}`, `${sa}, ${ta}`, `${ta} i ${sa}`);
                if (sunnyButCold) withTemp.push(`${sa}, ali ${ta}`);
            }
        }
        if (primary.noun && temp.noun) {
            const { nom } = primary.noun;
            withTemp.push(`${nom} i ${temp.noun}`, `${temp.noun} i ${nom}`);
        }
        if (ctx.wet) {
            // In the manner of DHMZ's "slaba kiša, vjetrovito"
            for (const head of primary.heads) {
                for (const ta of temp.advs) withTemp.push(`${head}, ${ta}`);
            }
        }
        if (ctx.wet && primary.noun && ctx.precip !== 'snow' && !ctx.weather.hail) {
            // "Hladna kiša", "Jesenska magla", "Ljetna grmljavina"
            const { nom, g } = primary.noun;
            if (ctx.precip !== 'thunderstorm') {
                if (ctx.feel <= 7) withTemp.push(`${ADJ.hladan[g]} ${nom}`);
                if (ctx.t >= 18 && !ctx.fog) withTemp.push(`${ADJ.topao[g]} ${nom}`);
            }
            if (ctx.season) {
                add(WEIGHT.time * 0.2, ['primary', 'time'], [`${ctx.season[g]} ${nom}`]);
            }
        }
        add(WEIGHT.primaryTemp * temp.salience, ['primary', 'temp'], withTemp);

        // Primary with wind. Next to precipitation or fog a light wind is not worth the
        // words, except for calm in fog.
        const windFits = wind !== null && (!ctx.wet || wind.beaufort >= 4 || wind.local !== null
            || (ctx.fog && wind.beaufort === 0));
        if (windFits) {
            const withWind = [];
            for (const head of primary.heads) {
                for (const uz of wind.uz) withWind.push(`${head} ${uz}`);
                for (const verb of wind.verbs) withWind.push(`${head}, ${verb}`);
            }
            for (const sa of primary.advs) {
                for (const wa of wind.advs) {
                    withWind.push(`${sa} i ${wa}`, `${sa}, ${wa}`);
                    if (wind.beaufort > 0) withWind.push(`${wa} i ${sa}`);
                }
            }
            if (ctx.wet) {
                for (const head of primary.heads) {
                    for (const wa of wind.advs) withWind.push(`${head}, ${wa}`);
                }
            }
            if (primary.noun) {
                for (const name of wind.nouns) withWind.push(`${primary.noun.nom} i ${name}`);
            }
            add(WEIGHT.primaryWind * windSalience, ['primary', 'wind'], withWind);

            if (wind.beaufort >= 4) {
                const triple = [];
                const tail = wind.local ? `uz ${wind.local.acc}` : 'i vjetrovito';
                for (const sa of primary.advs) {
                    for (const ta of temp.advs) triple.push(`${sa}, ${ta} ${tail}`);
                }
                add(WEIGHT.triple * windSalience, ['primary', 'temp', 'wind'], triple);
            }
        }

        // Primary with the part of day
        add(WEIGHT.time * 0.45, ['primary', 'time'], time.primary);
        add(WEIGHT.time * 0.4, ['primary', 'temp', 'time'], time.primaryTemp);
        if (windFits) {
            add(WEIGHT.time * 0.3 * windSalience, ['primary', 'wind', 'time'], time.primaryWind);
        }
    } else {
        // Without weather conditions, the temperature carries every text.
        add(WEIGHT.tempAlone, ['temp'], temp.alone);
        add(WEIGHT.tempTime, ['temp', 'time'], time.temp);
        if (wind) {
            add(WEIGHT.windTemp * windSalience, ['temp', 'wind'],
                windWithTemperature(ctx, wind, temp));
            add(WEIGHT.windTempTime * windSalience, ['temp', 'wind', 'time'], time.windTemp);
        }
    }

    // A fact goes with the conditions, or with the temperature if they're unknown.
    const required = primary ? 'primary' : 'temp';
    for (const f of facts) {
        const paired = [...f.extra];
        for (const head of primary?.heads ?? temp.advs) {
            for (const tail of f.tails) paired.push(head + tail);
        }
        const tags = [required, ...f.tags.filter(t => t !== required)];
        add(f.weight * WEIGHT.factTail, tags, paired);
    }

    // Idioms that state what every text must
    const b = ctx.beaufort ?? 0;
    const quips = QUIPS.filter(([, tags, fits]) =>
        tags.includes(required) && fits(ctx, b, wind));
    const quipWeight = Math.min(WEIGHT.quipEach, WEIGHT.quips / quips.length);
    for (const [text, tags] of quips) add(quipWeight, [...tags, 'quip'], [text]);

    // Urgency: the share of weight taken from texts that leave a facet out
    const urgency = { temp: temp.urgency, wind: wind?.urgency ?? 0 };
    for (const f of facts) {
        if (f.urgency) urgency[f.tags[0]] = Math.max(urgency[f.tags[0]] ?? 0, f.urgency);
    }

    const byText = new Map();
    for (const group of groups) {
        const texts = [...new Set(group.texts.map(cap))].filter(text => text.length <= MAX_LENGTH);
        if (texts.length === 0 || !(group.weight > 0)) continue;
        let weight = Math.min(group.weight / texts.length, WEIGHT.textCap);
        for (const [tag, share] of Object.entries(urgency)) {
            if (!group.tags.includes(tag)) weight *= 1 - share;
        }
        for (const text of texts) {
            const known = byText.get(text);
            if (known) known.weight += weight;
            else byText.set(text, { text, weight, tags: group.tags });
        }
    }

    const candidates = [...byText.values()];
    const total = candidates.reduce((sum, c) => sum + c.weight, 0);
    for (const c of candidates) c.weight /= total;
    return candidates;
}

// =============================================================================
// MAIN GENERATION
// =============================================================================

/**
 * Generates a weather description in Croatian.
 *
 * @param {DescriptionInput} input
 * @param {() => number} [random] - Source of randomness in [0, 1)
 * @returns {string} Weather description
 */
export function generateWeatherDescription(input, random = Math.random) {
    const candidates = weatherDescriptionCandidates(input);
    let r = random();
    for (const candidate of candidates) {
        r -= candidate.weight;
        if (r < 0) return candidate.text;
    }
    return candidates[candidates.length - 1].text;
}
