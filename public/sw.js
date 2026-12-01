/*
 * Service Worker for Weather Widget PWA
 *
 * Purpose:
 * - Makes the app "installable" on mobile (required by PWA spec)
 * - Caches static assets for offline use and faster loads
 *
 * Caching strategy:
 * - HTML/CSS/JS/icons/manifest from the app's own origin, recognized by the path of the
 *   URL: network-first, fall back to cache if offline. Only successful responses are
 *   stored, so an error page never replaces the offline copy. The query string does not
 *   affect what is served (the app reads it itself, e.g. ?source=dhmz), so responses are
 *   stored under the URL without it, and a page opened with any query string is found in
 *   the cache.
 * - Everything else, including all cross-origin requests (weather data, CORS proxies,
 *   Open-Meteo, Nominatim, yr.no): not handled here, so the browser fetches it from the
 *   network as usual and it is never cached.
 */

const CACHE_NAME = 'app-cache';

/** Paths of the static assets: HTML, CSS, JS, icons, manifest, or a directory index */
const STATIC_PATH = /(\.(html|css|js|svg|png|json)|\/)$/;

// Skip waiting and claim clients immediately
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', () => self.clients.claim());

/*
 * Fetch event: intercept requests and apply caching strategy.
 */
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);

  // Only the app's own static assets are cached
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      !STATIC_PATH.test(url.pathname)) {
    return;
  }

  // Network-first with cache fallback, keyed by the URL without its query string
  url.search = '';
  const cacheKey = url.href;
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok) {
          const clone = response.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then(cache => cache.put(cacheKey, clone))
          );
        }
        return response;
      })
      .catch(() => caches.match(cacheKey))
  );
});
