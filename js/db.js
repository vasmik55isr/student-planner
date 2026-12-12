// Хранилище данных на устройстве (IndexedDB).
// Данные никуда не отправляются — они остаются в браузере.

const DB_NAME = 'student-planner';
const DB_VERSION = 3; // v2: академический календарь и настройки; v3: задания и предложения AI

let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('categories')) db.createObjectStore('categories', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('academic')) db.createObjectStore('academic', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('suggestions')) db.createObjectStore('suggestions', { keyPath: 'id' });
      };
      // Другая вкладка со старой версией приложения не даёт обновить хранилище
      req.onblocked = () => {
        document.body.insertAdjacentHTML('afterbegin',
          '<p style="padding:12px;background:#fff6e0;margin:0">Приложение обновилось. '
          + 'Закройте другие вкладки или окна с планировщиком — тогда эта страница продолжит работу.</p>');
      };
      req.onsuccess = () => {
        const db = req.result;
        // Если новая версия приложения в другой вкладке хочет обновить хранилище — уступаем ей
        db.onversionchange = () => { db.close(); location.reload(); };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, action) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const getAll = (store) => run(store, 'readonly', (s) => s.getAll());
export const get = (store, key) => run(store, 'readonly', (s) => s.get(key));
export const put = (store, obj) => run(store, 'readwrite', (s) => s.put(obj));
export const remove = (store, id) => run(store, 'readwrite', (s) => s.delete(id));
export const clear = (store) => run(store, 'readwrite', (s) => s.clear());

// Настройки хранятся как пары «название → значение»
export async function getSetting(key) {
  const row = await get('settings', key);
  return row ? row.value : undefined;
}
export const setSetting = (key, value) => put('settings', { key, value });
export const removeSetting = (key) => remove('settings', key);
