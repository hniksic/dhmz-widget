/**
 * Runs the app inside jsdom for the app tests: no browser, no network and no real time.
 *
 * startApp() loads public/index.html into a fresh jsdom window and runs the bundle built
 * in memory from src/, so the tests always see the current source. Around it:
 *
 * - `fetch` is a mock that answers for every host the app talks to (see startApp()).
 * - Time is virtual. The window's timers and its Date run on a clock that starts at T0
 *   and stands still; it moves only when a test calls `app.advance()`. Nothing in a test
 *   waits on real time.
 * - `app.settle()` runs the app until it is idle at the current instant: all pending
 *   promise reactions and every timer that is due. After it, nothing more can happen
 *   until the test acts, opens a gate or advances the clock, so "nothing happened" is
 *   checked by plain assertions, without waiting.
 *
 * What jsdom does not have, and these tests therefore cannot cover: layout (visibility
 * here means the computed `display` and `visibility`, see App.visible()), real
 * navigation, and service workers.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { JSDOM, VirtualConsole } from 'jsdom';
import { T0, dhmzXml, pljusakHtml } from './fixtures.js';

export * from './fixtures.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The app's timezone and the default "device" timezone of the tests. */
const DEFAULT_TIMEZONE = 'Europe/Zagreb';
process.env.TZ = DEFAULT_TIMEZONE;

/** The page, with the stylesheet inlined so that computed styles reflect it. */
const HTML = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8').replace(
    '<link rel="stylesheet" href="style.css">',
    () => `<style>${readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8')}</style>`);
if (!HTML.includes('<style>')) throw new Error('index.html no longer links style.css');

/** The app bundle, built from src/ once per test process and compiled once. */
const BUNDLE = new vm.Script(esbuild.buildSync({
    entryPoints: [path.join(ROOT, 'src', 'app.js')],
    bundle: true, write: false, format: 'iife',
}).outputFiles[0].text, { filename: 'bundle.js' });

const PROXY_HOSTS = {
    'morestina.net:8080': 'morestina',
    'api.cors.lol': 'cors.lol',
    'api.codetabs.com': 'codetabs',
    'corsproxy-8uo5.onrender.com': 'corsproxy.dev',
};

const abortError = () => new DOMException('The operation was aborted.', 'AbortError');

/** One macrotask turn of the real event loop, which also drains all microtasks. */
const turn = () => new Promise(resolve => setImmediate(resolve));

// =============================================================================
// GATES
// =============================================================================

/**
 * A promise that a mock handler awaits until the test calls `open()`. It holds a
 * response back for exactly as long as the test needs, which is how the tests express
 * a slow upstream.
 * @returns {{promise: Promise<void>, open: () => void}}
 */
export function gate() {
    let open;
    const promise = new Promise(resolve => { open = resolve; });
    return { promise, open };
}

// =============================================================================
// VIRTUAL CLOCK
// =============================================================================

/**
 * Timers and current time of one window. Time stands still except in App.advance();
 * timers fire only from App.settle() and App.advance().
 */
class Clock {
    constructor(start) {
        this.time = start;
        this.timers = new Map();
        this.nextId = 1;
        this.sequence = 0;
    }

    /** Replaces the window's timer functions, Date and performance.now(). */
    install(window) {
        const add = (fn, delay, args, interval) => {
            const id = this.nextId++;
            const ms = Math.max(0, Number(delay) || 0);
            this.timers.set(id, {
                id, fn, args, interval: interval ? Math.max(1, ms) : null,
                at: this.time + ms, order: this.sequence++,
            });
            return id;
        };
        window.setTimeout = (fn, delay, ...args) => add(fn, delay, args, false);
        window.setInterval = (fn, delay, ...args) => add(fn, delay, args, true);
        window.clearTimeout = window.clearInterval = id => { this.timers.delete(id); };

        const started = this.time;
        window.performance.now = () => this.time - started;
        // Date is replaced from inside the window, so that the subclass derives from the
        // window's own Date and its instances behave like any other date there.
        window.__clockTime = () => this.time;
        window.eval(`(() => {
            const RealDate = Date;
            const time = __clockTime;
            globalThis.Date = class Date extends RealDate {
                constructor(...args) {
                    if (args.length === 0) super(time());
                    else super(...args);
                }
                static now() { return time(); }
            };
        })()`);
        delete window.__clockTime;
    }

    /** The timer that fires first among those due at `limit` or earlier, if any. */
    next(limit) {
        let first = null;
        for (const timer of this.timers.values()) {
            if (timer.at > limit) continue;
            if (!first || timer.at < first.at
                || (timer.at === first.at && timer.order < first.order)) {
                first = timer;
            }
        }
        return first;
    }

    /** Moves the time to the timer's due time (never backwards) and runs it. */
    fire(timer, onError) {
        this.time = Math.max(this.time, timer.at);
        if (timer.interval) {
            // Counted from now, so an interval that is behind after a jump() runs once,
            // not once per period it missed.
            timer.at = this.time + timer.interval;
            timer.order = this.sequence++;
        } else {
            this.timers.delete(timer.id);
        }
        try {
            timer.fn(...timer.args);
        } catch (error) {
            onError(error);
        }
    }
}

// =============================================================================
// THE APP UNDER TEST
// =============================================================================

/** Apps started by the current test, closed when it ends. */
let running = [];

afterEach(() => {
    running.forEach(app => app.close());
    running = [];
    process.env.TZ = DEFAULT_TIMEZONE;
});

class App {
    constructor(options) {
        this.options = options;
        /** Console output of the page, one string per message, plus PAGEERROR lines */
        this.lines = [];
        /** Upstream requests seen so far: `{ upstream, proxy, url, aborted }` */
        this.requests = [];
        this.clock = new Clock((options.now ?? T0).valueOf());
        this.closed = false;

        if (options.timezone) process.env.TZ = options.timezone;

        const virtualConsole = new VirtualConsole();
        for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
            virtualConsole.on(level, (...args) => this.lines.push(args.map(String).join(' ')));
        }
        // An exception in an event listener, reported by jsdom after it has dispatched
        // the window's "error" event.
        virtualConsole.on('jsdomError', error => {
            this.lines.push(`PAGEERROR: ${error.detail?.message ?? error.message}`);
        });

        this.dom = new JSDOM(HTML, {
            url: options.url ?? 'https://widget.test/index.html',
            runScripts: 'outside-only',
            pretendToBeVisual: true,
            virtualConsole,
        });
        this.window = this.dom.window;
        this.document = this.window.document;
        this.install();
    }

    /** Prepares the window: clock, stubs, mock fetch and saved settings. */
    install() {
        const { window, options } = this;
        this.clock.install(window);
        // Two things the app calls that jsdom lacks.
        window.Element.prototype.scrollIntoView = () => {};
        window.CSS = { escape: cssEscape };
        window.fetch = this.makeFetch({
            dhmz: ({ now }) => dhmzXml({ time: now }),
            pljusak: ({ now }) => pljusakHtml({ time: new Date(now - 2 * 60 * 1000) }),
            openMeteo: () => ({ body: JSON.stringify({ current: { weather_code: 3 } }) }),
            yrno: () => ({ body: JSON.stringify({ _embedded: { location: [] } }) }),
            nominatim: () => ({ body: '{}' }),
            ...options.handlers,
        });
        this.stubGeolocation(options.geolocation ?? 'denied');

        const storage = { ...options.storage };
        if (options.source) storage['weather-source'] = options.source;
        if (options.location) storage['selected-location'] = options.location;
        if (options.coords) {
            storage['selected-location-coords'] = JSON.stringify(options.coords);
        }
        for (const [key, value] of Object.entries(storage)) {
            window.localStorage.setItem(key, value);
        }
    }

    /**
     * Builds the mock `fetch`. See startApp() for the handlers and their replies.
     */
    makeFetch(handlers) {
        const counts = {};
        return (input, init = {}) => new Promise((resolve, reject) => {
            const raw = typeof input === 'string' ? input : input.url;
            let url;
            try { url = decodeURIComponent(raw); } catch { url = raw; }
            const upstream =
                url.includes('vrijeme.hr') ? 'dhmz' :
                url.includes('pljusak.com') ? 'pljusak' :
                url.includes('open-meteo.com') ? 'openMeteo' :
                url.includes('yr.no') ? 'yrno' :
                url.includes('nominatim') ? 'nominatim' : null;
            if (!upstream) {
                reject(new TypeError(`Failed to fetch (no mock for ${url})`));
                return;
            }
            const signal = init.signal;
            if (signal?.aborted) {
                reject(abortError());
                return;
            }

            const proxy = PROXY_HOSTS[new URL(raw).host] ?? 'direct';
            const n = counts[upstream] = (counts[upstream] ?? 0) + 1;
            const request = { upstream, proxy, url, init, aborted: false };
            this.requests.push(request);
            signal?.addEventListener('abort', () => {
                request.aborted = true;
                reject(abortError());
            });

            const handler = handlers[upstream];
            const now = new Date(this.clock.time);
            Promise.resolve(typeof handler === 'function'
                ? handler({ proxy, url, n, now })
                : handler
            ).then(reply => {
                if (request.aborted) return;
                if (reply === 'abort') {
                    reject(new TypeError('Failed to fetch'));
                    return;
                }
                if (typeof reply === 'string') reply = { body: reply };
                resolve(makeResponse(reply, signal));
            }, reject);
        });
    }

    /** Replaces navigator.geolocation.getCurrentPosition; see startApp() for the modes. */
    stubGeolocation(option) {
        const { window } = this;
        const getCurrentPosition = (success, failure) => {
            const mode = typeof option === 'function' ? option() : option;
            if (mode === 'pending') return;
            window.setTimeout(() => {
                if (mode === 'denied') failure({ code: 1, message: 'denied' });
                else if (mode === 'unavailable') failure({ code: 2, message: 'unavailable' });
                else success({ coords: { latitude: mode.lat, longitude: mode.lon } });
            }, 0);
        };
        Object.defineProperty(window.navigator, 'geolocation', {
            configurable: true,
            value: { getCurrentPosition },
        });
    }

    /** Runs the bundle. A failure to start is reported like any uncaught error. */
    run() {
        try {
            BUNDLE.runInContext(this.dom.getInternalVMContext());
        } catch (error) {
            this.reportError(error);
        }
    }

    /**
     * Reports an exception thrown into the harness (by a timer callback or the bundle
     * itself) the way a browser reports an uncaught error: the window's "error" event.
     */
    reportError(error) {
        this.lines.push(`PAGEERROR: ${error?.message ?? error}`);
        this.window.dispatchEvent(new this.window.ErrorEvent('error', {
            error, message: String(error?.message ?? error),
        }));
    }

    // -------------------------------------------------------------------------
    // Time
    // -------------------------------------------------------------------------

    /** The current virtual time as a Date. */
    get now() {
        return new Date(this.clock.time);
    }

    /**
     * Runs the app until it is idle at the current instant: pending promise reactions
     * and all timers that are due, including those they set with no delay.
     */
    async settle() {
        for (let quiet = 0, fired = 0; quiet < 2;) {
            await turn();
            if (this.closed) return;
            const timer = this.clock.next(this.clock.time);
            if (!timer) {
                quiet++;
                continue;
            }
            if (++fired > 10000) throw new Error('The app does not settle: timers keep firing');
            quiet = 0;
            this.clock.fire(timer, error => this.reportError(error));
        }
    }

    /**
     * Lets `ms` milliseconds pass: runs every timer that comes due on the way, in order
     * and at its own time, settling after each.
     */
    async advance(ms) {
        const target = this.clock.time + ms;
        await this.settle();
        for (let timer; (timer = this.clock.next(target));) {
            this.clock.fire(timer, error => this.reportError(error));
            await this.settle();
        }
        this.clock.time = target;
        await this.settle();
    }

    /**
     * Moves the clock ahead by `ms` at once, as when the device was asleep: no timer
     * runs during the jump, and those that came due meanwhile run once each when it
     * ends.
     */
    async jump(ms) {
        this.clock.time += ms;
        await this.settle();
    }

    // -------------------------------------------------------------------------
    // Looking at the page
    // -------------------------------------------------------------------------

    /** The element matching the selector; throws if there is none. */
    $(selector) {
        const element = this.document.querySelector(selector);
        if (!element) throw new Error(`No element matches ${selector}`);
        return element;
    }

    /** All elements matching the selector. */
    $$(selector) {
        return [...this.document.querySelectorAll(selector)];
    }

    /** Text content of the element matching the selector. */
    text(selector) {
        return this.$(selector).textContent;
    }

    /**
     * Whether the element is shown as far as styles go: its computed `visibility` is
     * visible and neither it nor any of its ancestors has `display: none` (which is how
     * the `hidden` attribute takes effect). Size and position are not considered.
     * @param {string|Element} target - Selector or element
     */
    visible(target) {
        let element = typeof target === 'string' ? this.$(target) : target;
        if (this.window.getComputedStyle(element).visibility === 'hidden') return false;
        for (; element; element = element.parentElement) {
            if (this.window.getComputedStyle(element).display === 'none') return false;
        }
        return true;
    }

    /** Whether the element matching the selector has the class. */
    hasClass(selector, name) {
        return this.$(selector).classList.contains(name);
    }

    /** Number of console lines that contain `text` (or match it, for a RegExp). */
    count(text) {
        return this.lines.filter(
            line => text instanceof RegExp ? text.test(line) : line.includes(text)).length;
    }

    /** Upstream requests to `upstream` seen so far. */
    requestsTo(upstream) {
        return this.requests.filter(r => r.upstream === upstream);
    }

    /**
     * Position of the current entry in the session history; 0 is the entry the app was
     * opened on, from which the back button leaves the app.
     */
    get historyIndex() {
        return this.window._sessionHistory._currentIndex;
    }

    /** The `source` parameter of the page's current URL, or null. */
    get urlSource() {
        return new URL(this.window.location.href).searchParams.get('source');
    }

    // -------------------------------------------------------------------------
    // Acting on the page
    // -------------------------------------------------------------------------

    /**
     * Clicks the element and settles.
     * @param {string|Element} target - Selector or element
     */
    async click(target) {
        const element = typeof target === 'string' ? this.$(target) : target;
        element.click();
        await this.settle();
    }

    /**
     * Sends a keydown for `key` to the focused element (or the body) and settles.
     */
    async press(key) {
        const target = this.document.activeElement ?? this.document.body;
        target.dispatchEvent(new this.window.KeyboardEvent('keydown', {
            key, bubbles: true, cancelable: true,
        }));
        await this.settle();
    }

    /** Opens the location dropdown and clicks the entry with the given value. */
    async selectLocation(value) {
        await this.click('#location-trigger');
        await this.click(`.location-option[data-value="${value}"]`);
    }

    /**
     * What the app sees when the user comes back to it: a `focus` event on the window,
     * which refreshes the data if the last refresh is more than a minute old.
     */
    async focus() {
        this.window.dispatchEvent(new this.window.Event('focus'));
        await this.settle();
    }

    /** The browser's back button: history.back(), then settles. */
    async back() {
        this.window.history.back();
        await this.settle();
    }

    /** Changes document.visibilityState, fires `visibilitychange` and settles. */
    async setVisibility(state) {
        Object.defineProperty(this.document, 'visibilityState', {
            configurable: true, get: () => state,
        });
        Object.defineProperty(this.document, 'hidden', {
            configurable: true, get: () => state === 'hidden',
        });
        this.document.dispatchEvent(new this.window.Event('visibilitychange'));
        await this.settle();
    }

    /**
     * Reloads the page: a new app at the current URL and virtual time, with what the
     * page has in localStorage and otherwise the options this app was started with.
     * This app is closed.
     * @param {Object} [options] - Options that differ from the original ones
     * @returns {Promise<App>} The new app, settled
     */
    async reload(options = {}) {
        let storage = {};
        try {
            storage = { ...this.window.localStorage };
        } catch {
            // The test made localStorage unavailable.
        }
        const url = this.window.location.href;
        const now = this.now;
        const { source, location, coords, ...kept } = this.options;
        this.close();
        return startApp({ ...kept, storage, url, now, ...options });
    }

    /** Closes the window. Tests need not call this; every app is closed after its test. */
    close() {
        if (this.closed) return;
        this.closed = true;
        this.clock.timers.clear();
        this.window.close();
    }
}

/** CSS.escape(), as specified in CSSOM. */
function cssEscape(value) {
    const string = String(value);
    let result = '';
    for (let i = 0; i < string.length; i++) {
        const char = string[i];
        const code = string.charCodeAt(i);
        const digit = code >= 0x30 && code <= 0x39;
        if (code === 0) {
            result += '\uFFFD';
        } else if (code <= 0x1f || code === 0x7f
            || (digit && (i === 0 || (i === 1 && string[0] === '-')))) {
            result += `\\${code.toString(16)} `;
        } else if (code >= 0x80 || /[-\w]/.test(char)) {
            result += (i === 0 && char === '-' && string.length === 1) ? '\\-' : char;
        } else {
            result += `\\${char}`;
        }
    }
    return result;
}

/**
 * A minimal stand-in for a fetch Response, with just what the app reads. The body may be
 * a promise, for a body that arrives later or never; reading it fails with an AbortError
 * when the request is aborted meanwhile, as a real body does.
 */
function makeResponse(reply, signal) {
    const status = reply.status ?? 200;
    const read = () => new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortError());
            return;
        }
        signal?.addEventListener('abort', () => reject(abortError()));
        Promise.resolve(reply.body ?? '').then(resolve, reject);
    });
    return {
        ok: status >= 200 && status < 300,
        status,
        text: read,
        json: async () => JSON.parse(await read()),
    };
}

/**
 * Starts the app in a fresh window and settles it, so that the first render has
 * happened when this returns, unless a handler is holding its answer back.
 *
 * Each handler is either a static reply or a (possibly async) function called with
 * `{ proxy, url, n, now }` (proxy name or 'direct', decoded request URL, 1-based call
 * count for that upstream, current virtual time as a Date) and returning a reply. A
 * reply is one of:
 * - a string: the response body, sent with status 200
 * - `{ status, body }`: both optional; `body` may be a promise of the text
 * - `'abort'`: fail the request at the network level
 * A handler that stands for a slow upstream awaits a gate() that the test opens. Requests
 * to any other host fail.
 *
 * @param {Object} [options]
 * @param {'dhmz'|'pljusak'} [options.source] - Saved source
 * @param {string} [options.location] - Saved location: a station name or 'Najbliža'
 * @param {{lat: number, lon: number}} [options.coords] - Saved coords of the location
 * @param {Object} [options.storage] - Further localStorage entries, by key
 * @param {Object} [options.handlers] - Keys: dhmz, pljusak, openMeteo, yrno, nominatim.
 *        The defaults serve the fixture stations with fresh timestamps, and empty
 *        results for the forecast link lookups.
 * @param {'pending'|'denied'|'unavailable'|{lat: number, lon: number}|Function}
 *        [options.geolocation='denied'] - 'pending' never calls back; 'denied' and
 *        'unavailable' fail with error codes 1 and 2. A function is called on every
 *        position request and returns one of these, for a user who moves.
 * @param {string} [options.url] - Page URL (default: https://widget.test/index.html)
 * @param {Date} [options.now=T0] - Where the virtual clock starts
 * @param {string} [options.timezone='Europe/Zagreb'] - The device's timezone
 * @param {(window: Window) => void} [options.init] - Runs in the prepared window just
 *        before the bundle, e.g. to break localStorage or to instrument an API
 * @returns {Promise<App>}
 */
export async function startApp(options = {}) {
    const app = new App(options);
    running.push(app);
    options.init?.(app.window);
    app.run();
    await app.settle();
    return app;
}
