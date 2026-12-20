// Keeps the app's own files on the phone so it opens with no signal.
// Bump VERSION whenever you change index.html, app.js or config.js
// (and the matching ?v=N on the script tags in index.html).
var VERSION = "att-v8";
var FILES = ["./", "index.html", "app.js", "config.js", "manifest.json", "icon.svg", "icon-180.png", "icon-512.png"];
self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener("fetch", function (e) {
  var u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return; // Google APIs go straight to the network
  // Network first (so updates arrive), falling back to the saved copy offline.
  e.respondWith(fetch(e.request).then(function (r) {
    // Only keep good copies: a passing error page must never replace the offline copy.
    if (r.ok) { var copy = r.clone(); caches.open(VERSION).then(function (c) { c.put(e.request, copy); }); return r; }
    return caches.match(e.request, { ignoreSearch: true }).then(function (c) { return c || r; });
  }).catch(function () {
    return caches.match(e.request, { ignoreSearch: true }).then(function (r) { return r || caches.match("index.html"); });
  }));
});
