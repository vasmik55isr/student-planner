// Service worker: сохраняет файлы приложения на устройстве, чтобы оно открывалось без интернета.
// Стратегия: сначала показываем сохранённую копию (быстро и офлайн), а в фоне скачиваем свежую.
// Поэтому после обновления приложения изменения видны со второго открытия.
// При изменении списка файлов увеличьте номер версии.
const CACHE = 'planner-v3';
const FILES = [
  './',
  'index.html',
  'manifest.json',
  'css/style.css',
  'js/app.js',
  'js/backup.js',
  'js/dates.js',
  'js/db.js',
  'js/dialogs.js',
  'js/gemini.js',
  'js/imports.js',
  'js/plan.js',
  'js/planner.js',
  'js/reminders.js',
  'js/settings.js',
  'js/ui.js',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Запросы к Gemini и другим сайтам не трогаем — они всегда идут в интернет
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // Копия хранится под адресом без «?…», чтобы у одной страницы была одна копия
  const url = new URL(req.url);
  url.search = '';
  const key = url.href;

  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(key);
    // cache: 'no-cache' — спросить сервер, не изменился ли файл (а не брать старую копию браузера)
    const fresh = fetch(req, { cache: 'no-cache' })
      .then((res) => { if (res.ok) cache.put(key, res.clone()); return res; })
      .catch(() => null);
    if (cached) { e.waitUntil(fresh); return cached; }
    return (await fresh) || (await cache.match('index.html')) || Response.error();
  }));
});
