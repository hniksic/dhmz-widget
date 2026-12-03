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
 * - facts: things worth a remark of their own, such as the change since yesterday, a
 *   fast temperature or pressure trend, measured rain, the day's extremes, or how the
 *   station compares to its neighbors
 *
 * weatherDescriptionCandidates() combines the facets into groups of complete texts: the
 * primary alone, the primary with temperature, the primary with wind, adjectives with
 * the part of day, single facts, and idioms. Each group has a weight that grows with how
 * remarkable its facets are, shared equally among its texts up to a cap per text. A facet
 * that should not go unmentioned (a strong wind, say) has an urgency, which scales down
 * the texts that leave it out. generateWeatherDescription() draws one text by weight.
 *
 * Variety comes from the number of texts that fit a situation, typically one to two
 * hundred, none of them likely: nothing is remembered between calls.
 *
 * With precipitation or fog as the primary, every text mentions it.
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
 * Neighbors, ranks and the rain shown on the map only consider measurements at most this
 * old (ms).
 */
const FRESH_MS = 60 * 60 * 1000;

/** Radius within which other stations count as the surroundings (km). */
const AROUND_KM = 30;

/** Fewest fresh stations for a claim about the whole map. */
const RANK_MIN_STATIONS = 50;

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
    tempAlone: 0.5,      // "Ispod nule"
    windAlone: 0.5,      // "Puše bura"; multiplied by the wind's salience
    windTemp: 0.4,       // "Hladno uz buru"; multiplied by the wind's salience
    factPair: 0.8,       // "Vedro, hladnije nego jučer", relative to the fact alone
    quips: 1.0,          // all idioms together
    quipEach: 0.2,       // but no single idiom more than this
    // No single text gets more than this, however few texts share its group's weight.
    textCap: 0.22,
    // Without weather conditions there is no primary, and these carry the text.
    tempAloneNoPrimary: 3.0,
    timeNoPrimary: 3.0,
    windNoPrimary: 2.5,  // multiplies windAlone and windTemp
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

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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
 * Seasons as adverbs that qualify a temperature word ("zimski hladno"), each with the
 * temperature adjectives it goes with.
 */
const SEASON_ADVERB = new Map([
    [ADJ.zimski, ['zimski', [ADJ.studen, ADJ.hladan]]],
    [ADJ.proljetni, ['proljetno', [ADJ.svjež, ADJ.blag, ADJ.ugodan, ADJ.topao]]],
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
 * Whether the station reports rain in the last hour. A gauge under snow or ice says
 * little, so only rain above freezing counts.
 */
export function reportsRain(station) {
    return station.rain1h >= RAIN_MIN_MM && station.temperature > 1;
}

/**
 * Compares the station with the other stations: with those around it at a similar,
 * higher and lower elevation, and with all of them by rank.
 *
 * @returns {{similarDiff: number|null, higherDiff: number|null, lowerDiff: number|null,
 *            rainNearby: boolean, coldRank: number|null, warmRank: number|null,
 *            windRank: number|null}} The diffs are in °C: this station minus the median
 *          of the similar ones, the median of the higher ones minus this station, and
 *          this station minus the median of the lower ones. Ranks are 0 for the most
 *          extreme station on the map.
 */
function surroundings(station, stations, nowMs) {
    const result = {
        similarDiff: null, higherDiff: null, lowerDiff: null, rainNearby: false,
        coldRank: null, warmRank: null, windRank: null,
    };
    if (!stations || !isFresh(station, nowMs)) return result;

    const others = Object.values(stations).filter(s =>
        s.name !== station.name && isFresh(s, nowMs) && Number.isFinite(s.temperature));

    if (others.length >= RANK_MIN_STATIONS) {
        const t = station.temperature;
        result.coldRank = others.filter(s => s.temperature < t).length;
        result.warmRank = others.filter(s => s.temperature > t).length;
        if (typeof station.windSpeed === 'number') {
            result.windRank = others.filter(s => s.windSpeed > station.windSpeed).length;
        }
    }

    const near = [];
    for (const s of others) {
        const km = nearbyDistance(station.lat, station.lon, s.lat, s.lon);
        if (km <= AROUND_KM) near.push({ s, km });
    }
    result.rainNearby = near.filter(({ s, km }) =>
        km <= RAIN_CONFIRM_KM && reportsRain(s)).length >= 2;

    const elevation = station.elevation;
    if (typeof elevation === 'number') {
        const temps = keep => near
            .filter(({ s }) => typeof s.elevation === 'number' && keep(s.elevation - elevation))
            .map(({ s }) => s.temperature);
        const similar = temps(d => Math.abs(d) <= 150);
        const higher = temps(d => d >= 250);
        const lower = temps(d => d <= -250);
        if (similar.length >= 4) result.similarDiff = station.temperature - median(similar);
        if (higher.length >= 2) result.higherDiff = median(higher) - station.temperature;
        if (lower.length >= 3) result.lowerDiff = station.temperature - median(lower);
    }
    return result;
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
        sunHigh: sun.elevation > 10,
        fullMoon: isFullMoon(now),

        weather,
        sky: ['clear', 'partly_cloudy', 'cloudy'].includes(category) ? category : null,
        fog: category === 'fog',
        precip: isPrecip ? category : null,
        wet: isPrecip || category === 'fog',

        change24: inRange(station.tempChange24h, -40, 40),
        trend: inRange(station.tempTrend, -15, 15),
        pressureTrend: inRange(station.pressureTrend, -6, 6),
        tMin: extremesValid ? tMin : null,
        tMax: extremesValid ? tMax : null,
        gustMax: inRange(station.gustMax, 0, 75),
        uv: inRange(station.uv, 0, 16),
        rain1h: gaugeReliable ? inRange(station.rain1h, 0, 200) : null,
        rain6h: gaugeReliable ? inRange(station.rain6h, 0, 500) : null,
        rainDay: gaugeReliable ? inRange(station.rainDay, 0, 800) : null,
        around: surroundings(station, stations, now.getTime()),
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
    let plain, adjs, name = null;

    if (ctx.sky === 'clear' && !ctx.weather.mostly) {
        if (light === 'day') {
            plain = ['Vedro', 'Sunčano', 'Vedro i sunčano', 'Vedro nebo', 'Nebo bez oblačka',
                     'Sunce sja', 'Plavo nebo'];
            adjs = [ADJ.vedar, ADJ.sunčan];
            name = noun('sunce', 'n');
        } else if (light === 'dark') {
            plain = ['Vedro', 'Vedro nebo', 'Zvjezdano nebo', 'Nebo puno zvijezda',
                     'Nebo bez oblačka'];
            adjs = [ADJ.vedar, ADJ.bistar, ADJ.zvjezdan];
            name = noun('zvijezde', 'f');
            if (ctx.fullMoon) plain.push('Mjesečina', 'Noć punog Mjeseca', 'Vedro uz pun Mjesec');
        } else {
            plain = ['Vedro', 'Vedro nebo', 'Nebo bez oblačka'];
            adjs = [ADJ.vedar];
        }
    } else if (ctx.sky === 'clear') {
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
                     'Sunčana razdoblja', 'Sunce kroz oblake'];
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
                 'Sivo nebo', 'Olovno nebo', 'Sivilo', 'Gusta naoblaka'];
        if (light === 'day') plain.push('Bez sunca');
        adjs = [ADJ.oblačan, ADJ.tmuran, ADJ.siv, ADJ.sumoran, pretežno(ADJ.oblačan)];
        name = noun('oblaci', 'm');
    }
    const advs = adjs.map(a => a.n);
    return { plain, heads: advs.map(cap), advs, adjs, noun: name };
}

/** @returns {Primary} */
function fogFacet(ctx) {
    const plain = ['Magla', 'Maglovito', 'Maglovito vrijeme', 'U magli', 'Sve je u magli',
                   'Magla posvuda', 'Magla i sumaglica', 'Smanjena vidljivost'];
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
    const rainy = { advs: ['kišovito'], adjs: [ADJ.kišan, ADJ.kišovit] };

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
            adjs: [ADJ.olujan],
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

    if (ctx.precip === 'drizzle') {
        if (freezing) {
            return {
                plain: ['Ledena rosulja', 'Rosulja koja se ledi', 'Poledica'],
                heads: ['Ledena rosulja'], ...rainy, noun: null,
                inTime: ['uz ledenu rosulju'],
            };
        }
        return {
            plain: ['Rosulja', 'Sitna kiša', 'Kišica', 'Rominja', 'Sipi kiša', 'Kiša rominja',
                    'Slaba kiša'],
            heads: ['Rosulja', 'Sitna kiša', 'Rominja'], ...rainy, noun: noun('rosulja', 'f'),
            inTime: ['uz rosulju', 'uz sitnu kišu'],
        };
    }

    // Rain
    if (freezing) {
        return {
            plain: ['Ledena kiša', 'Kiša koja se ledi', 'Poledica', 'Kiša se ledi na tlu'],
            heads: ['Ledena kiša'], ...rainy, noun: null,
            inTime: ['uz ledenu kišu'],
        };
    }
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
                 'Lije kao iz kabla'];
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
    if (feel >= 17 && feel <= 26) adjs.push(ADJ.ugodan);
    if (t >= 20 && t < 31) adjs.push(ADJ.topao);
    if (t >= 29) adjs.push(ADJ.vruć);
    if (t >= 35) adjs.push(ADJ.vreo);
    if (muggy) adjs.push(ADJ.sparan);
    if (ctx.wet) adjs = adjs.filter(a => !a.pleasant);

    const advs = adjs.map(a => a.n);
    if (ctx.season) {
        const [adverb, fitting] = SEASON_ADVERB.get(ctx.season);
        for (const a of adjs) if (fitting.includes(a)) advs.push(`${adverb} ${a.n}`);
    }
    if (feel <= -1) advs.push('vrlo hladno');
    if (t >= 27 && t < 31) advs.push('vrlo toplo');
    if (t >= 34) advs.push('vrlo vruće');
    if (t >= 22 && t <= 27 && !ctx.wet) advs.push('ugodno toplo');

    const alone = advs.flatMap(a => [a, `${a} je`, `vani je ${a}`, `${a} vrijeme`]);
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
 * @returns {{beaufort: number, local: Noun|null, alone: string[], uz: string[],
 *            verbs: string[], nouns: string[], advs: string[], adjs: Adj[],
 *            salience: number, urgency: number}|null} null if the wind is not measured.
 *          `uz` holds "uz buru" continuations, `verbs` clauses that follow a comma
 *          ("puše bura", "bez vjetra") and `nouns` noun phrases for "sunce i bura".
 */
function windFacet(ctx) {
    if (ctx.wind === null) return null;
    const b = ctx.beaufort;
    const facet = {
        beaufort: b, local: null, alone: [], uz: [], verbs: [], nouns: [], advs: [], adjs: [],
        salience: WIND_SALIENCE[Math.min(b, WIND_SALIENCE.length - 1)],
        urgency: WIND_URGENCY[Math.min(b, WIND_URGENCY.length - 1)],
    };

    if (b === 0) {
        facet.alone.push('Mirno', 'Bez vjetra', 'Bez daška vjetra', 'Tišina');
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
        facet.alone.push(breeze.nom);
        facet.uz.push(`uz ${breeze.acc}`);
        facet.nouns.push(breeze.nom);
        if (b === 1) {
            facet.alone.push('Gotovo bez vjetra', 'Tek lahor');
        } else {
            facet.alone.push('Lagani povjetarac', 'Pirka povjetarac');
            facet.verbs.push('pirka povjetarac');
        }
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
        facet.alone.push(phrase, `Puše ${phrase}`);
        facet.uz.push(`uz ${accusative} ${name.acc}`);
        facet.verbs.push(`puše ${phrase}`);
        facet.nouns.push(phrase);
    }
    if (local) {
        facet.alone.push(local.nom, `Puše ${local.nom}`);
        facet.uz.push(`uz ${local.acc}`);
        facet.verbs.push(`puše ${local.nom}`);
        facet.nouns.push(local.nom);
        facet.salience *= 1.4;
        facet.urgency = Math.min(MAX_URGENCY, facet.urgency + 0.15);
    }
    if (b >= 4) {
        facet.alone.push('Vjetrovito');
        facet.advs.push('vjetrovito');
        facet.adjs.push(ADJ.vjetrovit);
    }
    if (b >= 6) {
        facet.alone.push('Vrlo vjetrovito');
        facet.advs.push('vrlo vjetrovito');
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
    if (wind.local === LOCAL_WIND.maestral) texts.push('Maestral hladi', 'Osvježava maestral');
    if (b >= 4 && ctx.feel <= 6) texts.push('Hladan vjetar');
    if (b >= 4 && ctx.feel <= -3) texts.push('Leden vjetar', 'Vjetar ledi lice');
    if (wind.local !== LOCAL_WIND.maestral) {
        if (b >= 3 && ctx.t >= 26 && ctx.t < 32) texts.push('Topao vjetar');
        if (b >= 3 && ctx.t >= 32) texts.push('Vruć vjetar');
    }
    if (b >= 2 && b <= 3 && ctx.t >= 24 && ctx.isDay && !wind.local) {
        texts.push('Povjetarac osvježava');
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

// =============================================================================
// FACTS
// =============================================================================

/**
 * @typedef {Object} Fact
 * @property {number} weight - Weight of the group of its `alone` texts
 * @property {string[]} tags - Facets it mentions
 * @property {string[]} alone - Complete texts: "Hladnije nego jučer"
 * @property {string[]} tails - Continuations of a primary head, with their separator:
 *           ", hladnije nego jučer", " nakon kiše"
 * @property {number} [urgency] - See the module comment; applies to its first tag
 */

/** @returns {Fact[]} */
function collectFacts(ctx, wind) {
    const facts = [];
    const fact = (weight, tags, alone, tails = [], urgency = 0) =>
        facts.push({ weight, tags, alone, tails, urgency });

    // Change since the same time yesterday
    const change = ctx.change24;
    if (change !== null) {
        const size = Math.abs(change);
        const by = degrees(size);
        const word = change < 0 ? 'hladnije' : 'toplije';
        const verb = change < 0 ? 'zahladilo' : 'zatoplilo';
        if (size >= 9) {
            fact(3, ['change'],
                [`Znatno ${word} nego jučer`, `Puno ${word} nego jučer`,
                 `${by} ${word} nego jučer`, `Od jučer ${verb} za ${by}`],
                [`, znatno ${word} nego jučer`, `, ${by} ${word} nego jučer`]);
        } else if (size >= 6) {
            fact(2, ['change'],
                [`Osjetno ${word} nego jučer`, `${by} ${word} nego jučer`,
                 `${verb} od jučer`, `Od jučer ${verb} za ${by}`],
                [`, osjetno ${word} nego jučer`, `, ${word} nego jučer`]);
        } else if (size >= 3) {
            fact(1, ['change'],
                [`${word} nego jučer`, `Nešto ${word} nego jučer`, `${by} ${word} nego jučer`],
                [`, ${word} nego jučer`, `, nešto ${word} nego jučer`]);
        } else if (size < 0.8) {
            fact(0.35, ['change'],
                ['Temperatura kao jučer', 'Temperatura kao i jučer', 'Ni toplije ni hladnije'],
                [', temperatura kao jučer']);
        }
    }

    // Fast temperature change, in °C per hour. Mornings warm and evenings cool by a few
    // degrees an hour on any clear day, so the limits depend on the sun.
    const trend = ctx.trend;
    if (trend !== null) {
        const by = degrees(Math.abs(trend));
        if (trend <= (ctx.sunHigh ? -2 : -3.5)) {
            fact(2.5, ['trend'],
                ['Temperatura naglo pada', 'Naglo zahlađuje', 'Brzo zahlađuje',
                 `${by} manje u sat vremena`],
                [', naglo zahlađuje', ', temperatura naglo pada']);
        } else if (trend >= (ctx.isDay ? 5 : 2)) {
            fact(2.5, ['trend'],
                ['Temperatura naglo raste', 'Naglo zatopljuje', 'Brzo zatopljuje',
                 `${by} više u sat vremena`],
                [', naglo zatopljuje', ', temperatura naglo raste']);
        }
    }

    // Fast pressure change, in hPa per hour
    if (ctx.pressureTrend !== null && ctx.pressureTrend <= -1) {
        fact(1.5, ['pressure'],
            ['Tlak naglo pada', 'Barometar naglo pada', 'Tlak pada, nešto se sprema'],
            [', tlak naglo pada']);
    } else if (ctx.pressureTrend !== null && ctx.pressureTrend >= 1) {
        fact(1.5, ['pressure'], ['Tlak naglo raste', 'Barometar raste'], [', tlak raste']);
    }

    // The day's extremes
    if (ctx.tMin !== null) {
        const { t, tMin, tMax, hour } = ctx;
        if (hour >= 6 && hour <= 10) {
            const low = degrees(tMin);
            if (tMin <= -1 && t - tMin >= 2) {
                const alone = [`Jutros bilo ${low}`, `Jutros ${low}`, `Jutarnji minimum ${low}`];
                if (t > 0) alone.push('Jutros mraz');
                fact(1.2, ['extreme'], alone, [`, jutros bilo ${low}`]);
            } else if (t - tMin >= 6) {
                fact(0.8, ['extreme'],
                    [`Jutros bilo ${low}`, `Od jutros toplije za ${degrees(t - tMin)}`],
                    [`, jutros bilo ${low}`]);
            }
            if (hour <= 9 && tMin >= 20) {
                fact(1.5, ['extreme'], ['Za nama tropska noć', 'Noć bez osvježenja']);
            }
        }
        if (hour >= 13 && hour <= 17 && ctx.isDay && t >= tMax - 0.3 && tMax - tMin >= 4) {
            fact(0.6, ['extreme'], ['Najtopliji dio dana'], [', najtopliji dio dana']);
        }
        if (hour >= 17 && tMax - t >= 4) {
            const high = degrees(tMax);
            fact(0.8, ['extreme'],
                [`Danas bilo do ${high}`, `Dnevni maksimum ${high}`],
                [`, danas bilo do ${high}`]);
        }
        if (hour >= 14 && tMax < 0) {
            fact(1.5, ['extreme', 'temp'],
                ['Cijeli dan u minusu', 'Dan bez plusa', 'Danas bez plusa'],
                [', cijeli dan u minusu']);
        }
    }

    // Rain measured by the station's gauge and by those around it
    const { rain1h, rain6h, rainDay } = ctx;
    if (ctx.precip === 'rain' || ctx.precip === 'drizzle' || ctx.precip === 'thunderstorm') {
        if (rain1h >= 5) {
            fact(1.5, ['rain'], [], [`, ${millimeters(rain1h)} u sat vremena`]);
        }
        if (rainDay >= 10) {
            fact(1.0, ['rain'], [], [`, danas već ${millimeters(rainDay)}`]);
        }
    } else if (!ctx.precip) {
        if (rain1h >= 0.2) {
            const alone = ['Nedavno je kišilo', 'Kišomjer bilježi kišu',
                           'Kiša u zadnjih sat vremena', 'Mokro nakon kiše'];
            if (rain1h >= 1) alone.push(`${millimeters(rain1h)} kiše u sat vremena`);
            fact(rain1h >= 1 ? 3 : 2, ['rain'], alone,
                [' nakon kiše', ', nedavno je kišilo'], rain1h >= 1 ? 0.75 : 0.3);
        } else if (rain1h === 0 && rain6h >= 0.5) {
            fact(1.5, ['rain'],
                ['Kiša je prestala', 'Kiša je stala', 'Nakon kiše', 'Mokro nakon kiše'],
                [' nakon kiše']);
        } else if (rainDay >= 10) {
            fact(0.8, ['rain'],
                [`Danas palo ${millimeters(rainDay)} kiše`],
                [`, danas palo ${millimeters(rainDay)}`]);
        }
        if (ctx.around.rainNearby && !(rain1h > 0)) {
            fact(1.5, ['rain'],
                ['Kiša u okolici', 'U okolici kiši', 'Kiša u blizini', 'U blizini pada kiša'],
                [', u okolici kiša', ', u blizini kiši']);
        }
    }

    // Strongest gust of the day
    if (ctx.gustMax !== null && ctx.gustMax >= 14) {
        const speed = `${Math.round(ctx.gustMax)}${NBSP}m/s`;
        const windy = wind !== null && wind.beaufort >= 4;
        fact(ctx.gustMax >= 20 ? 1.8 : 1.0, ['wind'],
            [`Danas udari do ${speed}`, `Najjači udar danas ${speed}`],
            windy ? [`, udari do ${speed}`] : []);
    }

    // UV index
    if (ctx.uv !== null && ctx.uv >= 6 && ctx.isDay) {
        const index = Math.round(ctx.uv);
        const alone = [`UV indeks ${index}`];
        if (index >= 8) {
            alone.push('Jako UV zračenje', `Visok UV indeks: ${index}`,
                'Krema za sunčanje obavezna');
        }
        fact(index >= 8 ? 1.2 : 0.6, ['uv'], alone, [`, UV indeks ${index}`]);
    }

    // Humidity
    const still = wind === null || wind.beaufort <= 2;
    if (ctx.humidity !== null && !ctx.wet) {
        if (ctx.humidity >= 93 && still && ctx.feel <= 8) {
            fact(0.6, ['humidity', 'temp'],
                ['Vlažno i hladno', 'Hladno i vlažno', 'Vlaga se uvlači u kosti'],
                [' i vlažno']);
        } else if (ctx.humidity >= 93 && still && ctx.t < 24) {
            fact(0.4, ['humidity'], ['Vlažno', 'Velika vlaga u zraku'], [' i vlažno']);
        } else if (ctx.humidity <= 30 && ctx.humidity >= 12 && ctx.t >= 12) {
            fact(0.5, ['humidity'], ['Suh zrak', 'Zrak je suh'], [', suh zrak']);
        }
    }

    // Comparison with the surroundings
    const around = ctx.around;
    if (around.similarDiff !== null && Math.abs(around.similarDiff) >= 3) {
        const word = around.similarDiff < 0 ? 'hladnije' : 'toplije';
        fact(1.0, ['around'],
            [`${word} nego u okolici`, `${word} nego kod susjeda`,
             `${degrees(Math.abs(around.similarDiff))} ${word} nego u okolici`],
            [`, ${word} nego u okolici`]);
    }
    if (around.higherDiff !== null && around.higherDiff >= 1.5) {
        fact(1.3, ['around'],
            ['Na brdima toplije', 'Gore na brdima toplije', 'Inverzija: gore je toplije',
             'Temperaturna inverzija'],
            [', na brdima toplije']);
    }
    if (around.lowerDiff !== null && around.lowerDiff >= 1.5) {
        fact(1.3, ['around'],
            ['Toplije nego u nizini', 'Dolje u nizini hladnije', 'Iznad inverzije'],
            [', u nizini hladnije']);
    }

    // Rank on the whole map
    if (around.coldRank === 0) {
        fact(2.2, ['rank', 'temp'],
            ['Najhladnije na karti', 'Nigdje nije hladnije', 'Najhladnija postaja na karti'],
            [', najhladnije na karti']);
    } else if (around.coldRank !== null && around.coldRank <= 2) {
        fact(1.3, ['rank', 'temp'], ['Među najhladnijima na karti']);
    }
    if (around.warmRank === 0) {
        fact(2.2, ['rank', 'temp'],
            ['Najtoplije na karti', 'Nigdje nije toplije', 'Najtoplija postaja na karti'],
            [', najtoplije na karti']);
    } else if (around.warmRank !== null && around.warmRank <= 2) {
        fact(1.3, ['rank', 'temp'], ['Među najtoplijima na karti']);
    }
    if (around.windRank === 0 && ctx.wind >= 6) {
        fact(2.2, ['rank', 'wind'], ['Najvjetrovitije na karti', 'Nigdje ne puše jače']);
    }

    return facts;
}

// =============================================================================
// IDIOMS
// =============================================================================

/**
 * Colloquial texts, each with the facets it mentions and the condition under which it
 * fits. `c` is the context, `b` the Beaufort force (0 if the wind is not measured) and
 * `w` the wind facet (possibly null). With precipitation or fog, only idioms tagged
 * 'primary' are used, as all of those mention it.
 */
const QUIPS = [
    // Cold
    ['Zubato sunce', ['primary', 'temp'], c => c.sky === 'clear' && c.isDay && c.t <= 4],
    ['Ciča zima', ['temp'], c => c.t <= -7],
    ['Ljuta zima', ['temp'], c => c.t <= -5 && (c.month >= 11 || c.month <= 3)],
    ['Zima, zima, e pa što je', ['temp'], c => c.t <= 1 && (c.month === 12 || c.month <= 2)],
    ['Štipa za obraze', ['temp'], c => c.feel <= -3],
    ['Šal i kapa obavezni', ['temp'], c => c.feel <= -2],
    ['Rukavice nisu naodmet', ['temp'], c => c.feel <= 1 && c.feel > -6],
    ['Vrijeme za debelu jaknu', ['temp'], c => c.feel <= 3 && c.feel > -8],
    ['Vrijeme za jaknu', ['temp'], c => c.feel > 3 && c.feel <= 10],
    ['Ne bez jakne', ['temp'], c => c.feel > 3 && c.feel <= 10],
    ['Vesta nije naodmet', ['temp'], c => c.feel > 10 && c.feel <= 16],
    ['Vrijeme za dugi rukav', ['temp'], c => c.feel > 10 && c.feel <= 17],
    ['Vrijeme za kratke rukave', ['temp'], c => c.t >= 23 && c.t < 30],
    ['Za pod dekicu', ['temp'], c => c.feel <= 6 && (!c.isDay || c.sky === 'cloudy')],
    ['Vrijeme za čaj', ['temp'], c => c.feel <= 8 && c.sky === 'cloudy'],
    ['Vrijeme za kuhano vino', ['temp', 'time'],
        c => c.month === 12 && c.hour >= 16 && c.hour < 23 && c.t <= 6],
    ['Miriše na snijeg', ['primary', 'temp'],
        c => c.sky === 'cloudy' && c.t >= -2 && c.t <= 2 && (c.month >= 11 || c.month <= 2)],

    // Mild
    ['Kao naručeno', ['primary', 'temp'],
        c => c.t >= 19 && c.t <= 26 && c.isDay && c.sky !== 'cloudy' && c.sky],
    ['Dan za poželjeti', ['primary', 'temp'],
        c => c.t >= 19 && c.t <= 26 && c.isDay && c.sky === 'clear' && c.hour >= 9 && c.hour < 17],
    ['Baš taman', ['temp'], c => c.t >= 20 && c.t <= 25],
    ['Ni vruće ni hladno', ['temp'], c => c.t >= 17 && c.t <= 23],
    ['Idealno za šetnju', ['primary', 'temp'],
        (c, b) => c.t >= 14 && c.t <= 25 && c.sky && c.sky !== 'cloudy' && b <= 3
            && c.hour >= 8 && c.hour < 22],
    ['Večer za terasu', ['temp', 'time'], (c, b) => c.part === PART.večer && c.t >= 19 && b <= 3],
    ['Jutro za kavu na terasi', ['temp', 'time'],
        (c, b) => c.part === PART.jutro && c.isDay && c.t >= 15 && c.sky === 'clear' && b <= 2],
    ['Babje ljeto', ['primary', 'temp'],
        c => c.sky === 'clear' && c.isDay && c.t >= 18
            && (c.month === 10 || (c.month === 9 && c.day >= 20)
                || (c.month === 11 && c.day <= 10))],
    ['Miriše na proljeće', ['primary', 'temp'],
        c => c.sky && c.sky !== 'cloudy' && c.isDay && c.t >= 14
            && (c.month === 2 || c.month === 3)],
    ['Proljeće usred zime', ['temp'],
        c => c.isDay && c.t >= 15 && (c.month === 12 || c.month <= 2)],
    ['Jesen usred ljeta', ['temp'],
        c => c.isDay && c.t <= 15 && c.month >= 6 && c.month <= 8 && c.hour >= 11 && c.hour < 18],
    ['Pravo aprilsko vrijeme', ['primary'], c => c.month === 4 && c.sky === 'partly_cloudy'],

    // Hot
    ['Pasja vrućina', ['temp'], c => c.t >= 33],
    ['Pakleno vruće', ['temp'], c => c.t >= 36],
    ['Topi se asfalt', ['temp'], c => c.t >= 35 && c.isDay],
    ['Klima radi prekovremeno', ['temp'], c => c.t >= 33],
    ['Zvizdan', ['primary', 'temp'],
        c => c.sky === 'clear' && c.isDay && c.t >= 30 && c.hour >= 11 && c.hour < 17],
    ['Upeklo je', ['primary', 'temp'], c => c.sky === 'clear' && c.isDay && c.t >= 30],
    ['Hlad je zlata vrijedan', ['primary', 'temp'],
        c => c.sky && c.sky !== 'cloudy' && c.isDay && c.t >= 31],
    ['More zove', ['temp'], c => c.isDay && c.t >= 28 && c.month >= 6 && c.month <= 9],
    ['Vrijeme za sladoled', ['temp'], c => c.isDay && c.t >= 27],
    ['Tropska noć', ['temp', 'time'], c => c.isDark && c.t >= 20 && (c.hour >= 23 || c.hour < 6)],
    ['Zrak stoji', ['temp', 'wind'], (c, b, w) => w !== null && b === 0 && c.t >= 28],

    // Sky
    ['Sunca ni za lijek', ['primary'], c => c.sky === 'cloudy' && c.isDay],

    // Wind
    ['Čuvajte kape', ['wind'], (c, b) => b >= 6],
    ['Vjetar nosi sve pred sobom', ['wind'], (c, b) => b >= 7],
    ['Bura brije', ['wind'], (c, b, w) => w?.local === LOCAL_WIND.bura && b >= 5],
    ['Bura reže', ['wind', 'temp'],
        (c, b, w) => w?.local === LOCAL_WIND.bura && b >= 5 && c.t <= 6],
    ['Bura čisti nebo', ['primary', 'wind'],
        (c, b, w) => w?.local === LOCAL_WIND.bura && b >= 4 && c.sky === 'clear'],
    ['Jugo i teška glava', ['wind'], (c, b, w) => w?.local === LOCAL_WIND.jugo && b >= 4],
    ['Košava ne staje', ['wind'], (c, b, w) => w?.local === LOCAL_WIND.košava && b >= 5],

    // Fog and precipitation
    ['Magla da je režeš', ['primary'], c => c.fog],
    ['Ne vidi se prst pred nosom', ['primary'], c => c.fog],
    ['Kišobran nije naodmet', ['primary'],
        c => c.precip === 'drizzle' || (c.precip === 'rain' && c.weather.intensity === 'light')],
    ['Kišobran obavezan', ['primary'],
        c => c.precip === 'rain' && c.weather.intensity !== 'light' && !c.weather.freezing],
    ['Ne bez kišobrana', ['primary'],
        c => c.precip === 'rain' && c.weather.intensity !== 'light' && !c.weather.freezing],
    ['Nebo se otvorilo', ['primary'],
        c => c.precip === 'thunderstorm'
            || (c.precip === 'rain' && c.weather.intensity === 'heavy')],
    ['Vjetar čupa kišobrane', ['primary', 'wind'], (c, b) => c.precip === 'rain' && b >= 5],
    ['Zimska idila', ['primary'],
        (c, b) => c.precip === 'snow' && c.weather.intensity !== 'heavy' && b <= 2 && c.t <= 0],
];

// =============================================================================
// CANDIDATES
// =============================================================================

/**
 * @typedef {Object} DescriptionInput
 * @property {StationData} station - The station to describe
 * @property {WeatherConditions|null} [weather] - Weather conditions, if available
 * @property {Object<string, StationData>|null} [stations] - All stations of the source,
 *           for comparing the station with the others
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

        // Primary with temperature
        const withTemp = [];
        const sunnyButCold = ctx.sky === 'clear' && ctx.isDay && ctx.feel <= 5;
        for (const sa of primary.advs) {
            for (const ta of temp.advs) {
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
                for (const sa of primary.advs) {
                    for (const ta of temp.advs) triple.push(`${sa}, ${ta} i vjetrovito`);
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

        // Primary with a fact
        for (const f of facts) {
            const paired = [];
            for (const head of primary.heads) {
                for (const tail of f.tails) paired.push(head + tail);
            }
            add(f.weight * WEIGHT.factPair, ['primary', ...f.tags], paired);
        }
    }

    // Texts that leave the primary out are for a plain sky, or for when nothing is known
    // about it; precipitation and fog are always mentioned.
    if (!ctx.wet) {
        add(primary ? WEIGHT.tempAlone * temp.salience : WEIGHT.tempAloneNoPrimary,
            ['temp'], temp.alone);
        add(primary ? WEIGHT.time * 0.15 : WEIGHT.timeNoPrimary, ['temp', 'time'], time.temp);
        if (wind) {
            const boost = windSalience * (primary ? 1 : WEIGHT.windNoPrimary);
            add(WEIGHT.windAlone * boost, ['wind'], wind.alone);
            add(WEIGHT.windTemp * boost, ['wind', 'temp'], windWithTemperature(ctx, wind, temp));
            add(WEIGHT.time * 0.15 * windSalience, ['wind', 'temp', 'time'], time.windTemp);
        }
        for (const f of facts) add(f.weight, f.tags, f.alone);
    }

    // Idioms
    const b = ctx.beaufort ?? 0;
    const quips = QUIPS.filter(([, tags, fits]) =>
        (!ctx.wet || tags.includes('primary')) && fits(ctx, b, wind));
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
