/* Service worker: app funciona offline (shell em cache). Dados da API nunca vão pro cache aqui;
 * o app guarda o último plano no localStorage e a fila no IndexedDB. */
const CACHE = 'prioridades-v2.17.13';
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'estudo.json', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/badge-96.png',
  'chars/ryo.webp', 'chars/nara.webp', 'chars/boru.webp', 'chars/vik.webp', 'chars/duque.webp', 'chars/furia.webp',
  'fonts/inter-medium.woff2', 'fonts/inter-semibold.woff2', 'fonts/inter-extrabold.woff2', 'fonts/inter-black.woff2', 'fonts/inter-display-black.woff2', 'fonts/jbmono-extrabold.woff2'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // API do Google passa direto
  // rede primeiro (pega atualizações), cache se offline
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }) // fura o cache HTTP do GitHub Pages (10 min)
      .then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(list => {
    if (list.length) return list[0].focus();
    return self.clients.openWindow('./');
  }));
});

// Background Sync (Chrome Android): pede pro app aberto sincronizar
self.addEventListener('sync', e => {
  if (e.tag === 'fila') e.waitUntil(self.clients.matchAll().then(cs => cs.forEach(c => c.postMessage('sync'))));
});
