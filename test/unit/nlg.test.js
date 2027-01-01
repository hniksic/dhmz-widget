/**
 * Tests of the Croatian description generator on its own, without the rest of the app.
 *
 * They work on weatherDescriptionCandidates(), which lists every text the generator can
 * produce for a situation along with its probability, so nothing here depends on chance.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    weatherDescriptionCandidates, generateWeatherDescription, sunPosition, isAdriatic,
    MAX_LENGTH,
} from '../../src/nlg.js';

// =============================================================================
// HELPERS
// =============================================================================

const ZAGREB = { lat: 45.81, lon: 15.98, elevation: 130 };
const SENJ = { lat: 44.99, lon: 14.90, elevation: 20 };

/** An instant in 2026 given in UTC; Zagreb is an hour ahead in winter, two in summer. */
const utc = (month, day, hour, minute = 0) =>
    new Date(Date.UTC(2026, month - 1, day, hour, minute));

/** Weather conditions as current-weather.js returns them. */
function conditions(category, extra = {}) {
    return {
        category, intensity: null, freezing: false, hail: false, showers: false,
        mostly: false, rime: false, ...extra,
    };
}

/** Candidates for a station measured at `now`. */
function candidates(now, station, weather = null, stations = null) {
    return weatherDescriptionCandidates({
        station: { name: 'Test', measurementTime: now, ...station }, weather, stations, now,
    });
}

const texts = list => list.map(c => c.text);

/** Total probability of the candidates that satisfy the predicate. */
const share = (list, predicate) =>
    list.filter(predicate).reduce((sum, c) => sum + c.weight, 0);

/** Probability that two independent draws give the same text. */
const repeatChance = list => list.reduce((sum, c) => sum + c.weight ** 2, 0);

// =============================================================================
// Well-formedness
// =============================================================================

const ALL_CONDITIONS = [
    null,
    conditions('clear'),
    conditions('clear', { mostly: true }),
    conditions('partly_cloudy'),
    conditions('cloudy'),
    conditions('fog'),
    conditions('fog', { rime: true }),
    conditions('drizzle', { intensity: 'light' }),
    conditions('drizzle', { intensity: 'light', freezing: true }),
    conditions('rain', { intensity: 'light' }),
    conditions('rain', { intensity: 'moderate' }),
    conditions('rain', { intensity: 'heavy' }),
    conditions('rain', { intensity: 'heavy', freezing: true }),
    conditions('rain', { intensity: 'light', showers: true }),
    conditions('rain', { intensity: 'heavy', showers: true }),
    conditions('snow', { intensity: 'light' }),
    conditions('snow', { intensity: 'moderate' }),
    conditions('snow', { intensity: 'heavy', showers: true }),
    conditions('thunderstorm'),
    conditions('thunderstorm', { hail: true }),
];

/**
 * Calls `check(list, weather, where)` with the candidates for every kind of weather
 * conditions, over a spread of temperatures, winds, times, places and measurements.
 */
function forEverySituation(check) {
    const temperatures = [-12, -3, 1, 6, 12, 18, 24, 31, 37];
    const winds = [
        {}, { windSpeed: 0 }, { windSpeed: 2, windDirection: 'W' },
        { windSpeed: 6, windDirection: 'NE' }, { windSpeed: 12, windDirection: 'SE' },
        { windSpeed: 22, windDirection: 'NNE' },
    ];
    const times = [
        utc(1, 15, 2), utc(1, 15, 6, 30), utc(4, 10, 11), utc(7, 20, 13), utc(7, 20, 19),
        utc(10, 5, 16), utc(12, 24, 20),
    ];
    // Measurements that bring every kind of fact into play, and a quiet day with no
    // change since yesterday
    const eventful = {
        humidity: 96, tempChange24h: -7, tempTrend: -4, uv: 9, gustMax: 23, rain1h: 6,
        rain6h: 14, rainDay: 31,
    };
    const quiet = { humidity: 70, tempChange24h: 0.2, tempTrend: 0.1, rain1h: 0, rain6h: 0 };

    let situation = 0;
    for (const weather of ALL_CONDITIONS) {
        for (const temperature of temperatures) {
            for (const wind of winds) {
                // Rotate through the times, places and measurements rather than
                // multiplying by them.
                situation++;
                const now = times[situation % times.length];
                const place = situation % 2 ? ZAGREB : SENJ;
                const extra = [{}, quiet, eventful][situation % 3];
                const station = {
                    ...place, temperature, ...wind, ...extra,
                    tempMin: temperature - 6, tempMax: temperature + 3,
                };
                const where =
                    `${JSON.stringify(weather)} ${temperature} °C ${JSON.stringify(wind)}`;
                check(candidates(now, station, weather), weather, where);
            }
        }
    }
}

test('every text is well formed, whatever the situation', () => {
    forEverySituation((list, weather, where) => {
        assert.ok(list.length > 0, `no texts for ${where}`);
        const total = list.reduce((sum, c) => sum + c.weight, 0);
        assert.ok(Math.abs(total - 1) < 1e-9, `weights sum to ${total} for ${where}`);
        for (const { text, weight } of list) {
            assert.ok(weight > 0, `"${text}" has weight ${weight}`);
            assert.ok(text.length <= MAX_LENGTH, `"${text}" is too long`);
            assert.match(text, /^[\p{Lu}\d-]/u, `"${text}" does not start in upper case`);
            assert.doesNotMatch(text, /undefined|null|NaN|[{}$]|\s\s|\s[,.]|^\s|\s$/,
                `"${text}" is malformed (${where})`);
        }
    });
});

test('every text says what it is like outside', () => {
    // With the weather conditions known, every text states them; without them, every
    // text says how warm or cold it is. A fact is never a text of its own, and that
    // nothing has changed since yesterday is not a fact.
    forEverySituation((list, weather, where) => {
        const required = weather ? 'primary' : 'temp';
        for (const { text, tags } of list) {
            assert.ok(tags.includes(required),
                `"${text}" leaves out the ${required} (${where})`);
            assert.doesNotMatch(text, /kao (i )?jučer|ni toplije ni hladnije/i);
            if (weather?.freezing) assert.match(text, /leden[au]|ledi/i);
            if (weather?.hail) assert.match(text, /tuč/i);
            if (weather?.category === 'drizzle') assert.match(text, /rosulj|rominja|rosi/i);
        }
    });

    // A gale, a cold snap and a temperature drop all compete for the few words.
    const now = utc(11, 10, 13);
    for (const weather of ALL_CONDITIONS) {
        if (!weather) continue;
        const list = candidates(now, {
            ...SENJ, temperature: 2, windSpeed: 18, windDirection: 'NE', tempChange24h: -9,
            tempTrend: -4,
        }, weather);
        for (const c of list) {
            assert.ok(c.tags.includes('primary'),
                `"${c.text}" leaves out the ${weather.category}`);
        }
    }
});

// =============================================================================
// Day and night, grammar
// =============================================================================

test('the sun is only mentioned while it is up', () => {
    const sunny = /sun[cč]/i;
    const station = { ...ZAGREB, temperature: 8, windSpeed: 1 };

    // 2026-12-02 in Zagreb: sunrise at 07:17 and sunset at 16:12 local time (UTC+1).
    for (const dark of [utc(12, 2, 4), utc(12, 2, 6), utc(12, 2, 15, 30), utc(12, 2, 19)]) {
        for (const weather of [conditions('clear'), conditions('partly_cloudy')]) {
            for (const text of texts(candidates(dark, station, weather))) {
                assert.doesNotMatch(text, sunny, `at ${dark.toISOString()}`);
            }
        }
    }
    const noon = candidates(utc(12, 2, 11), station, conditions('clear'));
    assert.ok(share(noon, c => sunny.test(c.text)) > 0.3);
    assert.ok(texts(noon).includes('Sunčano'));
});

test('dawn, low sun, dusk and stars follow the light at the station', () => {
    const station = { ...ZAGREB, temperature: 2 };
    const at = (hour, minute, category = 'clear') =>
        texts(candidates(utc(12, 2, hour, minute), station, conditions(category)));

    assert.ok(at(6, 0).includes('Vedra zora'));
    assert.ok(at(6, 0, 'fog').includes('Dan se budi u magli'));
    assert.ok(at(6, 27).includes('Vedro, sunce izlazi'));
    assert.ok(at(15, 2).includes('Vedro, sunce na zalasku'));
    assert.ok(at(15, 30).includes('Suton bez oblačka'));
    assert.ok(at(15, 30, 'fog').includes('Spušta se maglovita večer'));
    assert.ok(at(16, 0).includes('Hladna večer pod zvijezdama'));
    assert.ok(!at(15, 30).some(t => /zvijezd|zvjezdan|zora/i.test(t)));
    assert.ok(!at(11, 0).some(t => /obzor|izlazi|zalasku|suton|zora/i.test(t)));
});

test('evening heat needs a steady or rising temperature to persist', () => {
    const now = utc(7, 15, 18);
    const persists = tempTrend => texts(candidates(now, {
        ...ZAGREB, temperature: 31, tempTrend,
    }, conditions('clear'))).includes('Vedro, vrućina ne popušta');
    assert.ok(persists(0));
    assert.ok(!persists(-2));
    assert.ok(!persists(null));
});

test('adjectives agree with the part of day', () => {
    const station = { ...ZAGREB, temperature: -3, windSpeed: 0.1 };
    const night = texts(candidates(utc(12, 2, 22), station, conditions('clear')));
    assert.ok(night.includes('Vedra i hladna noć'));
    assert.ok(night.includes('Zvjezdana noć'));
    assert.ok(!night.some(text => /\b(vedar|vedro|hladan|hladno) (zimska )?noć/i.test(text)));

    const morning = texts(candidates(utc(12, 2, 8), station, conditions('clear')));
    assert.ok(morning.includes('Vedro i hladno jutro'));
    assert.ok(morning.includes('Vedro zimsko jutro'));
    const unknown = texts(candidates(utc(12, 2, 8), station, null));
    assert.ok(unknown.includes('Hladno zimsko jutro'));

    const afternoon = texts(candidates(utc(12, 2, 12), station, conditions('cloudy')));
    assert.ok(afternoon.includes('Tmuran i hladan dan'));
    assert.ok(afternoon.includes('Tmurno popodne'));
});

// =============================================================================
// Wind
// =============================================================================

test('a strong wind is rarely left out, and has its local name on the coast', () => {
    const now = utc(12, 2, 9);
    const gale = { temperature: 5, windSpeed: 12, windDirection: 'NE' };

    const coast = candidates(now, { ...SENJ, ...gale }, conditions('clear'));
    assert.ok(share(coast, c => c.tags.includes('wind')) > 0.85);
    assert.ok(share(coast, c => /bur[au]/i.test(c.text)) > 0.6);
    assert.ok(texts(coast).includes('Sunce sja, bura reže'));
    assert.ok(texts(coast).includes('Vedro uz jaku buru'));
    assert.ok(texts(coast).includes('Sunčano, puše bura'));

    const inland = candidates(now, { ...ZAGREB, ...gale }, conditions('clear'));
    assert.ok(share(inland, c => c.tags.includes('wind')) > 0.85);
    assert.ok(texts(inland).includes('Vedro uz jak sjeveroistočnjak'));
    assert.ok(!texts(inland).some(text => /bur/i.test(text)));

    const breeze = candidates(now, { ...ZAGREB, temperature: 5, windSpeed: 2, windDirection: 'NE' },
        conditions('clear'));
    assert.ok(share(breeze, c => c.tags.includes('wind')) < 0.3);
});

test('frost is a matter of the air temperature, not of the wind chill', () => {
    // 3 °C in a strong wind feels like well below zero, but nothing freezes.
    const list = texts(candidates(utc(1, 15, 11), {
        ...ZAGREB, temperature: 3, windSpeed: 12, windDirection: 'N',
    }, conditions('cloudy')));
    assert.ok(!list.some(text => /mraz|minus|ispod nule/i.test(text)));
    assert.ok(list.some(text => /studen/i.test(text)));
});

// =============================================================================
// Facts from the measurements
// =============================================================================

test('measured events accompany the conditions', () => {
    const now = utc(10, 20, 13);
    const base = { ...ZAGREB, temperature: 12, windSpeed: 1 };
    const has = (list, pattern) => share(list, c => pattern.test(c.text));

    const colder = candidates(now, { ...base, tempChange24h: -7 }, conditions('cloudy'));
    assert.ok(has(colder, /hladnije nego jučer|zahladilo/i) > 0.05);
    assert.ok(texts(colder).includes('Oblačno, hladnije nego jučer'));
    assert.ok(texts(colder).includes('Pretežno oblačno, zahladilo'));

    // A small change since yesterday is no event.
    const slight = candidates(now, { ...base, tempChange24h: -4 }, conditions('cloudy'));
    assert.equal(has(slight, /jučer|zahladilo/i), 0);

    // The model says dry, the gauge says otherwise.
    const gauge = candidates(now, { ...base, rain1h: 2.2, rain6h: 2.2 }, conditions('cloudy'));
    assert.ok(has(gauge, /kiš/i) > 0.5);

    const after = candidates(now, { ...base, rain1h: 0, rain6h: 4 }, conditions('partly_cloudy'));
    assert.ok(texts(after).includes('Djelomice sunčano nakon kiše'));
    const sunny = candidates(now, { ...base, rain1h: 0, rain6h: 4 }, conditions('clear'));
    assert.ok(texts(sunny).includes('Sunce nakon kiše'));

    // Long descriptions of partial cloud cover must leave room for a rapid change.
    const drop = candidates(now, { ...base, tempTrend: -4 }, conditions('partly_cloudy'));
    assert.ok(texts(drop).includes('Sunce i oblaci, sve hladnije'));
    assert.ok(share(drop, c => c.tags.includes('trend')) > 0.05);

    // Without the conditions, the event follows the temperature.
    const unknown = candidates(now, { ...base, rain1h: 2.2, rain6h: 2.2 }, null);
    assert.ok(has(unknown, /kiš/i) > 0.5);
    assert.ok(texts(unknown).includes('Svježe nakon kiše'));

    // Without any of it there is nothing to say about yesterday or rain.
    const bare = candidates(now, base, conditions('cloudy'));
    assert.equal(has(bare, /jučer|kiš/i), 0);
});

test('rain is reported nearby only when two fresh stations confirm it', () => {
    const now = utc(6, 15, 12);
    const raining = (name, lat, lon) => ({
        name, lat, lon, temperature: 18, rain1h: 1.2, measurementTime: now,
    });
    const station = { ...ZAGREB, temperature: 20, windSpeed: 1 };
    const nearby = list => texts(list).some(text => /u okolici|u blizini/.test(text));

    const two = { A: raining('A', 45.85, 15.90), B: raining('B', 45.75, 16.05) };
    const confirmed = candidates(now, station, conditions('cloudy'), two);
    assert.ok(texts(confirmed).includes('Oblačno, u okolici kiša'));

    const one = { A: raining('A', 45.85, 15.90) };
    assert.ok(!nearby(candidates(now, station, conditions('cloudy'), one)));

    // Stale neighbors do not count.
    const hourAndHalfAgo = new Date(now.getTime() - 90 * 60 * 1000);
    for (const s of Object.values(two)) s.measurementTime = hourAndHalfAgo;
    assert.ok(!nearby(candidates(now, station, conditions('cloudy'), two)));
});

// =============================================================================
// Variety
// =============================================================================

test('idioms stay a seasoning', () => {
    const quipShare = list => share(list, c => c.tags.includes('quip'));
    const cold = { ...ZAGREB, temperature: -4, windSpeed: 0.2, humidity: 85 };
    const hot = { ...ZAGREB, temperature: 34, windSpeed: 1, humidity: 40 };
    for (const [now, station, weather] of [
        [utc(12, 20, 11), cold, conditions('clear')],
        [utc(12, 20, 12), cold, conditions('cloudy')],
        [utc(7, 20, 12), hot, conditions('clear')],
        [utc(7, 20, 12), hot, null],
    ]) {
        const list = candidates(now, station, weather);
        const quips = quipShare(list);
        assert.ok(quips > 0.02 && quips < 0.1, `idioms take ${(quips * 100).toFixed(0)}%`);
    }
});

test('the same text rarely comes up twice in a row', () => {
    // Stations as pljusak.com typically reports them, with yesterday's change and the
    // day's extremes.
    const winter = {
        ...ZAGREB, temperature: -3, humidity: 80, windSpeed: 0.4, windDirection: 'NE',
        tempChange24h: -3.4, tempMin: -6.1, tempMax: -2.8, tempTrend: 0.5,
    };
    const summer = {
        ...ZAGREB, temperature: 27, humidity: 45, windSpeed: 2.5, windDirection: 'W',
        tempChange24h: 1.5, tempMin: 16, tempMax: 27.2, tempTrend: 0.8, uv: 6,
    };
    const autumn = {
        ...ZAGREB, temperature: 9, humidity: 93, windSpeed: 1.5, windDirection: 'S',
        tempChange24h: -1.2, tempMin: 7, tempMax: 11, rain1h: 1.4, rain6h: 5, rainDay: 8,
    };
    const cases = [
        ['clear winter night', utc(12, 2, 22), winter, conditions('clear'), 0.025],
        ['clear winter morning', utc(12, 2, 8, 40), winter, conditions('clear'), 0.025],
        ['overcast winter afternoon', utc(12, 2, 13), winter, conditions('cloudy'), 0.02],
        ['clear summer afternoon', utc(7, 15, 13), summer, conditions('clear'), 0.03],
        ['partly cloudy summer evening', utc(7, 15, 18), summer, conditions('partly_cloudy'),
            0.04],
        ['autumn rain', utc(10, 20, 17), autumn, conditions('rain', { intensity: 'moderate' }),
            0.03],
        ['fog', utc(11, 20, 7), { ...autumn, rain1h: 0, rain6h: 0, rainDay: 0 },
            conditions('fog'), 0.035],
        ['no weather conditions', utc(12, 2, 13), winter, null, 0.03],
    ];
    for (const [label, now, station, weather, limit] of cases) {
        const list = candidates(now, station, weather);
        const repeat = repeatChance(list);
        assert.ok(repeat < limit,
            `${label}: ${(repeat * 100).toFixed(1)}% chance of a repeat over ${list.length} texts`);
    }
});

// =============================================================================
// Drawing, sun and geography
// =============================================================================

test('generateWeatherDescription draws by weight', () => {
    const now = utc(5, 10, 12);
    const input = {
        station: { name: 'Test', measurementTime: now, ...ZAGREB, temperature: 18 },
        weather: conditions('clear'), now,
    };
    const list = weatherDescriptionCandidates(input);
    assert.equal(generateWeatherDescription(input, () => 0), list[0].text);
    assert.equal(generateWeatherDescription(input, () => 0.999999999), list[list.length - 1].text);
    assert.equal(generateWeatherDescription(input, () => list[0].weight + 1e-9), list[1].text);
});

test('the sun rises and sets when it should', () => {
    // 2026-12-02 in Zagreb: sunrise at 06:17 UTC, sunset at 15:12 UTC
    const elevation = (hour, minute) =>
        sunPosition(utc(12, 2, hour, minute), ZAGREB.lat, ZAGREB.lon).elevation;
    assert.ok(elevation(6, 7) < -0.83 && elevation(6, 27) > -0.83);
    assert.ok(elevation(15, 2) > -0.83 && elevation(15, 22) < -0.83);
    assert.ok(sunPosition(utc(12, 2, 8), ZAGREB.lat, ZAGREB.lon).beforeNoon);
    assert.ok(!sunPosition(utc(12, 2, 13), ZAGREB.lat, ZAGREB.lon).beforeNoon);
});

test('the coastal wind names stop at the mountains', () => {
    const coastal = { Senj: [44.99, 14.90], Karlobag: [44.53, 15.07], Rijeka: [45.33, 14.44],
                      Pazin: [45.24, 13.94], Knin: [44.04, 16.20], Split: [43.51, 16.44],
                      Dubrovnik: [42.65, 18.09] };
    const inland = { Brinje: [45.00, 15.13], Gospić: [44.55, 15.37], Delnice: [45.40, 14.80],
                     Gračac: [44.30, 15.85], Livno: [43.83, 17.00], Zagreb: [45.81, 15.98],
                     Osijek: [45.55, 18.69] };
    for (const [name, [lat, lon]] of Object.entries(coastal)) {
        assert.ok(isAdriatic(lat, lon), `${name} should be on the Adriatic side`);
    }
    for (const [name, [lat, lon]] of Object.entries(inland)) {
        assert.ok(!isAdriatic(lat, lon), `${name} should be inland`);
    }
});
