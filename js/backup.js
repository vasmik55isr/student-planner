// Резервная копия: экспорт всех данных в JSON-файл и импорт обратно.
// Так можно перенести данные с Mac на iPhone (и обратно) или сохранить их на всякий случай.
// Ключ Gemini в файл НЕ попадает: файл может оказаться в iCloud, почте или мессенджере.
import * as db from './db.js';
import * as D from './dates.js';
import { $, showMsg } from './ui.js';
import { ask, confirmDanger } from './dialogs.js';

const STORES = ['events', 'categories', 'academic', 'tasks', 'suggestions', 'settings'];
// Не сохраняются в файл и не перезаписываются при загрузке копии: ключ и данные этого устройства
// (aiTimes — сколько длились запросы к AI именно на этом устройстве; раньше копия их стирала).
const SECRET_SETTINGS = ['geminiKey', 'geminiModel', 'geminiLiteModel', 'geminiSafe', 'aiUsage', 'aiTimes'];
const FORMAT = 'student-planner-backup';

async function collect() {
  const data = {};
  for (const store of STORES) data[store] = await db.getAll(store);
  data.settings = data.settings.filter((s) => !SECRET_SETTINGS.includes(s.key));
  return { format: FORMAT, version: 1, exportedAt: new Date().toISOString(), data };
}

function fileName() {
  const d = D.today();
  return `planner-backup-${d.getFullYear()}-${D.pad(d.getMonth() + 1)}-${D.pad(d.getDate())}.json`;
}

function status(msg, isError = false) {
  const elem = $('#backup-status');
  elem.className = isError ? 'error' : 'hint';
  showMsg(elem, msg);
}

// Скачать файл (на Mac он попадает в «Загрузки»)
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportData() {
  const backup = await collect();
  const json = JSON.stringify(backup, null, 1);
  const name = fileName();
  const file = new File([json], name, { type: 'application/json' });
  const counts = `событий: ${backup.data.events.length}, заданий: ${backup.data.tasks.length}`;

  // На iPhone — стандартное окно «Поделиться» (Сохранить в Файлы, AirDrop, Почта…)
  const touch = matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      status(`✓ Копия готова (${counts}).`);
      return;
    } catch (err) {
      if (err.name === 'AbortError') return status('Сохранение отменено.');
      // иначе — пробуем обычное скачивание
    }
  }
  download(file, name);
  status(`✓ Файл ${name} сохранён в «Загрузки» (${counts}).`);
}

function isValidBackup(b) {
  return b && b.format === FORMAT && b.data && typeof b.data === 'object'
    && STORES.every((s) => b.data[s] === undefined || Array.isArray(b.data[s]));
}

async function importData(file) {
  let backup;
  try {
    backup = JSON.parse(await file.text());
  } catch {
    return status('Это не файл резервной копии (не удалось прочитать JSON).', true);
  }
  if (!isValidBackup(backup)) return status('Это не файл резервной копии планировщика.', true);

  const d = backup.data;
  const when = backup.exportedAt ? D.formatDate(new Date(backup.exportedAt)) : 'неизвестно';
  const ok = await confirmDanger(
    `Копия от ${when}: событий — ${(d.events || []).length}, заданий — ${(d.tasks || []).length}.\n\n`
    + 'Все текущие данные на этом устройстве будут заменены данными из файла. '
    + 'Ключ Gemini останется прежним. Продолжить?',
    'Заменить', 'Загрузить копию');
  if (!ok) return status('Загрузка отменена.');

  for (const store of STORES) {
    if (store === 'settings') {
      // Удаляем все настройки, кроме ключа Gemini
      for (const s of await db.getAll('settings')) {
        if (!SECRET_SETTINGS.includes(s.key)) await db.remove('settings', s.key);
      }
    } else {
      await db.clear(store);
    }
    for (const item of d[store] || []) {
      if (store === 'settings' && SECRET_SETTINGS.includes(item.key)) continue;
      await db.put(store, item);
    }
  }
  await ask({ title: 'Готово', message: 'Данные загружены. Приложение перезапустится.', cancel: null });
  location.reload();
}

export function initBackup() {
  $('#backup-export').addEventListener('click', () => {
    exportData().catch((err) => status(`Не удалось сохранить: ${err.message}`, true));
  });
  $('#backup-import').addEventListener('click', () => $('#backup-file').click());
  $('#backup-file').addEventListener('change', () => {
    const file = $('#backup-file').files[0];
    $('#backup-file').value = '';
    if (file) importData(file).catch((err) => status(`Не удалось загрузить: ${err.message}`, true));
  });
}

export function resetBackupStatus() {
  status('');
}
