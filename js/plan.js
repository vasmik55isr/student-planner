// Задания и AI-план недели.
// Задания хранятся отдельно. AI предлагает, когда их делать; предложения показываются
// пунктиром, и в календарь попадают только принятые.
import * as db from './db.js';
import * as D from './dates.js';
import { $, el, makeBtn, labeled, newId, makeTimePicker, normalizeTime, normalizeDate, showMsg } from './ui.js';
import { generateJSON, getApiKey } from './gemini.js';
import { getDayBounds } from './settings.js';
import { ask, confirmDanger } from './dialogs.js';

let ctx; // { state, render, eventsOn, academicOn, categoryName, showWeek, openSettings }

const WEEKDAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EXAM_LOOKAHEAD_DAYS = 21; // за сколько дней до экзаменов начинать подготовку

// ---------- Помощники ----------

export function formatDuration(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (!h) return `${m} мин`;
  if (!m) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

// 1 предложение, 2 предложения, 5 предложений
function plural(n, one, few, many) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

const minutesOf = (x) => D.timeToMin(x.end) - D.timeToMin(x.start);
const dayLabel = (iso) => `${D.DAY_SHORT[D.fromISO(iso).getDay()]}, ${D.formatDate(D.fromISO(iso))}`;
const taskTitle = (t) => (t.description ? `${t.subject} — ${t.description}` : t.subject);
const findTask = (id) => ctx.state.tasks.find((t) => t.id === id);

// Сколько минут задания уже стоит в календаре (принятые занятия)
function plannedMinutes(taskId) {
  return ctx.state.events.filter((e) => e.taskId === taskId).reduce((sum, e) => sum + minutesOf(e), 0);
}

const remainingMinutes = (t) => Math.max(0, t.duration - plannedMinutes(t.id));

function overlaps(a, b) {
  return D.timeToMin(a.start) < D.timeToMin(b.end) && D.timeToMin(b.start) < D.timeToMin(a.end);
}

// ======================================================================
// Список заданий
// ======================================================================

function renderTasks() {
  const list = $('#tasks-list');
  const todayISO = D.toISO(D.today());
  // Сначала невыполненные (по дедлайну), выполненные — внизу
  const tasks = [...ctx.state.tasks].sort((a, b) => !!a.done - !!b.done || a.deadline.localeCompare(b.deadline));
  if (!tasks.length) {
    list.replaceChildren(el('p', { class: 'hint', textContent: 'Заданий пока нет. Нажмите «+ Добавить задание».' }));
    return;
  }
  list.replaceChildren(...tasks.map((t) => {
    const planned = plannedMinutes(t.id);
    const overdue = !t.done && t.deadline < todayISO;
    let status = `нужно ${formatDuration(t.duration)}`;
    if (t.done) status = '✓ выполнено';
    else if (planned >= t.duration) status = '✓ всё время запланировано';
    else if (planned) status = `запланировано ${formatDuration(planned)} из ${formatDuration(t.duration)}`;

    const check = el('input', { type: 'checkbox', checked: !!t.done, 'aria-label': 'Задание выполнено' });
    check.addEventListener('change', () => setTaskDone(t, check.checked));
    return el('div', { class: 'task-card' + (overdue ? ' overdue' : '') + (t.done ? ' done' : '') },
      el('label', { class: 'task-check', title: 'Задание выполнено' }, check),
      el('button', { type: 'button', class: 'task-body', onclick: () => openTaskDialog(t) },
        el('span', { class: 'task-subject', dir: 'auto', textContent: t.subject }),
        t.description ? el('span', { class: 'task-desc', dir: 'auto', textContent: t.description }) : null,
        el('span', { class: 'task-meta', textContent: `Дедлайн: ${dayLabel(t.deadline)}${overdue ? ' (прошёл)' : ''} · ${status}` })));
  }));
}

// Отметка «задание выполнено». Выполненные задания AI больше не планирует,
// а их непринятые предложения убираются. Принятые занятия в календаре остаются.
async function setTaskDone(task, done) {
  const updated = { ...task, done, doneAt: done ? new Date().toISOString() : null };
  await db.put('tasks', updated);
  ctx.state.tasks = ctx.state.tasks.map((t) => (t.id === task.id ? updated : t));
  if (done) await removeTaskSuggestions(task.id);
  renderTasks();
  ctx.render();
}

async function removeTaskSuggestions(taskId) {
  for (const s of ctx.state.suggestions.filter((x) => x.taskId === taskId)) await db.remove('suggestions', s.id);
  ctx.state.suggestions = ctx.state.suggestions.filter((x) => x.taskId !== taskId);
}

function fillPlanWeeks() {
  const sel = $('#plan-week');
  sel.innerHTML = '';
  const cur = D.startOfWeek(D.today());
  for (let i = 0; i <= 3; i++) {
    const s = D.addDays(cur, 7 * i);
    const note = i === 0 ? ' (текущая)' : i === 1 ? ' (следующая)' : '';
    sel.add(new Option(`${D.formatShort(s)} – ${D.formatDate(D.addDays(s, 6))}${note}`, D.toISO(s)));
  }
  // В субботу текущая неделя уже закончилась — по умолчанию следующая
  sel.selectedIndex = D.today().getDay() === 6 ? 1 : 0;
}

export async function openTasks() {
  renderTasks();
  fillPlanWeeks();
  showMsg($('#plan-error'), '');
  $('#plan-nokey').hidden = !!(await getApiKey());
  $('#tasks-dialog').showModal();
}

// ---------- Окно одного задания ----------

let editingTask = null;

function updateDeadlineHint() {
  const v = $('#t-deadline').value;
  $('#t-deadline-hint').textContent = v ? dayLabel(v) : '';
}

function openTaskDialog(task) {
  editingTask = task;
  $('#task-dialog-title').textContent = task ? 'Задание' : 'Новое задание';

  // Подсказки для поля «Предмет»: предметы из расписания и прошлых заданий
  const subjects = new Set([
    ...ctx.state.events.filter((e) => e.source === 'schedule').map((e) => e.title),
    ...ctx.state.tasks.map((t) => t.subject),
  ]);
  $('#t-subjects').replaceChildren(...[...subjects].sort().map((s) => el('option', { value: s })));

  $('#t-subject').value = task?.subject || '';
  $('#t-desc').value = task?.description || '';
  $('#t-deadline').value = task?.deadline || D.toISO(D.addDays(D.today(), 7));
  const dur = task?.duration ?? 60;
  $('#t-dur-h').value = String(Math.floor(dur / 60));
  const m = String(dur % 60);
  if (![...$('#t-dur-m').options].some((o) => o.value === m)) $('#t-dur-m').add(new Option(m));
  $('#t-dur-m').value = m;
  updateDeadlineHint();
  $('#t-delete').hidden = !task;
  showMsg($('#t-error'), '');
  $('#task-dialog').showModal();
  if (!task) $('#t-subject').focus();
}

async function saveTask(e) {
  e.preventDefault();
  const subject = $('#t-subject').value.trim();
  const description = $('#t-desc').value.trim();
  const deadline = $('#t-deadline').value;
  const duration = Number($('#t-dur-h').value) * 60 + Number($('#t-dur-m').value);
  const err = $('#t-error');
  if (!subject) return showMsg(err, 'Введите предмет.');
  if (!deadline) return showMsg(err, 'Выберите дедлайн.');
  if (!duration) return showMsg(err, 'Укажите, сколько времени нужно.');

  const task = {
    ...(editingTask || {}),
    id: editingTask ? editingTask.id : newId(),
    subject,
    description,
    deadline,
    duration,
    createdAt: editingTask?.createdAt || new Date().toISOString(),
  };
  await db.put('tasks', task);
  ctx.state.tasks = ctx.state.tasks.filter((t) => t.id !== task.id).concat(task);
  $('#task-dialog').close();
  renderTasks();
}

async function deleteTask() {
  const t = editingTask;
  if (!(await confirmDanger(`Удалить задание «${t.subject}»? Уже принятые занятия в календаре останутся.`))) return;
  await db.remove('tasks', t.id);
  ctx.state.tasks = ctx.state.tasks.filter((x) => x.id !== t.id);
  await removeTaskSuggestions(t.id); // непринятые предложения для этого задания больше не нужны
  $('#task-dialog').close();
  renderTasks();
  ctx.render();
}

// ======================================================================
// Запрос плана у Gemini
// ======================================================================

const PLAN_SCHEMA = {
  type: 'OBJECT',
  properties: {
    sessions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          taskId: { type: 'STRING', description: 'id of the task, or empty string for exam preparation' },
          title: { type: 'STRING', description: 'only for exam preparation sessions' },
          date: { type: 'STRING', description: 'YYYY-MM-DD' },
          start: { type: 'STRING', description: 'HH:MM, 24-hour' },
          end: { type: 'STRING', description: 'HH:MM, 24-hour' },
          reason: { type: 'STRING', description: 'one short sentence in Russian' },
        },
        required: ['taskId', 'date', 'start', 'end', 'reason'],
      },
    },
  },
  required: ['sessions'],
};

function planPrompt(data, nowText) {
  return `You are a study planner for a university student in Israel. Decide WHEN the student should work
on their tasks during the days listed in the data below. The week starts on Sunday.
Now is ${nowText}.

DATA (JSON):
- days: the only days you may plan on. For each day: date, weekday, earliestStart and latestEnd
  (the student's day: never plan outside it), busy (things already in the calendar: classes, gym,
  other plans — never overlap them), academic (academic-calendar items on that day).
- tasks: id, subject (often Hebrew), description, deadline (YYYY-MM-DD), minutesNeeded (work time still to plan).
- upcomingExams: exam dates or exam periods from the academic calendar, from the first planning day to three weeks later.
- courses: names of the student's courses.

RULES:
1. Each session: a date from "days"; start and end in HH:MM 24-hour format on a 15-minute grid;
   between earliestStart and latestEnd of that day; not overlapping any busy item or another session.
   Leave at least 15 minutes between a session and any busy item or other session.
2. A session is 30 to 120 minutes long. Split longer tasks into several sessions, preferably on different days.
3. Every session of a task must be on a day BEFORE the task's deadline date. Use the deadline date itself
   only if there is no other way. Never plan after the deadline.
4. If a task's deadline is within the listed days, plan its full minutesNeeded. For tasks with later deadlines
   plan a reasonable share now. Most urgent deadlines first.
5. Do not plan regular study on days that have "holiday" or "vacation" items, unless a deadline makes it unavoidable.
6. If upcomingExams is not empty, add extra exam-preparation sessions with taskId "" and title
   "Подготовка к экзамену: <course name>" (use a name from "courses" exactly as written), or
   "Подготовка к экзаменам" if the course is unknown. The closer the exam, the more preparation.
   If upcomingExams is empty, do not add such sessions.
7. Keep the load realistic: normally not more than about 4 hours of sessions per day. Spread the work over the days.
8. If not everything fits, plan what fits. Never break rules 1 and 3 to fit more.
9. For task sessions: taskId = the task's id exactly, title = "".
10. reason: one short sentence IN RUSSIAN explaining the choice (for example "Свободное окно после пар, за 2 дня до дедлайна").
11. Keep Hebrew names exactly as given; do not translate them.

${JSON.stringify(data, null, 1)}`;
}

async function runPlan() {
  const errBox = $('#plan-error');
  showMsg(errBox, '');
  if (!(await getApiKey())) { $('#plan-nokey').hidden = false; return; }

  const weekISO = $('#plan-week').value;
  const weekStart = D.fromISO(weekISO);
  const todayISO = D.toISO(D.today());
  const bounds = await getDayBounds();
  const now = new Date();
  // Сегодня — не раньше, чем через 15 минут, по сетке 15 минут
  const soon = Math.ceil((now.getHours() * 60 + now.getMinutes() + 15) / 15) * 15;

  const days = [];
  for (let i = 0; i < 7; i++) {
    const iso = D.toISO(D.addDays(weekStart, i));
    if (iso < todayISO) continue;
    let earliest = D.timeToMin(bounds.start);
    if (iso === todayISO) earliest = Math.max(earliest, soon);
    if (earliest + 30 > D.timeToMin(bounds.end)) continue; // сегодня уже поздно
    days.push({
      date: iso,
      weekday: WEEKDAYS_EN[D.fromISO(iso).getDay()],
      earliestStart: D.minToTime(earliest),
      latestEnd: bounds.end,
      busy: ctx.eventsOn(iso)
        .map((e) => ({ start: e.start, end: e.end, title: e.title, category: ctx.categoryName(e.categoryId) }))
        .sort((a, b) => a.start.localeCompare(b.start)),
      academic: ctx.academicOn(iso).map((a) => ({ type: a.type, title: a.title })),
    });
  }
  if (!days.length) return showMsg(errBox, 'На этой неделе уже не осталось времени. Выберите следующую неделю.');

  const firstISO = days[0].date;
  const lastISO = days[days.length - 1].date;
  const tasks = ctx.state.tasks.filter((t) => !t.done && t.deadline >= firstISO && remainingMinutes(t) > 0);
  const examEnd = D.toISO(D.addDays(D.fromISO(lastISO), EXAM_LOOKAHEAD_DAYS));
  const exams = ctx.state.academic
    .filter((a) => a.type === 'exam' && a.endDate >= firstISO && a.startDate <= examEnd)
    .map((a) => ({ title: a.title, startDate: a.startDate, endDate: a.endDate }));
  if (!tasks.length && !exams.length) {
    return showMsg(errBox, 'Нет заданий, которым нужно время: добавьте задание или проверьте дедлайны.');
  }

  const courses = [...new Set([
    ...ctx.state.events.filter((e) => e.source === 'schedule').map((e) => e.title),
    ...ctx.state.tasks.map((t) => t.subject),
  ])];
  const data = {
    days,
    tasks: tasks.map((t) => ({
      id: t.id, subject: t.subject, description: t.description, deadline: t.deadline, minutesNeeded: remainingMinutes(t),
    })),
    upcomingExams: exams,
    courses,
  };
  const nowText = `${todayISO} (${WEEKDAYS_EN[now.getDay()]}), ${D.minToTime(now.getHours() * 60 + now.getMinutes())}`;

  const btn = $('#plan-run');
  btn.disabled = true;
  btn.textContent = 'AI думает… (до минуты)';
  try {
    const result = await generateJSON([{ text: planPrompt(data, nowText) }], PLAN_SCHEMA);
    const { sessions, dropped } = checkSessions(result.sessions || [], days, tasks);

    // Старые непринятые предложения на эту неделю заменяем новыми
    const weekEndISO = D.toISO(D.addDays(weekStart, 6));
    const old = ctx.state.suggestions.filter((s) => s.date >= weekISO && s.date <= weekEndISO);
    for (const s of old) await db.remove('suggestions', s.id);
    const oldIds = new Set(old.map((s) => s.id));
    ctx.state.suggestions = ctx.state.suggestions.filter((s) => !oldIds.has(s.id));
    for (const s of sessions) {
      await db.put('suggestions', s);
      ctx.state.suggestions.push(s);
    }

    $('#tasks-dialog').close();
    ctx.showWeek(weekStart);
    openSuggestionList(planSummary(sessions, dropped, tasks, lastISO));
  } catch (err) {
    console.error(err);
    showMsg(errBox, err.message || 'Что-то пошло не так.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Предложить план';
  }
}

// Проверить ответ AI: убрать занятия, которые не по правилам (AI иногда ошибается)
function checkSessions(raw, days, tasks) {
  const dayMap = new Map(days.map((d) => [d.date, d]));
  const taken = new Map(days.map((d) => [d.date, d.busy.map((b) => ({ start: b.start, end: b.end }))]));
  const sessions = [];
  let dropped = 0;

  const items = raw
    .map((r) => ({ ...r, date: normalizeDate(r.date), start: normalizeTime(r.start), end: normalizeTime(r.end) }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start).localeCompare(String(b.start)));

  for (const r of items) {
    const day = dayMap.get(r.date);
    const task = r.taskId ? tasks.find((t) => t.id === r.taskId) : null;
    const title = task ? taskTitle(task) : String(r.title || '').trim();
    const ok = day && r.start && r.end
      && D.timeToMin(r.end) > D.timeToMin(r.start)
      && D.timeToMin(r.start) >= D.timeToMin(day.earliestStart)
      && D.timeToMin(r.end) <= D.timeToMin(day.latestEnd)
      && (r.taskId ? task && r.date <= task.deadline : title)
      && !taken.get(r.date).some((b) => overlaps(b, r));
    if (!ok) { dropped++; continue; }
    taken.get(r.date).push({ start: r.start, end: r.end });
    sessions.push({
      id: newId(),
      isSuggestion: true,
      taskId: task ? task.id : null,
      title,
      date: r.date,
      start: r.start,
      end: r.end,
      reason: String(r.reason || '').trim(),
      createdAt: new Date().toISOString(),
    });
  }
  return { sessions, dropped };
}

function planSummary(sessions, dropped, tasks, lastISO) {
  const lines = [];
  if (sessions.length) {
    lines.push(`AI предлагает занятий: ${sessions.length}. Они показаны в календаре пунктиром. `
      + 'Примите те, что подходят, — только они попадут в календарь.');
  } else {
    lines.push('AI не нашёл, куда поставить занятия. Попробуйте другую неделю или освободите время.');
  }
  if (dropped) {
    const word = plural(dropped, 'предложение', 'предложения', 'предложений');
    lines.push(`Ещё ${dropped} ${word} AI не показано: они пересекались с вашими делами или нарушали дедлайн.`);
  }
  // Каким заданиям с дедлайном на этой неделе не хватило времени
  const short = tasks.filter((t) => t.deadline <= lastISO).map((t) => {
    const proposed = sessions.filter((s) => s.taskId === t.id).reduce((sum, s) => sum + minutesOf(s), 0);
    return { t, left: remainingMinutes(t) - proposed };
  }).filter((x) => x.left > 0);
  if (short.length) {
    lines.push('Не хватило времени: ' + short.map((x) => `«${x.t.subject}» (ещё ${formatDuration(x.left)})`).join(', ') + '.');
  }
  return lines.join('\n');
}

// ======================================================================
// Предложения: принять, отклонить, изменить время
// ======================================================================

async function removeSuggestion(s) {
  await db.remove('suggestions', s.id);
  ctx.state.suggestions = ctx.state.suggestions.filter((x) => x.id !== s.id);
}

async function acceptSuggestion(s, date = s.date, start = s.start, end = s.end) {
  const conflict = ctx.eventsOn(date).find((e) => overlaps(e, { start, end }));
  if (conflict && !(await ask({
    message: `Это время пересекается с «${conflict.title}» (${conflict.start}–${conflict.end}). Всё равно добавить?`,
    ok: 'Добавить',
  }))) {
    return false;
  }
  const task = s.taskId ? findTask(s.taskId) : null;
  const ev = {
    id: newId(),
    title: s.title,
    date,
    start,
    end,
    categoryId: 'homework',
    note: task ? `Дедлайн: ${D.formatDate(D.fromISO(task.deadline))}` : '',
    repeat: null,
    skip: [],
    source: 'plan',            // добавлено из AI-плана
    taskId: s.taskId || null,  // к какому заданию относится
    createdAt: new Date().toISOString(),
  };
  await db.put('events', ev);
  ctx.state.events.push(ev);
  await removeSuggestion(s);
  return true;
}

function afterChange() {
  $('#sugg-dialog').close();
  if ($('#plan-list-dialog').open) renderSuggestionList();
  ctx.render();
}

// ---------- Окно одного предложения ----------

let current = null;

export function openSuggestion(s, editMode = false) {
  current = s;
  renderSuggestionSheet(editMode);
  if (!$('#sugg-dialog').open) $('#sugg-dialog').showModal();
}

function suggestionInfo(s) {
  const task = s.taskId ? findTask(s.taskId) : null;
  return [
    el('div', { class: 'sugg-title', dir: 'auto', textContent: s.title }),
    el('p', { class: 'sugg-when', textContent: `${D.DAY_LONG[D.fromISO(s.date).getDay()]}, ${D.formatDate(D.fromISO(s.date))} · ${s.start}–${s.end}` }),
    s.reason ? el('p', { class: 'hint', dir: 'auto', textContent: `💡 ${s.reason}` }) : null,
    task ? el('p', { class: 'hint', textContent: `Дедлайн задания: ${dayLabel(task.deadline)}` }) : null,
  ];
}

function renderSuggestionSheet(editMode) {
  const s = current;
  const sheet = $('#sugg-sheet');
  const head = el('h2', { textContent: 'Предложение AI' });

  if (!editMode) {
    sheet.replaceChildren(head, ...suggestionInfo(s).filter(Boolean),
      el('div', { class: 'actions' },
        makeBtn('Отклонить', 'btn btn-danger', async () => { await removeSuggestion(s); afterChange(); }),
        makeBtn('Изменить время', 'btn', () => renderSuggestionSheet(true)),
        makeBtn('Принять', 'btn btn-primary', async () => { if (await acceptSuggestion(s)) afterChange(); })),
      el('div', { class: 'actions' }, makeBtn('Закрыть', 'btn', () => $('#sugg-dialog').close())));
    return;
  }

  // Режим «Изменить время»
  const date = el('input', { type: 'date' });
  date.value = s.date;
  const hint = el('span', { class: 'hint' });
  const updHint = () => { hint.textContent = date.value ? dayLabel(date.value) : ''; };
  date.addEventListener('input', updHint);
  updHint();
  const start = makeTimePicker(s.start);
  const end = makeTimePicker(s.end);
  const length = minutesOf(s);
  // Сдвинули начало — конец едет следом, длительность сохраняется
  start.addEventListener('change', () => {
    end.setValue(D.minToTime(Math.min(D.timeToMin(start.getValue()) + length, 23 * 60 + 55)));
  });
  const err = el('p', { class: 'error', hidden: true });

  sheet.replaceChildren(head, el('div', { class: 'sugg-title', dir: 'auto', textContent: s.title }),
    el('label', { class: 'field' }, el('span', { textContent: 'Дата' }), date, hint),
    el('div', { class: 'row' }, labeled('Начало', start), labeled('Конец', end)),
    err,
    el('div', { class: 'actions' },
      makeBtn('Назад', 'btn', () => renderSuggestionSheet(false)),
      makeBtn('Принять в это время', 'btn btn-primary', async () => {
        const v = { date: date.value, start: start.getValue(), end: end.getValue() };
        if (!v.date) return showMsg(err, 'Выберите дату.');
        if (D.timeToMin(v.end) <= D.timeToMin(v.start)) return showMsg(err, 'Конец должен быть позже начала.');
        if (await acceptSuggestion(s, v.date, v.start, v.end)) afterChange();
      })));
}

// ---------- Список всех предложений ----------

export function openSuggestionList(message) {
  $('#plan-list-text').textContent = message
    || 'Примите подходящие предложения — только они попадут в календарь. Их также можно нажать в календаре.';
  renderSuggestionList();
  if (!$('#plan-list-dialog').open) $('#plan-list-dialog').showModal();
}

function renderSuggestionList() {
  const list = $('#plan-list');
  const items = [...ctx.state.suggestions].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  if (!items.length) {
    list.replaceChildren(el('p', { class: 'hint', textContent: 'Предложений не осталось.' }));
    return;
  }
  list.replaceChildren(...items.map((s) => el('div', { class: 'review-card sugg-card' },
    ...suggestionInfo(s).filter(Boolean),
    el('div', { class: 'actions' },
      makeBtn('Отклонить', 'btn btn-danger', async () => { await removeSuggestion(s); renderSuggestionList(); ctx.render(); }),
      makeBtn('Изменить время', 'btn', () => openSuggestion(s, true)),
      makeBtn('Принять', 'btn btn-primary', async () => {
        if (await acceptSuggestion(s)) { renderSuggestionList(); ctx.render(); }
      })))));
}

// ---------- Запуск ----------

export async function initPlan(context) {
  ctx = context;

  // Предложения на прошедшие дни уже не нужны
  const todayISO = D.toISO(D.today());
  for (const s of ctx.state.suggestions.filter((x) => x.date < todayISO)) await db.remove('suggestions', s.id);
  ctx.state.suggestions = ctx.state.suggestions.filter((x) => x.date >= todayISO);

  for (let h = 0; h <= 40; h++) $('#t-dur-h').add(new Option(String(h)));
  for (const m of [0, 15, 30, 45]) $('#t-dur-m').add(new Option(String(m)));

  $('#task-add').addEventListener('click', () => openTaskDialog(null));
  $('#task-form').addEventListener('submit', saveTask);
  $('#t-cancel').addEventListener('click', () => $('#task-dialog').close());
  $('#t-delete').addEventListener('click', deleteTask);
  $('#t-deadline').addEventListener('input', updateDeadlineHint);

  $('#tasks-close').addEventListener('click', () => $('#tasks-dialog').close());
  $('#plan-run').addEventListener('click', runPlan);
  $('#plan-open-settings').addEventListener('click', () => { $('#tasks-dialog').close(); ctx.openSettings(); });

  $('#plan-list-close').addEventListener('click', () => $('#plan-list-dialog').close());
  $('#plan-banner-open').addEventListener('click', () => openSuggestionList());
}
