/**
 * Weather Widget - Install Prompt
 *
 * Captures Chrome's beforeinstallprompt event and shows a custom banner once
 * the user has visited the app on a few distinct days. The banner is
 * suppressed if the user has already installed it, dismissed it recently, or
 * if the browser never fires the event (iOS Safari, desktop Firefox, etc.).
 */

import { log } from './log.js';

const VISITS_KEY = 'install-prompt-visits';
const SNOOZE_KEY = 'install-prompt-snooze-until';
const INSTALLED_KEY = 'install-prompt-installed';

/** Show banner only after the user has opened the app on this many distinct days. */
const VISIT_DAY_THRESHOLD = 3;

/** Snooze duration after "Not now" or X (30 days). */
const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

/** The captured beforeinstallprompt event (only available in Chromium browsers). */
let deferredPrompt = null;

/** Today as an ISO date string (YYYY-MM-DD), used for distinct-day counting. */
function todayKey() {
    return new Date().toISOString().slice(0, 10);
}

/** Record today as a visited day. Returns the updated count of distinct days. */
function recordVisit() {
    let days = [];
    try {
        const raw = localStorage.getItem(VISITS_KEY);
        if (raw) days = JSON.parse(raw);
    } catch { /* ignore */ }
    const today = todayKey();
    if (!days.includes(today)) {
        days.push(today);
        // Keep the list bounded so it doesn't grow forever.
        if (days.length > 30) days = days.slice(-30);
        localStorage.setItem(VISITS_KEY, JSON.stringify(days));
    }
    return days.length;
}

function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches
        || window.navigator.standalone === true;
}

function isSnoozed() {
    const until = parseInt(localStorage.getItem(SNOOZE_KEY) || '0', 10);
    return Date.now() < until;
}

function snooze() {
    localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
}

function getBanner() {
    return document.getElementById('install-banner');
}

function hideBanner() {
    const banner = getBanner();
    if (banner) banner.hidden = true;
}

function showBanner() {
    const banner = getBanner();
    if (banner) banner.hidden = false;
}

export const InstallPrompt = {
    /** Whether the user has met the visit-day threshold this session. */
    eligibleByVisits: false,

    init() {
        // Already installed and currently running standalone -> nothing to do.
        if (isStandalone()) {
            localStorage.setItem(INSTALLED_KEY, '1');
            return;
        }
        if (localStorage.getItem(INSTALLED_KEY) === '1') return;

        const visits = recordVisit();
        this.eligibleByVisits = visits >= VISIT_DAY_THRESHOLD;
        log(`Install prompt: ${visits} distinct visit day(s)`);

        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            deferredPrompt = e;
            log('Install prompt: beforeinstallprompt captured');
            this.maybeShow();
        });

        // If the user installs through any other path (browser menu, etc.),
        // make sure we never show the banner again.
        window.addEventListener('appinstalled', () => {
            localStorage.setItem(INSTALLED_KEY, '1');
            deferredPrompt = null;
            hideBanner();
        });

        // Wire up the banner buttons.
        const installBtn = document.getElementById('install-accept');
        const laterBtn = document.getElementById('install-later');
        const dismissBtn = document.getElementById('install-dismiss');
        if (installBtn) installBtn.addEventListener('click', () => this.accept());
        if (laterBtn) laterBtn.addEventListener('click', () => this.dismiss());
        if (dismissBtn) dismissBtn.addEventListener('click', () => this.dismiss());
    },

    /**
     * Called after the first successful weather render. Shows the banner if
     * all gates pass: prompt captured, eligible by visits, not snoozed, not
     * already installed.
     */
    maybeShow() {
        if (!deferredPrompt) return;
        if (!this.eligibleByVisits) return;
        if (isSnoozed()) return;
        if (localStorage.getItem(INSTALLED_KEY) === '1') return;
        showBanner();
    },

    async accept() {
        if (!deferredPrompt) {
            hideBanner();
            return;
        }
        hideBanner();
        const promptEvent = deferredPrompt;
        deferredPrompt = null;
        try {
            await promptEvent.prompt();
            const choice = await promptEvent.userChoice;
            log(`Install prompt: user choice = ${choice.outcome}`);
            if (choice.outcome === 'accepted') {
                localStorage.setItem(INSTALLED_KEY, '1');
            } else {
                snooze();
            }
        } catch {
            snooze();
        }
    },

    dismiss() {
        snooze();
        hideBanner();
    },
};
