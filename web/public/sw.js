'use strict';

// Grok Build PWA Service Worker: precaches static shell assets only (strictly
// excluding `/api/*`) and handles RFC 8291/8292 Web Push notifications.
const CACHE_NAME = 'grok-build-shell-v0.8.2';
const PRECACHE_URLS = [
  '/',
  '/public/theme.css',
  '/media/chat.css',
  '/public/bridge.js',
  '/media/chat.js',
  '/manifest.json',
  '/apple-touch-icon.png',
  '/public/icon-192.png',
  '/public/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  // Strictly exclude `/api/*` from service worker caching.
  if (url.pathname.startsWith('/api/')) return;
  if (!PRECACHE_URLS.includes(url.pathname)) return;

  // Key cache strictly by pathname (never persist `#t=`/`?t=` token URLs in Cache Storage)
  // so shortcuts like `/?action=new` also resolve cleanly offline via `'/'`.
  const cacheKey = url.pathname;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && !url.search) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(cacheKey))
  );
});

self.addEventListener('push', (event) => {
  let payload = { title: 'Grok Build', body: 'Turn completed.', tag: 'grok-turn', url: '/' };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        payload = Object.assign(payload, parsed);
      }
    } catch (_) {
      const txt = event.data.text();
      if (txt) payload.body = txt;
    }
  }
  event.waitUntil(
    self.registration.showNotification(String(payload.title || 'Grok Build'), {
      body: String(payload.body || 'Turn completed.'),
      icon: '/public/icon-192.png',
      badge: '/public/icon-192.png',
      tag: String(payload.tag || 'grok-turn'),
      data: { url: typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : '/' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetPath = (event.notification && event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetPath);
      return undefined;
    })
  );
});
