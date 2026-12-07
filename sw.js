const CACHE_NAME = 'andheri-doors-v4';
const META_CACHE = 'andheri-notif-meta-v1';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== META_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept Google Apps Script or cache-busted checks
  if (url.hostname === 'script.google.com' || url.hostname === 'script.googleusercontent.com' || url.searchParams.has('_t') || url.searchParams.has('_v')) {
    return;
  }

  // Cache static third-party libraries (Three.js CDN, Tailwind CDN) stale-while-revalidate for instant mobile loads
  if (url.origin !== self.location.origin) {
    if (url.hostname === 'cdnjs.cloudflare.com' || url.hostname === 'cdn.tailwindcss.com') {
      event.respondWith(
        caches.match(req).then((cached) => {
          const net = fetch(req)
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) {
                const copy = res.clone();
                caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
              }
              return res;
            })
            .catch(() => cached);
          return cached || net;
        })
      );
    }
    return;
  }

  // Network-first for HTML navigations so pushed updates apply immediately online
  const isHtml = req.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/');
  if (isHtml) {
    const netReq = req.mode === 'navigate' ? new Request(req.url, { cache: 'no-store' }) : req;
    event.respondWith(
      fetch(netReq)
        .then((res) => {
          if (res && res.ok) {
            const copy1 = res.clone();
            const copy2 = res.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put('./index.html', copy1);
              cache.put('./', copy2);
            });
          }
          return res;
        })
        .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html') || caches.match('./')))
    );
    return;
  }

  // Stale-while-revalidate for static local assets
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Andheri Site (Doors)';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || 'Doors or payment status updated.',
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: data.tag || 'andheri-push',
      renotify: true,
      data: { url: data.url || './' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.indexOf('/andheri-site-doors') !== -1 || client.url.indexOf(self.registration.scope) === 0) {
          if ('focus' in client) return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener('periodicsync', (event) => {
  if (event.tag !== 'andheri-bg-sync') return;
  event.waitUntil((async () => {
    try {
      const mCache = await caches.open(META_CACHE);
      const mRes = await mCache.match('./_notif_meta.json');
      if (!mRes) return;
      const meta = await mRes.json();
      if (!meta || !meta.sheetUrl) return;
      const res = await fetch(meta.sheetUrl + (meta.sheetUrl.includes('?') ? '&' : '?') + 't=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      const st = (json && json.state) ? json.state : json;
      if (!st || !st.floors) return;
      let done = 0;
      for (let f = 1; f <= 22; f++) {
        const fl = st.floors[f];
        if (!fl || !fl.flats) continue;
        for (let n = 1; n <= 6; n++) {
          const doors = (fl.flats[n] && fl.flats[n].doors) || [];
          doors.forEach((d) => { if (d && d.done) done++; });
        }
      }
      if (typeof meta.lastDone === 'number' && done !== meta.lastDone) {
        meta.lastDone = done;
        await mCache.put('./_notif_meta.json', new Response(JSON.stringify(meta)));
        await self.registration.showNotification('Andheri Doors Updated', {
          body: `Door progress changed (${done} completed records).`,
          icon: './icons/icon-192.png',
          badge: './icons/icon-192.png',
          tag: 'andheri-bg-update',
          renotify: true,
          data: { url: './' }
        });
      }
    } catch (_) {}
  })());
});
