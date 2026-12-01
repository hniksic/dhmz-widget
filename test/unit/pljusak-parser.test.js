/**
 * Node-level tests for the pljusak.com parser (no browser needed).
 *
 * Run with: node --test test/unit/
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

test('the same timestamp parses to the same instant on consecutive fetches', t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const first = PljusakParser.parseTime('12:55:00').getTime();
    t.mock.timers.tick(7);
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
