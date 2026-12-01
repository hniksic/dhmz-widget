/*
 * Service Worker for Weather Widget PWA
 *
 * Purpose:
 * - Makes the app "installable" on mobile (required by PWA spec)
 * - Caches static assets for offline use and faster loads
 *
 * Caching strategy:
 * - HTML/CSS/JS/icons/manifest from the app's own origin: network-first, fall back to
 *   cache if offline. Only successful responses are stored, so an error page never
 *   replaces the offline copy.
 * - Everything else, including all cross-origin requests (weather data, CORS proxies,
 *   Open-Meteo, Nominatim, yr.no): not handled here, so the browser fetches it from the
 *   network as usual and it is never cached.
 */

const CACHE_NAME = 'app-cache';

// Skip waiting and claim clients immediately
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', () => self.clients.claim());

/*
 * Fetch event: intercept requests and apply caching strategy.
 */
self.addEventListener('fetch', event => {
  const request = event.request;
  const url = request.url;

  // Only the app's own static assets are cached
  if (request.method !== 'GET' || new URL(url).origin !== self.location.origin) {
    return;
  }

  // HTML, CSS, JS, icons: network-first with cache fallback
  if (url.endsWith('.html') || url.endsWith('.css') || url.endsWith('.js') ||
      url.endsWith('.svg') || url.endsWith('.png') || url.endsWith('.json') ||
      url.endsWith('/')) {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) {
            const clone = response.clone();
            event.waitUntil(
              caches.open(CACHE_NAME).then(cache => cache.put(request, clone))
            );
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
  }
});
