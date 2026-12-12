// Импорт со скриншота: расписание пар на неделю и годовой академический календарь.
import * as db from './db.js';
import * as D from './dates.js';
import { $, el, makeBtn, labeled, newId, makeTimePicker, normalizeTime, normalizeDate, showMsg } from './ui.js';
import { generateJSON, fileToPart, getApiKey } from './gemini.js';

// Типы событий академического календаря и их цвета
export const ACADEMIC_TYPES = {
  semester: { label: 'Семестр', color: '#546e7a' },
  exam: { label: 'Экзамены', color: '#e53935' },
  holiday: { label: 'Праздник', color: '#00897b' },
  vacation: { label: 'Каникулы', color: '#43a047' },
  other: { label: 'Другое', color: '#8d6e63' },
};

let ctx; // { state, render, openSettings }

// ---------- Общее: карточки проверки ----------

// Карточка одного распознанного элемента с кнопками «Удалить» и «Подтвердить».
function makeReviewCard(fields, rows, onChange) {
  const row = { confirmed: false };
  const err = el('p', { class: 'error', hidden: true });
  const okBtn = makeBtn('Подтвердить', 'btn', () => row.setConfirmed(!row.confirmed));
  const delBtn = makeBtn('Удалить', 'btn btn-danger', () => {
    rows.splice(rows.indexOf(row), 1);
    card.remove();
    onChange();
  });
  const card = el('div', { class: 'review-card' }, ...fields, err, el('div', { class: 'actions' }, delBtn, okBtn));
  row.el = card;
  row.setConfirmed = (v) => {
    row.confirmed = v;
    card.classList.toggle('confirmed', v);
    okBtn.textContent = v ? '✓ Подтверждено' : 'Подтвердить';
    okBtn.className = v ? 'btn btn-ok' : 'btn';
    onChange();
  };
  row.setError = (msg) => { showMsg(err, msg); card.classList.toggle('invalid', !!msg); };
  rows.push(row);
  return row;
}

function setBusy(btn, busy, text) {
  btn.disabled = busy;
  if (busy) { btn.dataset.text = btn.textContent; btn.textContent = text; } else if (btn.dataset.text) btn.textContent = btn.dataset.text;
}

function showPreview(img, file) {
  if (img.src) URL.revokeObjectURL(img.src);
  if (file && file.type.startsWith('image/')) {
    img.src = URL.createObjectURL(file);
    img.hidden = false;
  } else {
    img.removeAttribute('src');
    img.hidden = true;
  }
}

// ======================================================================
// Расписание пар на неделю
// ======================================================================

const SCHEDULE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    lessons: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          day: { type: 'INTEGER', description: '0=Sunday ... 6=Saturday' },
          subject: { type: 'STRING' },
          start: { type: 'STRING', description: 'HH:MM, 24-hour' },
          end: { type: 'STRING', description: 'HH:MM, 24-hour' },
          room: { type: 'STRING' },
        },
        required: ['day', 'subject', 'start', 'end'],
      },
    },
  },
  required: ['lessons'],
};

const SCHEDULE_PROMPT = `This image is a weekly class schedule of a university student in Israel.
The text is in HEBREW (written right-to-left). Extract every class session shown.

For each session return:
- day: day of week as a number: 0 = Sunday (ראשון, א׳), 1 = Monday (שני, ב׳), 2 = Tuesday (שלישי, ג׳),
  3 = Wednesday (רביעי, ד׳), 4 = Thursday (חמישי, ה׳), 5 = Friday (שישי, ו׳), 6 = Saturday (שבת).
- subject: the course name EXACTLY as written in Hebrew. Do NOT translate or transliterate.
  If the cell shows the session type (for example הרצאה, תרגול, מעבדה), append it after " - ".
- start, end: times in 24-hour format HH:MM.
- room: room / building if shown, otherwise an empty string.

If one course has several sessions, return each session separately.
Do not invent sessions that are not in the image. If there are no classes, return an empty list.`;

let schedRows = [];

// Воскресенье ближайшей недели: сегодня, если сегодня воскресенье, иначе следующее
function defaultWeekStart() {
  const t = D.today();
  return t.getDay() === 0 ? t : D.addDays(D.startOfWeek(t), 7);
}

function importedLessons(weekISO) {
  return ctx.state.events.filter((e) => e.source === 'schedule' && e.weekStart === weekISO);
}

function fillWeekSelect() {
  const sel = $('#sched-week');
  sel.innerHTML = '';
  const cur = D.startOfWeek(D.today());
  for (let i = -1; i <= 8; i++) {
    const s = D.addDays(cur, 7 * i);
    const note = i === 0 ? ' (текущая)' : i === 1 ? ' (следующая)' : '';
    sel.add(new Option(`${D.formatShort(s)} – ${D.formatDate(D.addDays(s, 6))}${note}`, D.toISO(s)));
  }
  sel.value = D.toISO(defaultWeekStart());
}

function updateExistingNotice() {
  const n = importedLessons($('#sched-week').value).length;
  $('#sched-existing').hidden = !n;
  $('#sched-existing-text').textContent = `На эту неделю уже загружено пар: ${n}.`;
  $('#sched-replace').checked = true;
}

async function openSchedule() {
  schedRows = [];
  $('#sched-rows').innerHTML = '';
  $('#sched-file').value = '';
  showPreview($('#sched-preview'), null);
  showMsg($('#sched-error'), '');
  fillWeekSelect();
  updateExistingNotice();
  $('#sched-nokey').hidden = !!(await getApiKey());
  $('#sched-step1').hidden = false;
  $('#sched-step2').hidden = true;
  $('#sched-dialog').showModal();
}

function addScheduleRow(item) {
  const day = el('select', { 'aria-label': 'День недели' });
  D.DAY_LONG.forEach((name, i) => day.add(new Option(name, i)));
  day.value = String(item.day);
  const subject = el('input', { dir: 'auto', value: item.subject || '', placeholder: 'Предмет', maxLength: 200 });
  const start = makeTimePicker(item.start || '08:00');
  const end = makeTimePicker(item.end || '09:30');
  const room = el('input', { dir: 'auto', value: item.room || '', placeholder: 'Аудитория (необязательно)', maxLength: 100 });

  const fields = [
    labeled('День', day),
    labeled('Предмет', subject),
    el('div', { class: 'row' }, labeled('Начало', start), labeled('Конец', end)),
    labeled('Аудитория', room),
  ];
  const row = makeReviewCard(fields, schedRows, updateScheduleSave);
  row.read = () => ({
    day: Number(day.value), subject: subject.value.trim(), start: start.getValue(), end: end.getValue(), room: room.value.trim(),
  });
  $('#sched-rows').appendChild(row.el);
  return row;
}

function updateScheduleSave() {
  const n = schedRows.filter((r) => r.confirmed).length;
  $('#sched-save').textContent = `Сохранить подтверждённые (${n})`;
  $('#sched-save').disabled = !n;
}

async function recognizeSchedule() {
  const file = $('#sched-file').files[0];
  const errBox = $('#sched-error');
  if (!file) return showMsg(errBox, 'Выберите скриншот расписания.');
  showMsg(errBox, '');
  const btn = $('#sched-recognize');
  setBusy(btn, true, 'Распознаю… (до минуты)');
  try {
    const result = await generateJSON([{ text: SCHEDULE_PROMPT }, await fileToPart(file)], SCHEDULE_SCHEMA);
    const lessons = (result.lessons || [])
      .map((l) => ({
        day: Number.isInteger(l.day) && l.day >= 0 && l.day <= 6 ? l.day : 0,
        subject: String(l.subject || '').trim(),
        start: normalizeTime(l.start) || '08:00',
        end: normalizeTime(l.end) || '09:30',
        room: String(l.room || '').trim(),
      }))
      .sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));

    schedRows = [];
    $('#sched-rows').innerHTML = '';
    lessons.forEach(addScheduleRow);
    showMsg($('#sched-error2'), '');
    $('#sched-found').textContent = lessons.length
      ? `Найдено пар: ${lessons.length}. Проверьте каждую: исправьте ошибки, лишние удалите, верные подтвердите. Сохранятся только подтверждённые.`
      : 'Gemini не нашёл пар на картинке. Можно добавить их вручную или выбрать другую картинку.';
    updateScheduleSave();
    $('#sched-step1').hidden = true;
    $('#sched-step2').hidden = false;
  } catch (err) {
    console.error(err);
    showMsg(errBox, err.message || 'Что-то пошло не так.');
  } finally {
    setBusy(btn, false);
  }
}

async function saveSchedule() {
  const confirmed = schedRows.filter((r) => r.confirmed);
  let ok = true;
  for (const r of schedRows) r.setError('');
  for (const r of confirmed) {
    const v = r.read();
    if (!v.subject) { r.setError('Введите название предмета.'); ok = false; }
    else if (D.timeToMin(v.end) <= D.timeToMin(v.start)) { r.setError('Конец должен быть позже начала.'); ok = false; }
  }
  if (!ok) return showMsg($('#sched-error2'), 'Исправьте отмеченные пары.');

  const weekISO = $('#sched-week').value;
  const weekStart = D.fromISO(weekISO);
  const old = importedLessons(weekISO);

  if (old.length && $('#sched-replace').checked) {
    for (const e of old) await db.remove('events', e.id);
    const oldIds = new Set(old.map((e) => e.id));
    ctx.state.events = ctx.state.events.filter((e) => !oldIds.has(e.id));
  }

  for (const r of confirmed) {
    const v = r.read();
    const ev = {
      id: newId(),
      title: v.subject,
      date: D.toISO(D.addDays(weekStart, v.day)),
      start: v.start,
      end: v.end,
      categoryId: 'lessons',
      note: v.room ? `Аудитория: ${v.room}` : '',
      room: v.room,
      repeat: null,
      skip: [],
      source: 'schedule',   // загружено из расписания
      weekStart: weekISO,   // на какую неделю
      createdAt: new Date().toISOString(),
    };
    await db.put('events', ev);
    ctx.state.events.push(ev);
  }

  $('#sched-dialog').close();
  ctx.state.view = 'week';
  ctx.state.date = weekStart;
  ctx.render();
}

function bindSchedule() {
  $('#sched-week').addEventListener('change', updateExistingNotice);
  $('#sched-file').addEventListener('change', () => {
    showPreview($('#sched-preview'), $('#sched-file').files[0]);
    showMsg($('#sched-error'), '');
  });
  $('#sched-recognize').addEventListener('click', recognizeSchedule);
  $('#sched-cancel').addEventListener('click', () => $('#sched-dialog').close());
  $('#sched-open-settings').addEventListener('click', () => { $('#sched-dialog').close(); ctx.openSettings(); });
  $('#sched-back').addEventListener('click', () => { $('#sched-step2').hidden = true; $('#sched-step1').hidden = false; });
  $('#sched-add-row').addEventListener('click', () => {
    const row = addScheduleRow({ day: 0, subject: '', start: '08:00', end: '09:30', room: '' });
    updateScheduleSave();
    row.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('#sched-confirm-all').addEventListener('click', () => schedRows.forEach((r) => r.setConfirmed(true)));
  $('#sched-save').addEventListener('click', saveSchedule);
}

// ======================================================================
// Годовой академический календарь
// ======================================================================

const ACADEMIC_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          type: { type: 'STRING', enum: Object.keys(ACADEMIC_TYPES) },
          title: { type: 'STRING' },
          startDate: { type: 'STRING', description: 'YYYY-MM-DD (Gregorian)' },
          endDate: { type: 'STRING', description: 'YYYY-MM-DD (Gregorian)' },
        },
        required: ['type', 'title', 'startDate', 'endDate'],
      },
    },
  },
  required: ['items'],
};

function academicPrompt() {
  return `This is the yearly academic calendar of a university in Israel (an image or a PDF).
The text is most likely in HEBREW. Today is ${D.toISO(D.today())}.

Extract every important date or period and classify it:
- "semester": start and end of each semester. Return the start and the end as SEPARATE one-day items
  (for example "תחילת סמסטר א׳" and "סיום סמסטר א׳"). Do not return a whole semester as one long range.
- "exam": exam periods and exam dates (for example מועד א׳, מועד ב׳, תקופת בחינות).
- "holiday": holidays and days without classes (for example ראש השנה, יום כיפור, פסח, יום העצמאות).
- "vacation": vacations / breaks (for example חופשת סמסטר, חופשת פסח).
- "other": anything else that matters for planning studies.

Rules:
- title: EXACTLY as written in the source language (Hebrew). Do NOT translate.
- startDate, endDate: Gregorian dates YYYY-MM-DD. If only Hebrew calendar dates are given, convert them.
  If the year is not written, infer it from the academic year shown and from today's date.
- For a single day, endDate equals startDate.
- Do not invent dates that are not in the source.`;
}

let acadRows = [];

async function openAcademic() {
  acadRows = [];
  $('#acad-rows').innerHTML = '';
  $('#acad-file').value = '';
  showPreview($('#acad-preview'), null);
  showMsg($('#acad-error'), '');
  const n = ctx.state.academic.length;
  $('#acad-existing').hidden = !n;
  $('#acad-existing-text').textContent = `Уже сохранено событий академического календаря: ${n}.`;
  $('#acad-replace').checked = true;
  $('#acad-nokey').hidden = !!(await getApiKey());
  $('#acad-step1').hidden = false;
  $('#acad-step2').hidden = true;
  $('#acad-dialog').showModal();
}

function typeSelect(value) {
  const sel = el('select', { 'aria-label': 'Тип' });
  for (const [k, t] of Object.entries(ACADEMIC_TYPES)) sel.add(new Option(t.label, k));
  sel.value = ACADEMIC_TYPES[value] ? value : 'other';
  return sel;
}

function dateInput(value) {
  const input = el('input', { type: 'date' });
  input.value = value || '';
  const hint = el('span', { class: 'hint' });
  const upd = () => { hint.textContent = input.value ? `${D.DAY_SHORT[D.fromISO(input.value).getDay()]}, ${D.formatDate(D.fromISO(input.value))}` : ''; };
  input.addEventListener('input', upd);
  upd();
  return { input, hint };
}

// Поля одного события академического календаря (для проверки и для редактирования)
function academicFields(item) {
  const type = typeSelect(item.type);
  const title = el('input', { dir: 'auto', value: item.title || '', placeholder: 'Название', maxLength: 200 });
  const start = dateInput(item.startDate);
  const end = dateInput(item.endDate);
  const fields = [
    labeled('Тип', type),
    labeled('Название', title),
    el('div', { class: 'row' },
      el('label', { class: 'field' }, el('span', { textContent: 'С' }), start.input, start.hint),
      el('label', { class: 'field' }, el('span', { textContent: 'По' }), end.input, end.hint)),
  ];
  const read = () => ({ type: type.value, title: title.value.trim(), startDate: start.input.value, endDate: end.input.value });
  return { fields, read };
}

function validateAcademic(v) {
  if (!v.title) return 'Введите название.';
  if (!v.startDate || !v.endDate) return 'Укажите даты.';
  if (v.endDate < v.startDate) return 'Дата «по» раньше даты «с».';
  return '';
}

function addAcademicRow(item) {
  const { fields, read } = academicFields(item);
  const row = makeReviewCard(fields, acadRows, updateAcademicSave);
  row.read = read;
  $('#acad-rows').appendChild(row.el);
  return row;
}

function updateAcademicSave() {
  const n = acadRows.filter((r) => r.confirmed).length;
  $('#acad-save').textContent = `Сохранить подтверждённые (${n})`;
  $('#acad-save').disabled = !n;
}

async function recognizeAcademic() {
  const file = $('#acad-file').files[0];
  const errBox = $('#acad-error');
  if (!file) return showMsg(errBox, 'Выберите скриншот или PDF.');
  showMsg(errBox, '');
  const btn = $('#acad-recognize');
  setBusy(btn, true, 'Распознаю… (до минуты)');
  try {
    const result = await generateJSON([{ text: academicPrompt() }, await fileToPart(file)], ACADEMIC_SCHEMA);
    const items = (result.items || [])
      .map((it) => {
        const startDate = normalizeDate(it.startDate) || '';
        return {
          type: ACADEMIC_TYPES[it.type] ? it.type : 'other',
          title: String(it.title || '').trim(),
          startDate,
          endDate: normalizeDate(it.endDate) || startDate,
        };
      })
      .sort((a, b) => a.startDate.localeCompare(b.startDate));

    acadRows = [];
    $('#acad-rows').innerHTML = '';
    items.forEach(addAcademicRow);
    showMsg($('#acad-error2'), '');
    $('#acad-found').textContent = items.length
      ? `Найдено: ${items.length}. Проверьте каждое событие: исправьте ошибки, лишние удалите, верные подтвердите. Сохранятся только подтверждённые.`
      : 'Gemini ничего не нашёл. Попробуйте другой файл или добавьте события вручную.';
    updateAcademicSave();
    $('#acad-step1').hidden = true;
    $('#acad-step2').hidden = false;
  } catch (err) {
    console.error(err);
    showMsg(errBox, err.message || 'Что-то пошло не так.');
  } finally {
    setBusy(btn, false);
  }
}

async function saveAcademic() {
  const confirmed = acadRows.filter((r) => r.confirmed);
  let ok = true;
  for (const r of acadRows) r.setError('');
  for (const r of confirmed) {
    const msg = validateAcademic(r.read());
    if (msg) { r.setError(msg); ok = false; }
  }
  if (!ok) return showMsg($('#acad-error2'), 'Исправьте отмеченные события.');

  if (ctx.state.academic.length && $('#acad-replace').checked) {
    await db.clear('academic');
    ctx.state.academic = [];
  }
  for (const r of confirmed) {
    const item = { id: newId(), ...r.read(), createdAt: new Date().toISOString() };
    await db.put('academic', item);
    ctx.state.academic.push(item);
  }
  $('#acad-dialog').close();
  ctx.render();
}

async function deleteAllAcademic() {
  if (!confirm('Удалить весь академический календарь? Это нельзя отменить.')) return;
  await db.clear('academic');
  ctx.state.academic = [];
  $('#acad-existing').hidden = true;
  ctx.render();
}

// Окно редактирования одного события академического календаря (по нажатию в календаре)
let editingAcademic = null;

export function openAcademicItem(item) {
  const { fields, read } = academicFields(item);
  editingAcademic = { item, read };
  $('#acad-item-fields').replaceChildren(...fields);
  showMsg($('#acad-item-error'), '');
  $('#acad-item-dialog').showModal();
}

async function saveAcademicItem() {
  const v = editingAcademic.read();
  const msg = validateAcademic(v);
  if (msg) return showMsg($('#acad-item-error'), msg);
  const item = { ...editingAcademic.item, ...v };
  await db.put('academic', item);
  ctx.state.academic = ctx.state.academic.map((x) => (x.id === item.id ? item : x));
  $('#acad-item-dialog').close();
  ctx.render();
}

async function deleteAcademicItem() {
  const { item } = editingAcademic;
  if (!confirm(`Удалить «${item.title}»? Это нельзя отменить.`)) return;
  await db.remove('academic', item.id);
  ctx.state.academic = ctx.state.academic.filter((x) => x.id !== item.id);
  $('#acad-item-dialog').close();
  ctx.render();
}

function bindAcademic() {
  $('#acad-file').addEventListener('change', () => {
    showPreview($('#acad-preview'), $('#acad-file').files[0]);
    showMsg($('#acad-error'), '');
  });
  $('#acad-recognize').addEventListener('click', recognizeAcademic);
  $('#acad-cancel').addEventListener('click', () => $('#acad-dialog').close());
  $('#acad-open-settings').addEventListener('click', () => { $('#acad-dialog').close(); ctx.openSettings(); });
  $('#acad-delete-all').addEventListener('click', deleteAllAcademic);
  $('#acad-back').addEventListener('click', () => { $('#acad-step2').hidden = true; $('#acad-step1').hidden = false; });
  $('#acad-add-row').addEventListener('click', () => {
    const iso = D.toISO(D.today());
    const row = addAcademicRow({ type: 'other', title: '', startDate: iso, endDate: iso });
    updateAcademicSave();
    row.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  $('#acad-confirm-all').addEventListener('click', () => acadRows.forEach((r) => r.setConfirmed(true)));
  $('#acad-save').addEventListener('click', saveAcademic);

  $('#acad-item-save').addEventListener('click', saveAcademicItem);
  $('#acad-item-delete').addEventListener('click', deleteAcademicItem);
  $('#acad-item-cancel').addEventListener('click', () => $('#acad-item-dialog').close());
}

// ---------- Запуск ----------

export function initImports(context) {
  ctx = context;
  bindSchedule();
  bindAcademic();
}

export { openSchedule, openAcademic };
