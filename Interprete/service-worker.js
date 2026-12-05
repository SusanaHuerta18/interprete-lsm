/* Offline cache for the LSM interpreter. Keep APP_CACHE versioned when files change. */
'use strict';

const APP_CACHE = 'interprete-lsm-v4';
const CDN_CACHE = 'interprete-lsm-cdn-v3';
const scopeUrl = new URL(self.registration.scope);
const appFiles = [
  './',
  './index.html',
  './manifest.webmanifest',
  './js/usbserial.js',
  './js/clasificador.js',
  './js/firebase-sync.js',
  './icon.svg'
].map(path => new URL(path, scopeUrl).href);

self.addEventListener('install', event => {
  event.waitUntil(caches.open(APP_CACHE).then(cache => cache.addAll(appFiles)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name =>
      name.startsWith('interprete-lsm-') && name !== APP_CACHE && name !== CDN_CACHE
    ).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  const supportedCdn = url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'www.gstatic.com';
  if (!sameOrigin && !supportedCdn) return;

  event.respondWith((async () => {
    const cacheName = sameOrigin ? APP_CACHE : CDN_CACHE;
    const cache = await caches.open(cacheName);
    const saved = await cache.match(request);

    // Same-origin files update when online; cached copies are the offline fallback.
    if (sameOrigin) {
      try {
        const response = await fetch(request);
        if (response.ok) await cache.put(request, response.clone());
        return response;
      } catch (_) {
        return saved || Response.error();
      }
    }

    // Pin the already-versioned MediaPipe CDN resources for dependable offline startup.
    if (saved) return saved;
    try {
      const response = await fetch(request);
      if (response.ok || response.type === 'opaque') await cache.put(request, response.clone());
      return response;
    } catch (_) {
      return Response.error();
    }
  })());
});
