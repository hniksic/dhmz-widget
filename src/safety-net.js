/**
 * Weather Widget - Last-Resort Error Handling
 *
 * Global handlers for failures nothing else caught: an exception thrown while the bundle
 * starts up, or a promise rejection that nobody handled. While neither weather nor a
 * message is on screen (the widget still shows its "Zagreb / -" placeholder), the error
 * screen is shown, so the user is not left with an empty widget and no explanation.
 * Otherwise the failure is only logged, and whatever is on screen stays.
 *
 * app.js imports this module before any other, so the handlers are in place before the
 * code of any other module runs. For the same reason, this module depends only on
 * log.js and the DOM.
 */

import { error } from './log.js';

/**
 * Function that shows the error screen, set by app.js once the rendering code has
 * loaded. Until then, the error screen is shown by manipulating the DOM directly.
 * @type {((message: string) => void)|null}
 */
let errorRenderer = null;

/**
 * Set the function used to show the error screen.
 * @param {(message: string) => void} fn
 */
export function setErrorRenderer(fn) {
    errorRenderer = fn;
}

/** Whether weather data is on screen, not covered by an error or status message */
export function weatherOnScreen() {
    const byId = id => document.getElementById(id);
    return !byId('weather').hidden && byId('error').hidden && byId('status').hidden
        && byId('temperature').textContent !== '—';
}

/** Whether an error or status message is on screen */
function messageOnScreen() {
    return !document.getElementById('error').hidden
        || !document.getElementById('status').hidden;
}

/**
 * Shows the error screen with the given message.
 * @param {string} message
 */
function showError(message) {
    document.getElementById('widget').classList.remove('refreshing');
    if (errorRenderer) {
        errorRenderer(message);
        return;
    }
    document.getElementById('weather').hidden = true;
    document.getElementById('status').hidden = true;
    document.getElementById('error-message').textContent = message;
    document.getElementById('error').hidden = false;
}

/**
 * Handles a failure that reached the global handlers.
 * @param {string} kind - What kind of failure, for the log
 * @param {*} reason - The thrown value
 */
function handleUncaught(kind, reason) {
    error(`${kind}:`, reason);
    if (weatherOnScreen() || messageOnScreen()) return;
    try {
        showError('Došlo je do neočekivane greške');
    } catch (e) {
        error('Could not show the error screen:', e);
    }
}

window.addEventListener('error', (event) => {
    handleUncaught('Uncaught error', event.error ?? event.message);
});

window.addEventListener('unhandledrejection', (event) => {
    handleUncaught('Unhandled rejection', event.reason);
});
