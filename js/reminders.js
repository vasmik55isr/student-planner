// Напоминания через Календарь Apple: события выбранной недели выгружаются в файл .ics
// с встроенным напоминанием. Главное приложение — планировщик, Календарь нужен только для оповещений.
//
// Чтобы при повторной выгрузке события не дублировались:
// 1) у каждого события постоянный идентификатор (UID) — Календарь по нему узнаёт «то же самое» событие;
// 2) приложение помнит, что уже выгружено, и по умолчанию выгружает только новые и изменённые события,
//    а про удалённые и перенесённые подсказывает, что их нужно удалить в Календаре вручную.
import * as db from './db.js';
import * as D from './dates.js';
import { $, el, showMsg } from './ui.js';

const ALARM_OPTIONS = [
  [0, 'в момент начала'], [5, 'за 5 минут'], [10, 'за 10 минут'], [15, 'за 15 минут'],
  [30, 'за 30 минут'], [60, 'за 1 час'], [120, 'за 2 часа'],
];
const DEFAULT_ALARM = 15;
const EXPORTED_KEY = 'icsExported'; // что уже выгружено: { "idсобытия|дата": { hash, title, date, start, end, seq } }

let ctx;          // { state, eventsOn, categoryName }
let pending = null; // подготовленная выгрузка, ждёт нажатия кнопки

const isTouch = () => matchMedia('(pointer: coarse)').matches;

// ---------- Формат iCalendar (.ics) ----------

function esc(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// Строки длиннее 75 байт по правилам формата переносятся (не разрывая буквы иврита и кириллицы)
function fold(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts = [];
  let cur = '';
  let curLen = 0;
  for (const ch of line) {
    const len = enc.encode(ch).length;
    const limit = parts.length ? 74 : 75; // у продолжения первый символ — пробел
    if (curLen + len > limit) { parts.push(cur); cur = ''; curLen = 0; }
    cur += ch;
    curLen += len;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

const icsDate = (iso, time) => `${iso.replace(/-/g, '')}T${time.replace(':', '')}00`;

function utcStamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function buildIcs(items, alarmMin) {
  const now = utcStamp();
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Student Planner//RU',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Планировщик',
  ];
  for (const it of items) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${it.uid}`,
      `SEQUENCE:${it.seq}`,
      `DTSTAMP:${now}`,
      `LAST-MODIFIED:${now}`,
      // Время без часового пояса — Календарь покажет его как местное время телефона
      `DTSTART:${icsDate(it.date, it.start)}`,
      `DTEND:${icsDate(it.date, it.end)}`,
      `SUMMARY:${esc(it.title)}`,
    );
    if (it.description) lines.push(`DESCRIPTION:${esc(it.description)}`);
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${esc(it.title)}`,
      `TRIGGER:-PT${alarmMin}M`,
      'END:VALARM',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// ---------- Какие события выгружать ----------

function weekDays(weekISO) {
  const start = D.fromISO(weekISO);
  return Array.from({ length: 7 }, (_, i) => D.toISO(D.addDays(start, i)));
}

// Все события недели (без неподтверждённых предложений AI) выбранных категорий
function weekItems(weekISO, categories) {
  const items = [];
  for (const iso of weekDays(weekISO)) {
    for (const ev of ctx.eventsOn(iso)) {
      if (!categories.includes(ev.categoryId)) continue;
      const key = `${ev.id}|${iso}`;
      const note = ev.note ? `${ev.note}\n` : '';
      items.push({
        key,
        uid: `${ev.id}-${iso.replace(/-/g, '')}@student-planner`,
        title: ev.title,
        date: iso,
        start: ev.start,
        end: ev.end,
        description: `${note}${ctx.categoryName(ev.categoryId)} · из приложения «Планировщик»`,
      });
    }
  }
  return items.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
}

const hashOf = (it, alarmMin) => [it.title, it.date, it.start, it.end, it.description, alarmMin].join('|');

async function getExported() {
  return (await db.getSetting(EXPORTED_KEY)) || {};
}

// Сравнить события недели с тем, что уже выгружено
async function prepare() {
  const weekISO = $('#rem-week').value;
  const alarmMin = Number($('#rem-alarm').value);
  const categories = [...$('#rem-cats').querySelectorAll('input:checked')].map((c) => c.value);
  const all = $('#rem-all').checked;
  const exported = await getExported();
  const days = new Set(weekDays(weekISO));

  const items = weekItems(weekISO, categories);
  const fresh = [];
  const changed = [];
  let same = 0;
  for (const it of items) {
    const old = exported[it.key];
    it.hash = hashOf(it, alarmMin);
    it.seq = old ? (old.hash === it.hash ? old.seq : old.seq + 1) : 0;
    if (!old) fresh.push(it);
    else if (old.hash !== it.hash) changed.push({ it, old });
    else same++;
  }
  const keys = new Set(items.map((it) => it.key));
  const removed = Object.entries(exported)
    .filter(([key, v]) => days.has(v.date) && !keys.has(key))
    .map(([key, v]) => ({ key, ...v }));

  const toExport = all ? items : [...fresh, ...changed.map((c) => c.it)];
  pending = { weekISO, alarmMin, toExport, removed, exported };
  renderSummary({ items, fresh, changed, same, removed, all });
}

const when = (v) => `${D.DAY_SHORT[D.fromISO(v.date).getDay()]} ${D.formatShort(D.fromISO(v.date))}, ${D.timeRange(v.start, v.end)}`;

function renderSummary({ items, fresh, changed, same, removed, all }) {
  const box = $('#rem-summary');
  const parts = [];
  if (!items.length) {
    parts.push(el('p', { textContent: 'На этой неделе нет событий выбранных категорий.' }));
  } else if (all) {
    parts.push(el('p', { textContent: `Будут выгружены все события недели: ${items.length}.` }));
    if (same + changed.length) {
      parts.push(el('p', { class: 'hint',
        textContent: 'Часть из них уже была в Календаре. Если появятся копии — удалите календарь «Планировщик» '
          + 'в Календаре, создайте его заново и выгрузите неделю ещё раз.' }));
    }
  } else {
    parts.push(el('p', { textContent:
      `Новых: ${fresh.length}, изменённых: ${changed.length}, уже в Календаре без изменений: ${same}.` }));
    if (!fresh.length && !changed.length) {
      parts.push(el('p', { class: 'hint', textContent: 'Выгружать нечего — Календарь уже в порядке.' }));
    }
  }
  if (!all && changed.length) {
    parts.push(el('p', { class: 'hint', textContent: 'Изменённые события. Обычно Календарь обновляет их сам; '
      + 'если старая версия осталась — удалите её в Календаре:' }));
    parts.push(el('ul', { class: 'rem-list' }, ...changed.map(({ it, old }) => {
      const title = el('span', { dir: 'auto', textContent: old.title });
      if (when(old) !== when(it)) return el('li', {}, title, ` — было ${when(old)}, стало ${when(it)}`);
      if (old.title !== it.title) {
        return el('li', {}, title, ` (${when(it)}) — новое название: `, el('span', { dir: 'auto', textContent: it.title }));
      }
      return el('li', {}, title, ` (${when(it)}) — изменились заметка или напоминание`);
    })));
  }
  if (removed.length) {
    parts.push(el('p', { class: 'hint', textContent:
      'Эти события удалены или перенесены в приложении. Файл не может удалить их из Календаря — '
      + 'удалите их там вручную:' }));
    parts.push(el('ul', { class: 'rem-list' }, ...removed.map((v) =>
      el('li', {}, el('span', { dir: 'auto', textContent: v.title }), ` — ${when(v)}`))));
  }
  box.replaceChildren(...parts);
  $('#rem-export').disabled = !pending.toExport.length && !pending.removed.length;
  $('#rem-export').textContent = pending.toExport.length ? 'Добавить в Календарь' : 'Отметить как сделано';
  $('#rem-share').hidden = !isTouch() || !pending.toExport.length;
}

// Запомнить, что выгружено (и забыть удалённые — о них уже сказано)
async function markExported() {
  const exported = { ...pending.exported };
  for (const v of pending.removed) delete exported[v.key];
  for (const it of pending.toExport) {
    exported[it.key] = { hash: it.hash, seq: it.seq, title: it.title, date: it.date, start: it.start, end: it.end };
  }
  // Старые недели (больше двух месяцев назад) не храним
  const cutoff = D.toISO(D.addDays(D.today(), -60));
  for (const [key, v] of Object.entries(exported)) if (v.date < cutoff) delete exported[key];
  await db.setSetting(EXPORTED_KEY, exported);
}

function makeFile() {
  const ics = buildIcs(pending.toExport, pending.alarmMin);
  const name = `planner-${pending.weekISO}.ics`;
  return new File([ics], name, { type: 'text/calendar' });
}

function status(msg, isError = false) {
  const e = $('#rem-status');
  e.className = isError ? 'error' : 'hint';
  showMsg(e, msg);
}

async function exportNow() {
  if (!pending) return;
  if (pending.toExport.length) {
    const file = makeFile();
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    if (isTouch()) {
      // iPhone: Safari сам открывает файл календаря и предлагает «Добавить все»
      a.target = '_blank';
    } else {
      // Mac: файл сохраняется в «Загрузки», двойной щелчок открывает его в Календаре
      a.download = file.name;
    }
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const n = pending.toExport.length;
  const removed = pending.removed;
  await markExported();
  const removedText = removed.length
    ? `\nНе забудьте удалить в Календаре: ${removed.map((v) => `${D.isolate(v.title)} (${when(v)})`).join('; ')}.`
    : '';
  status((n
    ? `✓ Готово: событий в файле — ${n}. ${isTouch() ? 'Нажмите «Добавить все» и выберите календарь «Планировщик».'
      : 'Откройте файл из «Загрузок» двойным щелчком и выберите календарь «Планировщик».'}`
    : '✓ Отмечено.') + removedText);
  await prepare();
}

// Запасной способ на iPhone: «Поделиться» → «Сохранить в Файлы» / Почта / AirDrop
async function shareFile() {
  if (!pending?.toExport.length) return;
  const file = makeFile();
  if (!(navigator.canShare && navigator.canShare({ files: [file] }))) {
    return status('Это устройство не умеет делиться файлом — используйте кнопку «Добавить в Календарь».', true);
  }
  try {
    await navigator.share({ files: [file], title: file.name });
  } catch (err) {
    if (err.name === 'AbortError') return;
    return status(`Не удалось поделиться: ${err.message}`, true);
  }
  await markExported();
  status(`✓ Файл с событиями (${file.name}) передан. Откройте его и добавьте события в календарь «Планировщик».`);
  await prepare();
}

// ---------- Окно ----------

function fillWeeks() {
  const sel = $('#rem-week');
  sel.replaceChildren();
  const cur = D.startOfWeek(D.today());
  for (let i = 0; i <= 3; i++) {
    const s = D.addDays(cur, 7 * i);
    const note = i === 0 ? ' (текущая)' : i === 1 ? ' (следующая)' : '';
    sel.add(new Option(`${D.formatShort(s)} – ${D.formatDate(D.addDays(s, 6))}${note}`, D.toISO(s)));
  }
  // В субботу текущая неделя уже закончилась — по умолчанию следующая
  sel.selectedIndex = D.today().getDay() === 6 ? 1 : 0;
}

async function fillCategories() {
  const saved = await db.getSetting('icsCategories');
  const cats = [...ctx.state.categories].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
  $('#rem-cats').replaceChildren(...cats.map((c) => {
    const cb = el('input', { type: 'checkbox', value: c.id, checked: !saved || saved.includes(c.id) });
    cb.addEventListener('change', async () => {
      const ids = [...$('#rem-cats').querySelectorAll('input:checked')].map((x) => x.value);
      await db.setSetting('icsCategories', ids);
      prepare();
    });
    return el('label', { class: 'check' }, cb,
      el('span', { class: 'rem-dot', style: `background:${c.color}` }), el('span', { dir: 'auto', textContent: c.name }));
  }));
}

export async function openReminders() {
  fillWeeks();
  const alarm = (await db.getSetting('icsAlarm')) ?? DEFAULT_ALARM;
  $('#rem-alarm').value = String(alarm);
  $('#rem-all').checked = false;
  await fillCategories();
  status('');
  // При первом использовании раскрыта инструкция для этого устройства, потом — обе свёрнуты
  const firstTime = !Object.keys(await getExported()).length;
  $('#rem-howto-iphone').open = firstTime && isTouch();
  $('#rem-howto-mac').open = firstTime && !isTouch();
  await prepare();
  $('#rem-dialog').showModal();
}

export function initReminders(context) {
  ctx = context;
  for (const [min, label] of ALARM_OPTIONS) $('#rem-alarm').add(new Option(label, String(min)));
  $('#rem-alarm').addEventListener('change', async () => {
    await db.setSetting('icsAlarm', Number($('#rem-alarm').value));
    prepare();
  });
  $('#rem-week').addEventListener('change', () => { status(''); prepare(); });
  $('#rem-all').addEventListener('change', prepare);
  $('#rem-export').addEventListener('click', () => exportNow().catch((e) => status(e.message, true)));
  $('#rem-share').addEventListener('click', () => shareFile().catch((e) => status(e.message, true)));
  $('#rem-close').addEventListener('click', () => $('#rem-dialog').close());
}
