/**
 * The recent stations at the top of the dropdown: which choices enter the section, how
 * many it keeps, its order, the separate lists of the two sources, and stations missing
 * from the data.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, dhmzXml, DHMZ_STATIONS } from './harness.js';

// =============================================================================
// LOCAL HELPERS
// =============================================================================

/** DHMZ stations: the default three and five more, spread over the country. */
const ALL_STATIONS = [
    ...DHMZ_STATIONS,
    ...[
        ['Bjelovar', 45.910, 16.869], ['Gospić', 44.550, 15.374],
        ['Karlovac', 45.494, 15.565], ['Osijek-Čepin', 45.502, 18.561],
        ['Pula-aerodrom', 44.900, 13.922],
    ].map(([name, lat, lon]) => ({ ...DHMZ_STATIONS[0], name, lat, lon })),
];

/** Station names in the recent section of the dropdown, top to bottom. */
function recentSection(app) {
    return app.$$('.recent-option').map(opt => opt.dataset.value);
}

/** The saved recent stations of a source, most recent first, or null if none. */
function storedRecent(app, source) {
    return JSON.parse(app.window.localStorage.getItem(`recent-stations-${source}`));
}

/** Checks that the dropdown has no recent section, as for a new user. */
function assertNoSection(app) {
    assert.deepEqual(recentSection(app), []);
    assert.equal(app.$$('.location-separator').length, 0);
}

// =============================================================================
// TESTS
// =============================================================================

test('choices in the list and on the map fill the section, at most four, sorted',
    async () => {
        const app = await startApp({
            source: 'dhmz', location: 'Zagreb-Grič',
            handlers: { dhmz: () => dhmzXml({ stations: ALL_STATIONS }) },
        });
        assertNoSection(app);

        await app.selectLocation('Split-Marjan');
        await app.selectLocation('Bjelovar');
        await app.selectLocation('Karlovac');
        // In alphabetical order, between the map entry and the full list, which still
        // has them all; the selected one is checked in both places.
        assert.deepEqual(recentSection(app), ['Bjelovar', 'Karlovac', 'Split-Marjan']);
        const values = app.$$('.location-option').map(opt => opt.dataset.value);
        assert.deepEqual(values.slice(0, 6), [
            'Najbliža', '__show_map__', 'Bjelovar', 'Karlovac', 'Split-Marjan', 'Bjelovar',
        ]);
        assert.equal(app.$$('.location-separator').length, 1);
        assert.equal(values.length, 2 + 3 + ALL_STATIONS.length);
        const selected = app.$$('.location-option.selected').map(o => o.dataset.value);
        assert.deepEqual(selected, ['Karlovac', 'Karlovac']);

        // "Najbliža" is not a station of the section.
        await app.selectLocation('Najbliža');
        assert.deepEqual(storedRecent(app, 'dhmz'),
            ['Karlovac', 'Bjelovar', 'Split-Marjan']);

        // A station chosen on the map counts like one chosen in the list.
        await app.click('#map-trigger');
        app.$('.station-dot[data-station="Gospić"]')
            .dispatchEvent(new app.window.MouseEvent('click', { bubbles: true }));
        await app.settle();
        assert.ok(!app.visible('#map-modal'));
        assert.equal(app.text('#title'), 'Gospić');

        // A fifth station replaces the one chosen longest ago (Split-Marjan); choosing a
        // station again makes it the most recent, so Karlovac outlasts Bjelovar.
        await app.selectLocation('Karlovac');
        await app.selectLocation('Pula-aerodrom');
        assert.deepEqual(storedRecent(app, 'dhmz'),
            ['Pula-aerodrom', 'Karlovac', 'Gospić', 'Bjelovar']);
        await app.selectLocation('Osijek-Čepin');
        assert.deepEqual(recentSection(app),
            ['Gospić', 'Karlovac', 'Osijek-Čepin', 'Pula-aerodrom']);

        // The section is the same after a reload.
        const reloaded = await app.reload();
        assert.deepEqual(recentSection(reloaded),
            ['Gospić', 'Karlovac', 'Osijek-Čepin', 'Pula-aerodrom']);
    });

test('each source keeps its own list, and a source switch adds the mapped station',
    async () => {
        const app = await startApp({ source: 'dhmz', location: 'Zagreb-Grič' });
        await app.selectLocation('Zagreb-Maksimir');

        // The switch maps the selection to the nearest pljusak station.
        await app.click('#source-trigger');
        assert.equal(app.text('#source-trigger'), 'pljusak');
        assert.deepEqual(recentSection(app), ['Zagreb, Dubrava']);
        await app.selectLocation('Split, Žnjan');
        assert.deepEqual(recentSection(app), ['Split, Žnjan', 'Zagreb, Dubrava']);
        assert.deepEqual(storedRecent(app, 'dhmz'), ['Zagreb-Maksimir']);

        // Back on DHMZ, Split-Marjan joins the DHMZ list.
        await app.click('#source-trigger');
        assert.equal(app.text('#source-trigger'), 'DHMZ');
        assert.deepEqual(recentSection(app), ['Split-Marjan', 'Zagreb-Maksimir']);
        assert.deepEqual(storedRecent(app, 'pljusak'),
            ['Split, Žnjan', 'Zagreb, Dubrava']);
    });

test('a recent station missing from the data is hidden but kept', async () => {
    let stations = DHMZ_STATIONS.filter(s => s.name !== 'Split-Marjan');
    const app = await startApp({
        source: 'dhmz', location: 'Zagreb-Grič',
        storage: {
            'recent-stations-dhmz': JSON.stringify(['Split-Marjan', 'Zagreb-Grič']),
        },
        handlers: { dhmz: () => dhmzXml({ stations }) },
    });
    assert.deepEqual(recentSection(app), ['Zagreb-Grič']);

    // Choosing another station keeps Split-Marjan, and it returns with its data.
    await app.selectLocation('Zagreb-Maksimir');
    assert.deepEqual(storedRecent(app, 'dhmz'),
        ['Zagreb-Maksimir', 'Split-Marjan', 'Zagreb-Grič']);
    stations = DHMZ_STATIONS;
    await app.click('#condition-container');
    assert.deepEqual(recentSection(app),
        ['Split-Marjan', 'Zagreb-Grič', 'Zagreb-Maksimir']);
});

test('fallbacks for a station missing from the data are not recorded', async () => {
    // With saved coords, the nearest station is shown in place of the missing one;
    // without them, the selection falls back to "Najbliža". Neither is the user's choice.
    let app = await startApp({
        source: 'dhmz', location: 'Zagreb, Trešnjevka',
        coords: { lat: 45.801, lon: 15.951 },
    });
    assert.equal(app.text('#subtitle-value'), 'Grič');
    assert.equal(storedRecent(app, 'dhmz'), null);
    assertNoSection(app);

    app = await startApp({ source: 'dhmz', location: 'Zagreb, Trešnjevka' });
    assert.equal(app.window.localStorage.getItem('selected-location'), 'Najbliža');
    assert.equal(storedRecent(app, 'dhmz'), null);
    assertNoSection(app);
});
