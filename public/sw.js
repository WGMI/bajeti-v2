/* Bajeti service worker: offline mode Tier 3 (docs/OFFLINE-MODE.md).
 *
 * Lets the dashboard open without a network. It caches the app shell only:
 * - /_next/static/* and icons: cache first (file names are content-hashed).
 * - /dashboard pages: network first, falling back to the last copy of that page (or of
 *   /dashboard), then to /offline.html.
 * - /api/* and everything else (auth, landing page) is never touched: no financial data is
 *   cached here. Keeping data on the device is Tier 1's job, encrypted.
 */
const VERSION = "v1";
const STATIC_CACHE = `bajeti-static-${VERSION}`;
const PAGE_CACHE = `bajeti-pages-${VERSION}`;
const OFFLINE_URL = "/offline.html";
const PRECACHE = [OFFLINE_URL, "/bajeti-app-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("bajeti-") && key !== STATIC_CACHE && key !== PAGE_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

// Sent by the app when nobody is signed in: drop cached pages, which belong to the last user.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "clear-user-pages") {
    event.waitUntil(caches.delete(PAGE_CACHE));
  }
});

function isStaticAsset(url) {
  return url.pathname.startsWith("/_next/static/") || /\.(png|svg|ico|woff2?)$/.test(url.pathname);
}

function isDashboardPage(request, url) {
  return request.mode === "navigate" && (url.pathname === "/dashboard" || url.pathname.startsWith("/dashboard/"));
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(STATIC_CACHE);
    cache.put(request, response.clone());
  }
  return response;
}

async function dashboardPage(request) {
  const cache = await caches.open(PAGE_CACHE);
  const key = new URL(request.url).pathname; // ignore query strings and hashes
  try {
    const response = await fetch(request);
    // Only keep real pages: a redirect means signed out (Clerk sends to sign-in).
    if (response.ok && !response.redirected) cache.put(key, response.clone());
    return response;
  } catch {
    return (
      (await cache.match(key)) ||
      (await cache.match("/dashboard")) ||
      (await caches.match(OFFLINE_URL)) ||
      Response.error()
    );
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (isStaticAsset(url)) {
    event.respondWith(cacheFirst(request));
  } else if (isDashboardPage(request, url)) {
    event.respondWith(dashboardPage(request));
  }
});
