// Keeps the app available offline and adds the headers it needs on hosts that
// don't send them. vite.config.ts fills in the two constants and writes the
// result to dist/sw.js.
// Other sites can share this origin, as projects on GitHub Pages do, so only
// touch caches with this prefix.
const PREFIX = 'web-sandbox-';
const VERSION = `${PREFIX}__VERSION__`;
const FILES = __FILES__;
const ISOLATION_HEADERS = __HEADERS__;
const VM_WORKER_CSP = __VM_WORKER_CSP__;

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(VERSION).then((cache) =>
      cache.addAll(FILES.map((file) => new Request(file, { cache: 'no-cache' }))),
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(PREFIX) && name !== VERSION) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

async function respond(request) {
  const cache = await caches.open(VERSION);
  const url = new URL(request.url);
  // Hosts that send "Vary: Origin" would otherwise hide cached scripts, which
  // were stored without an Origin header.
  let response = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
  if (!response) {
    response = await fetch(request);
    // The page keeps the disk and snapshot in its own storage.
    if (response.status === 200 && !url.pathname.endsWith('.bin')) {
      await cache.put(request, response.clone());
    }
  }
  if (response.type === 'opaque' || response.status === 0) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) headers.set(name, value);
  if (url.pathname.includes('vm.worker')) headers.set('Content-Security-Policy', VM_WORKER_CSP);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // Model downloads go straight to the network; the model code caches those.
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith(respond(request));
});
