/* Bijay Cup service worker: app-shell caching for low-bandwidth; network-first for APIs and live data.
   Offline guarantee (scoped): the PUBLIC static shells ('/', '/live', '/live.html') plus the static
   assets they load are precached, so a reload without connectivity opens the app and renders its
   explicit connection state instead of the browser error page. These shell bytes are identical for
   every visitor. No authenticated HTML, no /api response and no /ws payload is ever cached here -
   all live data stays network-only, so this worker retains no private data. The cache name carries
   the deploy version: every deploy installs a fresh cache and activate() wipes the previous one. */
var CACHE = 'bijaycup-shell-1793786081';
var SHELL_PAGES = ['/', '/live', '/live.html'];
var SHELL = SHELL_PAGES.concat([
  'styles.css', 'theme-dark.css', 'theme-light.css',
  'edition.js', 'engine.js', 'dls.js', 'badminton.js', 'rally.js', 'basketball.js', 'kabaddi.js', 'khokho.js',
  'app.js', 'hold.js', 'lineup-ui.js', 'sports.js', 'sports2.js', 'spectator.js', 'standings.js',
  'vendor/qrcode.js', 'vendor/html2canvas.min.js',
  'manifest.webmanifest', 'logos/favicon.ico', 'logos/outr-gss-192.png'
]);
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.pathname.indexOf('/api/') === 0 || url.pathname === '/ws') return;   /* always live */
  if (url.origin !== location.origin) return;
  /* navigations: network-first so online users always get the current shell; on network failure
     serve the precached copy of that exact shell page (only the three public shells qualify) */
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).then(function (r) {
        if (r.ok && SHELL_PAGES.indexOf(url.pathname) !== -1) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(new Request(url.pathname), copy); });
        }
        return r;
      }).catch(function () {
        if (SHELL_PAGES.indexOf(url.pathname) === -1) return Promise.resolve(Response.error());
        return caches.open(CACHE).then(function (c) { return c.match(new Request(url.pathname), { ignoreSearch: true }); }).then(function (hit) { return hit || Response.error(); });
      })
    );
    return;
  }
  /* static assets: network-first, cached only when the URL is a KNOWN PUBLIC asset -
     a precached shell file or a file under the public /logos, /vendor or /fonts dirs.
     There is no same-origin upload or file route (team logos/news photos are external
     https URLs; all dynamic content flows via /api/*, which is excluded above), and this
     allowlist keeps any future route from ever being cached by accident. */
  var path = url.pathname.replace(/^\//, '');
  var cacheable = SHELL.indexOf(path) !== -1 || /^\/(logos|vendor|fonts)\//.test(url.pathname);
  e.respondWith(
    fetch(e.request).then(function (r) {
      if (r.ok && cacheable) {
        var copy = r.clone();
        caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      }
      return r;
    }).catch(function () {
      /* scoped to THIS deploy's cache (never a global caches.match across old caches);
         ignoreSearch: a ?v= asset URL matches its precached unversioned entry - safe because
         one deploy's bytes exist in a cache at a time */
      return caches.open(CACHE).then(function (c) { return c.match(e.request, { ignoreSearch: true }); }).then(function (hit) { return hit || Response.error(); });
    })
  );
});

/* Web Push: show the notification the worker sent, open the app on tap. */
self.addEventListener('push', function (e) {
  var data = { title: 'OUTR GSS', body: '', url: '/live.html' };
  try { if (e.data) { var j = e.data.json(); if (j && j.title) data = j; } } catch (err) {}
  e.waitUntil(self.registration.showNotification(data.title, {
    body: data.body || '',
    data: { url: data.url || '/live.html' }
  }).then(function () {
    /* let open tabs refresh their notification badge immediately */
    return clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (wins) {
      wins.forEach(function (w) { w.postMessage({ type: 'bc-push-received', data: data }); });
    });
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/live.html';
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (wins) {
    for (var i = 0; i < wins.length; i++) { if (wins[i].url.indexOf('/live.html') !== -1) return wins[i].focus(); }
    return clients.openWindow(url);
  }));
});
