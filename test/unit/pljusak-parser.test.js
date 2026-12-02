/**
 * Tests of the pljusak.com parser on its own, without the rest of the app.
 */

import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// config.js reads these two globals at module load.
globalThis.window = { location: { search: '' } };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
// Keep the parser's warnings out of the test output.
console.warn = () => {};

let PljusakParser;
before(async () => {
    ({ PljusakParser } = await import('../../src/parsers.js'));
});

afterEach(t => t.mock.timers.reset());

// 2026-12-01 13:00:30.123 in Europe/Zagreb (CET, UTC+1)
const NOW = Date.UTC(2026, 11, 1, 12, 0, 30, 123);
const MINUTE = 60 * 1000;

/** Builds a podaci entry with the given name, time and temperature. */
function entry(name, time, temp = '5.0') {
    return [
        'lokalna', name, '45.8', '15.9', '120', '1', '', '', '', '',
        time, '', temp, '0.1', '1015.0', '0.2', '80', 'NE', '1.5',
    ];
}

test('control: a reading from five minutes ago parses to five minutes ago', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const parsed = PljusakParser.parseTime('12:55:00');
    const ageMinutes = (NOW - parsed.getTime()) / MINUTE;
    assert.ok(ageMinutes > 5 && ageMinutes < 6, `age was ${ageMinutes} minutes`);
});

test('a timestamp two minutes ahead of the device clock is treated as current', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const parsed = PljusakParser.parseTime('13:02:00');
    const ageMinutes = (NOW - parsed.getTime()) / MINUTE;
    assert.ok(Math.abs(ageMinutes) < 5, `age was ${ageMinutes.toFixed(1)} minutes`);
});

test('a station two minutes ahead of the device clock is not filtered out', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const stations = PljusakParser.extractStations([
        entry('On time', '12:58:00'),
        entry('Ahead', '13:02:00'),
    ]);
    assert.deepEqual(Object.keys(stations).sort(), ['Ahead', 'On time']);
});

test('a timestamp well ahead of the device clock is taken to be from yesterday', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const parsed = PljusakParser.parseTime('20:00:00');
    const ageHours = (NOW - parsed.getTime()) / (60 * MINUTE);
    assert.ok(ageHours > 16 && ageHours < 18, `age was ${ageHours.toFixed(2)} hours`);
    const stations = PljusakParser.extractStations([
        entry('Yesterday', '20:00:00'),
        entry('On time', '12:58:00'),
    ]);
    assert.deepEqual(Object.keys(stations), ['On time']);
});

test('a reading from before midnight parses to yesterday evening', t => {
    // 2026-12-01 00:30:00 in Europe/Zagreb
    const now = Date.UTC(2026, 10, 30, 23, 30, 0, 123);
    t.mock.timers.enable({ apis: ['Date'], now });
    const parsed = PljusakParser.parseTime('22:00:00');
    const ageMinutes = (now - parsed.getTime()) / MINUTE;
    assert.ok(ageMinutes >= 150 && ageMinutes < 151, `age was ${ageMinutes} minutes`);
});

test('a timestamp slightly ahead across midnight is treated as current', t => {
    // 2026-11-30 23:58:00 in Europe/Zagreb
    const now = Date.UTC(2026, 10, 30, 22, 58, 0, 123);
    t.mock.timers.enable({ apis: ['Date'], now });
    const parsed = PljusakParser.parseTime('00:01:00');
    const ageMinutes = (now - parsed.getTime()) / MINUTE;
    assert.ok(Math.abs(ageMinutes) < 5, `age was ${ageMinutes.toFixed(1)} minutes`);
});

test('the same timestamp parses to the same instant on consecutive fetches', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const first = PljusakParser.parseTime('12:55:00').getTime();
    t.mock.timers.tick(7);
    const second = PljusakParser.parseTime('12:55:00').getTime();
    assert.equal(second, first);
});

test('the same timestamp parses to the same instant in a later minute', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const first = PljusakParser.parseTime('12:55:00').getTime();
    // 13:01:15.130, past the next minute boundary with different seconds and ms
    t.mock.timers.tick(45_007);
    const second = PljusakParser.parseTime('12:55:00').getTime();
    assert.equal(second, first);
});

test('one malformed entry does not abort the whole parse', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const stations = PljusakParser.extractStations([
        null,
        entry('Good', '12:58:00'),
    ]);
    assert.deepEqual(Object.keys(stations), ['Good']);
});

test('station names in the result are always strings', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const stations = PljusakParser.extractStations([
        entry(12345, '12:58:00'),
        entry('Good', '12:58:00'),
    ]);
    for (const station of Object.values(stations)) {
        assert.equal(typeof station.name, 'string');
    }
});

test('a station named __proto__ does not alter lookups of other keys', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const stations = PljusakParser.extractStations([
        entry('__proto__', '12:58:00'),
        entry('Good', '12:58:00'),
    ]);
    // With a polluted prototype, stations['temperature'] etc. resolve to inherited
    // values.
    assert.equal(stations['temperature'], undefined);
    assert.equal(stations['name'], undefined);
});

test('the time label shows Zagreb wall-clock time on a device in another timezone', () => {
    const savedTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        // 2026-12-01 13:05 in Europe/Zagreb, 07:05 in New York
        const date = new Date(Date.UTC(2026, 11, 1, 12, 5));
        assert.equal(date.getHours(), 7);
        assert.equal(PljusakParser.formatTime(date), '13:05');
    } finally {
        if (savedTz === undefined) delete process.env.TZ;
        else process.env.TZ = savedTz;
    }
});

test('the measurements beyond the displayed ones are parsed, and null where absent', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    // A row as pljusak.com serves it: 30 columns, rain known, UV not reported.
    const full = [
        ...entry('Full', '12:58:00', '-3.2'),
        '12.4', '1.2', '3.0', '0.4', '2.6', '-2.5', '-5.0', '7.5', null, '-1.4', 'full',
    ];
    full[4] = '196';
    const stations = PljusakParser.extractStations([full, entry('Short', '12:58:00')]);

    assert.deepEqual(
        (({ elevation, tempTrend, tempChange24h, tempMax, tempMin, gustMax, uv, rain1h,
            rain6h, rainDay }) => ({
            elevation, tempTrend, tempChange24h, tempMax, tempMin, gustMax, uv, rain1h,
            rain6h, rainDay,
        }))(stations['Full']),
        {
            elevation: 196, tempTrend: 0.1, tempChange24h: -1.4, tempMax: -2.5, tempMin: -5,
            gustMax: 7.5, uv: null, rain1h: 0.4, rain6h: 2.6, rainDay: 1.2,
        });

    // A row cut short after the wind speed, as in older fixtures
    const short = stations['Short'];
    assert.equal(short.temperature, 5);
    for (const field of ['tempChange24h', 'tempMax', 'tempMin', 'gustMax', 'uv', 'rain1h',
                         'rain6h', 'rainDay']) {
        assert.equal(short[field], null, field);
    }
});
