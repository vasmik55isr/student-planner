// Главный файл приложения: календарь, события, категории.
import * as db from './db.js';
import * as D from './dates.js';
import { $, newId, makeBtn, tint } from './ui.js';
import { initSettings, openSettings } from './settings.js';
import { ACADEMIC_TYPES, initImports, openSchedule, openAcademic, openAcademicItem } from './imports.js';
import { initPlan, openTasks, openSuggestion } from './plan.js';
import { confirmDanger } from './dialogs.js';
import { initReminders, openReminders } from './reminders.js';

// ---------- Настройки по умолчанию ----------

const DEFAULT_CATEGORIES = [
  { id: 'lessons', name: 'Пары', color: '#4f7cff', builtin: true, order: 0 },
  { id: 'homework', name: 'Домашка', color: '#f2a33a', builtin: true, order: 1 },
  { id: 'gym', name: 'Зал', color: '#34b27b', builtin: true, order: 2 },
  { id: 'other', name: 'Другое', color: '#9b8afb', builtin: true, order: 3 },
];
const FALLBACK_CATEGORY = 'other';
const HOUR_H = 48;          // высота одного часа на таймлайне, в пикселях
const MIN_STEP = 5;         // шаг выбора минут

// ---------- Состояние ----------

const state = {
  view: 'week',             // 'day' или 'week'
  date: D.today(),          // выбранный день
  events: [],
  categories: [],
  academic: [],             // академический календарь: семестры, экзамены, каникулы, праздники
  tasks: [],                // задания для AI-плана
  suggestions: [],          // предложения AI, ещё не принятые (показываются пунктиром)
};

let editing = null;         // { ev, occDate } — какое событие сейчас открыто в окне

function sortedCategories() {
  return [...state.categories].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
}

function categoryOf(id) {
  return state.categories.find((c) => c.id === id)
    || state.categories.find((c) => c.id === FALLBACK_CATEGORY)
    || DEFAULT_CATEGORIES[3];
}

// ---------- Какие события попадают на конкретный день ----------

function occursOn(ev, iso) {
  if (!ev.repeat) return ev.date === iso;
  if (iso < ev.date) return false;
  if (ev.repeat.until && iso > ev.repeat.until) return false;
  if (ev.skip && ev.skip.includes(iso)) return false;
  return ev.repeat.days.includes(D.fromISO(iso).getDay());
}

function eventsOn(iso) {
  return state.events.filter((ev) => occursOn(ev, iso));
}

function suggestionsOn(iso) {
  return state.suggestions.filter((s) => s.date === iso);
}

function academicOn(iso) {
  return state.academic
    .filter((a) => a.startDate <= iso && iso <= a.endDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

// Раскладка пересекающихся событий в колонки, чтобы они не накладывались
function layoutDay(events) {
  const items = events
    .map((ev) => ({ ev, s: D.timeToMin(ev.start), e: D.timeToMin(ev.end) }))
    .sort((a, b) => a.s - b.s || b.e - a.e);
  const clusters = [];
  let cur = [];
  let curEnd = -1;
  for (const it of items) {
    if (cur.length && it.s >= curEnd) { clusters.push(cur); cur = []; curEnd = -1; }
    cur.push(it);
    curEnd = Math.max(curEnd, it.e);
  }
  if (cur.length) clusters.push(cur);
  for (const cl of clusters) {
    const colEnds = [];
    for (const it of cl) {
      let c = colEnds.findIndex((end) => end <= it.s);
      if (c < 0) { c = colEnds.length; colEnds.push(0); }
      colEnds[c] = it.e;
      it.col = c;
    }
    for (const it of cl) it.cols = colEnds.length;
  }
  return items;
}

// ---------- Отрисовка календаря ----------

function visibleDays() {
  if (state.view === 'day') return [state.date];
  const start = D.startOfWeek(state.date);
  return Array.from({ length: 7 }, (_, i) => D.addDays(start, i));
}

function renderTitle(days) {
  if (state.view === 'day') {
    $('#title-main').textContent = D.DAY_LONG[state.date.getDay()];
    $('#title-sub').textContent = D.formatDate(state.date);
  } else {
    $('#title-main').textContent = `${D.formatShort(days[0])} – ${D.formatShort(days[6])}`;
    $('#title-sub').textContent = `Неделя · ${days[6].getFullYear()}`;
  }
}

function renderBanner() {
  const n = state.suggestions.length;
  $('#plan-banner').hidden = !n;
  $('#plan-banner-text').textContent = `💡 Предложений AI: ${n}. Примите подходящие.`;
}

function render() {
  renderBanner();
  document.querySelectorAll('[data-view]').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === state.view));

  const days = visibleDays();
  renderTitle(days);

  const cal = $('#calendar');
  const scroll = cal.scrollTop;
  const todayISO = D.toISO(D.today());

  const wrap = document.createElement('div');
  wrap.className = `cal cal-${state.view}`;
  wrap.style.setProperty('--days', days.length);
  wrap.style.setProperty('--hour-h', HOUR_H + 'px');

  // Шапка: дни недели (в виде недели) и полоса академического календаря
  const academicByDay = days.map((d) => academicOn(D.toISO(d)));
  const hasAcademic = academicByDay.some((list) => list.length);
  if (state.view === 'week' || hasAcademic) {
    const head = document.createElement('div');
    head.className = 'cal-head';

    if (state.view === 'week') {
      const row = document.createElement('div');
      row.className = 'head-row';
      row.appendChild(Object.assign(document.createElement('div'), { className: 'gutter' }));
      for (const d of days) {
        const iso = D.toISO(d);
        const btn = document.createElement('button');
        btn.className = 'col-head' + (iso === todayISO ? ' is-today' : '');
        btn.innerHTML = `<span>${D.DAY_SHORT[d.getDay()]}</span><b>${d.getDate()}</b>`;
        btn.title = D.formatDate(d);
        btn.addEventListener('click', () => { state.date = d; state.view = 'day'; render(); });
        row.appendChild(btn);
      }
      head.appendChild(row);
    }

    if (hasAcademic) {
      const row = document.createElement('div');
      row.className = 'head-row allday';
      row.appendChild(Object.assign(document.createElement('div'), { className: 'gutter allday-label', textContent: '🎓' }));
      academicByDay.forEach((list) => {
        const cell = document.createElement('div');
        cell.className = 'allday-cell';
        for (const a of list) {
          const t = ACADEMIC_TYPES[a.type] || ACADEMIC_TYPES.other;
          const chip = document.createElement('button');
          chip.className = 'ad-chip';
          chip.dir = 'auto';
          chip.style.background = t.color;
          chip.textContent = a.title;
          chip.title = `${t.label}: ${a.title}`;
          chip.addEventListener('click', () => openAcademicItem(a));
          cell.appendChild(chip);
        }
        row.appendChild(cell);
      });
      head.appendChild(row);
    }
    wrap.appendChild(head);
  }

  const body = document.createElement('div');
  body.className = 'cal-body';

  // Шкала часов слева
  const gutter = document.createElement('div');
  gutter.className = 'gutter';
  for (let h = 1; h < 24; h++) {
    const lbl = document.createElement('div');
    lbl.className = 'hour-label';
    lbl.style.top = h * HOUR_H + 'px';
    lbl.textContent = `${D.pad(h)}:00`;
    gutter.appendChild(lbl);
  }
  body.appendChild(gutter);

  // Колонки дней
  for (const d of days) {
    const iso = D.toISO(d);
    const col = document.createElement('div');
    col.className = 'col' + (iso === todayISO ? ' is-today' : '');
    col.dataset.date = iso;
    col.addEventListener('click', (e) => {
      if (e.target !== col) return;
      const y = e.clientY - col.getBoundingClientRect().top;
      const min = Math.max(0, Math.min(23 * 60, Math.floor(y / HOUR_H * 2) * 30));
      openEventDialog(null, iso, min);
    });

    for (const it of layoutDay([...eventsOn(iso), ...suggestionsOn(iso)])) {
      col.appendChild(renderEvent(it, iso));
    }

    if (iso === todayISO) {
      const now = new Date();
      const line = document.createElement('div');
      line.className = 'now-line';
      line.style.top = (now.getHours() * 60 + now.getMinutes()) / 60 * HOUR_H + 'px';
      col.appendChild(line);
    }
    body.appendChild(col);
  }

  wrap.appendChild(body);
  cal.replaceChildren(wrap);
  cal.scrollTop = scroll;
}

function renderEvent(it, iso) {
  const { ev } = it;
  const sugg = !!ev.isSuggestion;   // предложение AI, ещё не принятое
  const cat = categoryOf(sugg ? (ev.categoryId || 'homework') : ev.categoryId);
  const el = document.createElement('button');
  el.className = sugg ? 'ev ev-suggest' : 'ev';
  const height = Math.max((it.e - it.s) / 60 * HOUR_H - 2, 18);
  el.style.top = it.s / 60 * HOUR_H + 1 + 'px';
  el.style.height = height + 'px';
  el.style.left = `calc(${(it.col / it.cols) * 100}% + 1px)`;
  el.style.width = `calc(${100 / it.cols}% - 2px)`;
  // Полупрозрачный цвет категории поверх белого — чтобы линии часов не просвечивали
  const t = tint(cat.color, sugg ? 0.07 : 0.18);
  el.style.background = `linear-gradient(${t}, ${t}), #fff`;
  if (sugg) el.style.borderColor = cat.color;
  else el.style.borderLeftColor = cat.color;

  // Название на иврите — и название, и время прижимаем вправо, чтобы блок выглядел ровно
  if (/[\u0590-\u05FF]/.test(ev.title)) el.classList.add('ev-rtl');

  const title = document.createElement('span');
  title.className = 'ev-title';
  title.dir = 'auto';
  title.textContent = (sugg ? '💡 ' : ev.repeat ? '↻ ' : '') + ev.title;
  el.appendChild(title);

  if (height >= 32) {
    const time = document.createElement('span');
    time.className = 'ev-time';
    time.dir = 'ltr';
    time.textContent = `${ev.start}–${ev.end}`;
    el.appendChild(time);
  }
  el.addEventListener('click', (e) => {
    e.stopPropagation();
    if (sugg) openSuggestion(ev);
    else openEventDialog(ev, iso);
  });
  return el;
}

function scrollToMorning() {
  const now = new Date();
  const showsToday = visibleDays().some((d) => D.toISO(d) === D.toISO(D.today()));
  const hour = showsToday ? Math.max(0, Math.min(now.getHours() - 1, 7)) : 7;
  $('#calendar').scrollTop = hour * HOUR_H;
}

// ---------- Окно события ----------

function fillTimeSelects() {
  for (const id of ['#f-start-h', '#f-end-h']) {
    $(id).innerHTML = Array.from({ length: 24 }, (_, h) => `<option>${D.pad(h)}</option>`).join('');
  }
  for (const id of ['#f-start-m', '#f-end-m']) {
    $(id).innerHTML = Array.from({ length: 60 / MIN_STEP }, (_, i) =>
      `<option>${D.pad(i * MIN_STEP)}</option>`).join('');
  }
  $('#f-days').innerHTML = D.DAY_SHORT.map((name, i) =>
    `<label class="day-chip"><input type="checkbox" value="${i}"><span>${name}</span></label>`).join('');
}

function setTime(prefix, t) {
  const [h, m] = t.split(':');
  const hSel = $(`#f-${prefix}-h`);
  const mSel = $(`#f-${prefix}-m`);
  hSel.value = h;
  if (![...mSel.options].some((o) => o.value === m)) mSel.add(new Option(m, m)); // нестандартные минуты
  mSel.value = m;
}

function getTime(prefix) {
  return `${$(`#f-${prefix}-h`).value}:${$(`#f-${prefix}-m`).value}`;
}

function updateDateHints() {
  const hint = (val) => (val ? `${D.DAY_SHORT[D.fromISO(val).getDay()]}, ${D.formatDate(D.fromISO(val))}` : '');
  $('#f-date-hint').textContent = hint($('#f-date').value);
  $('#f-until-hint').textContent = hint($('#f-until').value);
}

function setRepeatVisible(on) {
  $('#repeat-box').hidden = !on;
  $('#f-date-label').textContent = on ? 'Начиная с' : 'Дата';
}

function showError(msg) {
  const el = $('#f-error');
  el.textContent = msg;
  el.hidden = !msg;
}

function openEventDialog(ev, occDate, startMin) {
  editing = { ev, occDate };
  showError('');
  $('#ev-dialog-title').textContent = ev ? 'Событие' : 'Новое событие';

  $('#f-cat').innerHTML = '';
  for (const c of sortedCategories()) $('#f-cat').add(new Option(c.name, c.id));

  if (ev) {
    $('#f-title').value = ev.title;
    $('#f-date').value = ev.date;
    setTime('start', ev.start);
    setTime('end', ev.end);
    $('#f-cat').value = categoryOf(ev.categoryId).id;
    $('#f-note').value = ev.note || '';
  } else {
    // Сегодня — ближайшие полчаса от текущего времени, в другой день — 09:00
    const now = new Date();
    const nowStart = Math.ceil((now.getHours() * 60 + now.getMinutes()) / 30) * 30;
    const s = startMin ?? (occDate === D.toISO(D.today()) ? Math.min(nowStart, 23 * 60) : 9 * 60);
    const e = Math.min(s + 60, 23 * 60 + 55);
    $('#f-title').value = '';
    $('#f-date').value = occDate;
    setTime('start', D.minToTime(s));
    setTime('end', D.minToTime(e));
    $('#f-cat').value = FALLBACK_CATEGORY;
    $('#f-note').value = '';
  }

  const rep = ev?.repeat;
  $('#f-repeat').checked = !!rep;
  const days = rep ? rep.days : [];
  $('#f-days').querySelectorAll('input').forEach((cb) => { cb.checked = days.includes(Number(cb.value)); });
  $('#f-until').value = rep?.until || '';
  setRepeatVisible(!!rep);
  $('#series-note').hidden = !rep;
  updateDateHints();

  // Кнопки удаления
  const del = $('#delete-actions');
  del.innerHTML = '';
  if (ev && ev.repeat) {
    del.append(
      makeBtn(`Удалить только ${D.formatShort(D.fromISO(occDate))}`, 'btn btn-danger', () => deleteOccurrence(ev, occDate)),
      makeBtn('Удалить все повторы', 'btn btn-danger', () => deleteEvent(ev, true)),
    );
  } else if (ev) {
    del.append(makeBtn('Удалить событие', 'btn btn-danger', () => deleteEvent(ev, false)));
  }

  $('#event-dialog').showModal();
  if (!ev) $('#f-title').focus();
}

async function saveEvent(e) {
  e.preventDefault();
  const title = $('#f-title').value.trim();
  const date = $('#f-date').value;
  const start = getTime('start');
  const end = getTime('end');
  const repeatOn = $('#f-repeat').checked;
  const days = [...$('#f-days').querySelectorAll('input:checked')].map((cb) => Number(cb.value));
  const until = $('#f-until').value || null;

  if (!title) return showError('Введите название.');
  if (!date) return showError('Выберите дату.');
  if (D.timeToMin(end) <= D.timeToMin(start)) return showError('Конец должен быть позже начала.');
  if (repeatOn && !days.length) return showError('Выберите хотя бы один день недели для повтора.');
  if (repeatOn && until && until < date) return showError('Дата «Повторять до» раньше даты начала.');

  const old = editing.ev;
  const ev = {
    ...(old || {}),           // сохраняем служебные поля (например, «загружено из расписания»)
    id: old ? old.id : newId(),
    title,
    date,
    start,
    end,
    categoryId: $('#f-cat').value,
    note: $('#f-note').value.trim(),
    repeat: repeatOn ? { days: days.sort(), until } : null,
    skip: repeatOn && old?.skip ? old.skip : [],
    createdAt: old?.createdAt || new Date().toISOString(),
  };

  await db.put('events', ev);
  state.events = state.events.filter((x) => x.id !== ev.id).concat(ev);
  $('#event-dialog').close();
  render();
}

async function deleteEvent(ev, isSeries) {
  const msg = isSeries
    ? `Удалить «${ev.title}» во все дни? Это нельзя отменить.`
    : `Удалить «${ev.title}»? Это нельзя отменить.`;
  if (!(await confirmDanger(msg))) return;
  await db.remove('events', ev.id);
  state.events = state.events.filter((x) => x.id !== ev.id);
  $('#event-dialog').close();
  render();
}

async function deleteOccurrence(ev, iso) {
  const day = D.formatDate(D.fromISO(iso));
  if (!(await confirmDanger(`Удалить «${ev.title}» только ${day}? Остальные повторы останутся.`))) return;
  const updated = { ...ev, skip: [...(ev.skip || []), iso] };
  await db.put('events', updated);
  state.events = state.events.map((x) => (x.id === ev.id ? updated : x));
  $('#event-dialog').close();
  render();
}

// ---------- Окно категорий ----------

function catError(msg) {
  $('#cat-error').textContent = msg;
  $('#cat-error').hidden = !msg;
}

function renderCats() {
  const list = $('#cats-list');
  list.innerHTML = '';
  for (const c of sortedCategories()) {
    const row = document.createElement('div');
    row.className = 'cat-row';

    const color = Object.assign(document.createElement('input'), { type: 'color', value: c.color });
    color.setAttribute('aria-label', 'Цвет');
    color.addEventListener('change', async () => {
      c.color = color.value;
      await db.put('categories', c);
      render();
    });

    const name = Object.assign(document.createElement('input'), { value: c.name, maxLength: 40 });
    name.dir = 'auto';
    name.addEventListener('change', async () => {
      const v = name.value.trim();
      if (!v) { name.value = c.name; return; }
      c.name = v;
      await db.put('categories', c);
      render();
    });

    row.append(color, name);
    if (c.id !== FALLBACK_CATEGORY && !c.builtin) {
      row.append(makeBtn('Удалить', 'btn btn-danger', () => deleteCategory(c)));
    } else {
      row.append(Object.assign(document.createElement('span'), { className: 'cat-fixed' }));
    }
    list.appendChild(row);
  }
}

async function addCategory() {
  const name = $('#new-cat-name').value.trim();
  if (!name) return catError('Введите название категории.');
  if (state.categories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
    return catError('Такая категория уже есть.');
  }
  catError('');
  const maxOrder = Math.max(...state.categories.map((c) => c.order ?? 0));
  const cat = { id: newId(), name, color: $('#new-cat-color').value, builtin: false, order: maxOrder + 1 };
  await db.put('categories', cat);
  state.categories.push(cat);
  $('#new-cat-name').value = '';
  // Следующей новой категории предлагаем другой цвет
  const palette = ['#e05d8a', '#14a3b8', '#e8743b', '#7a5cff', '#8bc34a', '#d4a017', '#5c6bc0'];
  $('#new-cat-color').value = palette[state.categories.length % palette.length];
  renderCats();
}

async function deleteCategory(c) {
  const other = categoryOf(FALLBACK_CATEGORY).name;
  if (!(await confirmDanger(`Удалить категорию «${c.name}»? Её события перейдут в «${other}».`))) return;
  for (const ev of state.events.filter((x) => x.categoryId === c.id)) {
    ev.categoryId = FALLBACK_CATEGORY;
    await db.put('events', ev);
  }
  await db.remove('categories', c.id);
  state.categories = state.categories.filter((x) => x.id !== c.id);
  renderCats();
  render();
}

// ---------- Кнопки и запуск ----------

function bindUI() {
  $('#prev-btn').addEventListener('click', () => {
    state.date = D.addDays(state.date, state.view === 'day' ? -1 : -7);
    render();
  });
  $('#next-btn').addEventListener('click', () => {
    state.date = D.addDays(state.date, state.view === 'day' ? 1 : 7);
    render();
  });
  $('#today-btn').addEventListener('click', () => { state.date = D.today(); render(); scrollToMorning(); });
  document.querySelectorAll('[data-view]').forEach((b) =>
    b.addEventListener('click', () => { state.view = b.dataset.view; render(); }));
  $('#add-btn').addEventListener('click', () => openEventDialog(null, D.toISO(state.date)));

  $('#event-form').addEventListener('submit', saveEvent);
  $('#f-cancel').addEventListener('click', () => $('#event-dialog').close());
  $('#f-date').addEventListener('input', updateDateHints);
  $('#f-until').addEventListener('input', updateDateHints);
  $('#f-repeat').addEventListener('change', () => {
    const on = $('#f-repeat').checked;
    setRepeatVisible(on);
    // При включении повтора сразу отмечаем день недели выбранной даты
    const boxes = [...$('#f-days').querySelectorAll('input')];
    if (on && !boxes.some((b) => b.checked) && $('#f-date').value) {
      boxes[D.fromISO($('#f-date').value).getDay()].checked = true;
    }
  });
  // Если начало стало позже конца — сдвигаем конец на час вперёд
  for (const id of ['#f-start-h', '#f-start-m']) {
    $(id).addEventListener('change', () => {
      const s = D.timeToMin(getTime('start'));
      if (D.timeToMin(getTime('end')) <= s) setTime('end', D.minToTime(Math.min(s + 60, 23 * 60 + 55)));
    });
  }

  // Меню
  $('#menu-btn').addEventListener('click', () => $('#menu-dialog').showModal());
  $('#menu-close').addEventListener('click', () => $('#menu-dialog').close());
  const menuActions = {
    tasks: openTasks,
    schedule: openSchedule,
    academic: openAcademic,
    reminders: openReminders,
    categories: () => { catError(''); renderCats(); $('#cats-dialog').showModal(); },
    settings: openSettings,
  };
  document.querySelectorAll('.menu-item').forEach((b) => b.addEventListener('click', () => {
    $('#menu-dialog').close();
    menuActions[b.dataset.action]();
  }));

  $('#cats-close').addEventListener('click', () => $('#cats-dialog').close());
  $('#new-cat-add').addEventListener('click', addCategory);
  $('#new-cat-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') addCategory(); });
}

async function init() {
  state.categories = await db.getAll('categories');
  if (!state.categories.length) {
    for (const c of DEFAULT_CATEGORIES) await db.put('categories', c);
    state.categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  }
  state.events = await db.getAll('events');
  state.academic = await db.getAll('academic');
  state.tasks = await db.getAll('tasks');
  state.suggestions = await db.getAll('suggestions');

  fillTimeSelects();
  bindUI();
  initSettings(state);
  initImports({ state, render, openSettings });
  initReminders({ state, eventsOn, categoryName: (id) => categoryOf(id).name });
  await initPlan({
    state,
    render,
    eventsOn,
    academicOn,
    openSettings,
    categoryName: (id) => categoryOf(id).name,
    showWeek: (date) => { state.view = 'week'; state.date = date; render(); },
  });
  render();
  scrollToMorning();
  setInterval(render, 60 * 1000); // обновлять красную линию «сейчас» раз в минуту
}

// Офлайн-работа: регистрируем service worker (только на настоящем сайте, не при открытии файла)
// и следим за новыми версиями: когда новая версия скачана, показываем полосу «Обновить».
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  setupUpdates().catch((err) => console.warn('Service worker:', err));
}

async function setupUpdates() {
  const hadController = !!navigator.serviceWorker.controller; // false — самая первая установка
  const reg = await navigator.serviceWorker.register('sw.js');
  const banner = document.getElementById('update-banner');
  const showIfWaiting = () => { if (reg.waiting && navigator.serviceWorker.controller) banner.hidden = false; };

  showIfWaiting();
  reg.addEventListener('updatefound', () => {
    const sw = reg.installing;
    sw?.addEventListener('statechange', () => { if (sw.state === 'installed') showIfWaiting(); });
  });

  let userAsked = false;
  document.getElementById('update-btn').addEventListener('click', () => {
    userAsked = true;
    const btn = document.getElementById('update-btn');
    btn.disabled = true;
    btn.textContent = 'Обновляю…';
    if (reg.waiting) reg.waiting.postMessage('skipWaiting');
    else location.reload();
  });

  // Новая версия включилась — перезагрузить страницу один раз
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || (!hadController && !userAsked)) return;
    reloading = true;
    location.reload();
  });

  // На iPhone приложение с экрана Домой часто не перезапускается, а просто
  // возвращается из фона — поэтому проверяем обновления и при возвращении (не чаще раза в минуту).
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < 60 * 1000) return;
    lastCheck = Date.now();
    reg.update().catch(() => {});
  });
}

init().catch((err) => {
  console.error(err);
  document.body.innerHTML = `<p style="padding:20px">Не удалось открыть хранилище данных: ${err.message}</p>`;
});
