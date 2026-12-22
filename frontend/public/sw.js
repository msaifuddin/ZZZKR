/* Service worker: offline app shell, cached map tiles, and push notifications.
   API responses are never cached here, so stale vehicle data is never served
   as if it were current. */
const SHELL = 'shell-v2';
const TILES = 'tiles-v1'; // versioned on its own, so a new shell keeps the saved map tiles
// When an icon changes, raise ?v= here, in index.html, manifest.webmanifest and
// Logo.svelte, and raise SHELL.
const ICON = '/icons/icon-192.png?v=2';
const BADGE = '/icons/badge-96.png?v=2'; // white on transparent: Android uses only its shape

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/manifest.webmanifest?v=2', ICON])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, TILES].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // always network
  if (url.pathname.startsWith('/tiles/')) {
    event.respondWith(
      caches.open(TILES).then(async (c) => {
        const hit = await c.match(event.request);
        if (hit) return hit;
        const res = await fetch(event.request);
        if (res.ok) c.put(event.request, res.clone());
        return res;
      }),
    );
    return;
  }
  // Built files have a hash in their name and icons a ?v=, so a saved copy is never out of date.
  if (url.pathname.startsWith('/assets/') || (url.pathname.startsWith('/icons/') && url.searchParams.has('v'))) {
    event.respondWith(
      caches.open(SHELL).then(async (c) => {
        const hit = await c.match(event.request);
        if (hit) return hit;
        const res = await fetch(event.request);
        if (res.ok) c.put(event.request, res.clone());
        return res;
      }),
    );
    return;
  }
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          // Not an error page or a redirect to the sign-in: those must not replace the saved app.
          if (res.ok && !res.redirected) {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put('/', copy));
          }
          return res;
        })
        .catch(() => caches.match('/')),
    );
  }
});

self.addEventListener('push', (event) => {
  let data = { title: 'ZZZKR', body: '', url: '/activity' };
  try {
    data = { ...data, ...event.data.json() };
  } catch (e) {
    data.body = event.data ? event.data.text() : '';
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: ICON,
      badge: BADGE,
      data: { url: data.url },
      tag: data.title,
      renotify: true, // a repeat replaces the old one, but still sounds and vibrates
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) {
          c.navigate(target);
          return c.focus();
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
