// Service worker: сохраняет файлы приложения на устройстве, чтобы оно открывалось без интернета.
// Как приходят обновления:
//   1. Приложение всегда открывается из сохранённой копии (быстро и без интернета).
//   2. Браузер сам проверяет, не изменился ли этот файл (sw.js) на сайте.
//   3. Если изменился — новая версия целиком скачивается в фоне и ждёт.
//   4. В приложении появляется полоса «Доступна новая версия — Обновить»; по кнопке страница
//      перезагружается уже с новой версией.
// ПОЭТОМУ ПРИ ЛЮБОМ ИЗМЕНЕНИИ ПРИЛОЖЕНИЯ НУЖНО УВЕЛИЧИТЬ НОМЕР В CACHE — иначе обновление не придёт.
const CACHE = 'planner-v6';
const FILES = [
  './',
  'index.html',
  'manifest.json',
  'css/style.css',
  'js/aiwait.js',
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

// Скачать новую версию целиком. Сразу она не включается — ждёт кнопки «Обновить»
// (если это первая установка, включается сразу: старой версии нет).
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

// Кнопка «Обновить» в приложении
self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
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

  // Сначала сохранённая копия этой версии; если файла в ней нет — из интернета
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(key);
    if (cached) return cached;
    try {
      const res = await fetch(req, { cache: 'no-cache' });
      if (res.ok) cache.put(key, res.clone());
      return res;
    } catch {
      return (await cache.match(new URL('index.html', self.location).href)) || Response.error();
    }
  }));
});
