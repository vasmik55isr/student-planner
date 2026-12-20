// AI-план недели и задания.
// План по предметам строится по расписанию пар (см. planner.js); ручные задания — дополнительно.
// Предложения показываются пунктиром, и в календарь попадают только принятые.
import * as db from './db.js';
import * as D from './dates.js';
import { $, el, makeBtn, labeled, newId, makeTimePicker, normalizeTime, normalizeDate, showMsg } from './ui.js';
import { getApiKey } from './gemini.js';
import { runAI, showAIError } from './aiwait.js';
import { getDayBounds } from './settings.js';
import { ask, confirmDanger } from './dialogs.js';
import {
  getPlanPrefs, computeDays, requiredBlocks, Placement, lightDaysFirst,
  scheduleTitles, subjectForTitle, subjectName, GAP, PLAN_SUBJECTS,
} from './planner.js';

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
    list.replaceChildren(el('p', { class: 'hint', textContent: 'Дополнительных заданий нет.' }));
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

// ======================================================================
// Пожелания к плану: текст на неделю и кнопки-шаблоны
// ======================================================================

const DEFAULT_TEMPLATES = [
  { label: 'Добавить зал', text: 'Найди время для зала 3 раза в неделю по 1,5 часа, лучше в разные дни.' },
  { label: 'Лёгкая неделя', text: 'Лёгкая неделя: оставь только блоки после пар, SAT не больше одного раза, вечера по возможности свободные.' },
  { label: 'Больше подготовки к экзаменам', text: 'Больше подготовки к экзаменам: добавь дополнительные блоки по предметам, у которых скоро экзамен.' },
];

const getTemplates = async () => (await db.getSetting('wishTemplates')) || DEFAULT_TEMPLATES.map((t) => ({ ...t }));

// Текст пожеланий запоминается для каждой недели отдельно
async function loadWeekWishes() {
  const all = (await db.getSetting('weekWishes')) || {};
  $('#plan-wishes').value = all[$('#plan-week').value] || '';
}

async function saveWeekWishes() {
  const all = (await db.getSetting('weekWishes')) || {};
  const week = $('#plan-week').value;
  const text = $('#plan-wishes').value.trim();
  if (text) all[week] = $('#plan-wishes').value; else delete all[week];
  // Старые недели больше не нужны
  const oldest = D.toISO(D.addDays(D.startOfWeek(D.today()), -7));
  for (const k of Object.keys(all)) if (k < oldest) delete all[k];
  await db.setSetting('weekWishes', all);
}

function insertWish(text) {
  const area = $('#plan-wishes');
  const cur = area.value.replace(/\s+$/, '');
  if (cur.includes(text)) return; // этот шаблон уже вставлен
  area.value = cur ? `${cur}\n${text}` : text;
  saveWeekWishes();
}

async function renderTemplateChips() {
  const tpls = await getTemplates();
  $('#plan-templates').replaceChildren(...tpls.map((t) => el('button', {
    type: 'button', class: 'chip', dir: 'auto', textContent: `+ ${t.label}`, onclick: () => insertWish(t.text),
  })));
}

async function renderPermanentHint() {
  const perm = ((await getPlanPrefs()).permanentWishes || '').trim();
  showMsg($('#plan-perm'), perm ? `Постоянные пожелания (из Настроек) тоже учитываются: «${perm}»` : '');
}

// ---------- Окно «Шаблоны пожеланий» ----------

function templateCard(t = { label: '', text: '' }) {
  const card = el('div', { class: 'review-card tpl-card' },
    el('input', { class: 'tpl-label', dir: 'auto', maxLength: 40, placeholder: 'Название кнопки', value: t.label }),
    el('textarea', { class: 'tpl-text', dir: 'auto', rows: 2, maxLength: 500, placeholder: 'Текст пожелания', value: t.text }));
  card.append(el('div', { class: 'actions start' }, makeBtn('Удалить', 'btn btn-danger', () => card.remove())));
  return card;
}

async function openTemplates() {
  $('#tpl-list').replaceChildren(...(await getTemplates()).map(templateCard));
  showMsg($('#tpl-error'), '');
  $('#tpl-dialog').showModal();
}

async function saveTemplates() {
  const cards = [...$('#tpl-list').querySelectorAll('.tpl-card')];
  const tpls = cards.map((c) => ({ label: $('.tpl-label', c).value.trim(), text: $('.tpl-text', c).value.trim() }))
    .filter((t) => t.label || t.text);
  if (tpls.some((t) => !t.label || !t.text)) return showMsg($('#tpl-error'), 'У каждого шаблона должны быть название и текст.');
  await db.setSetting('wishTemplates', tpls);
  $('#tpl-dialog').close();
  renderTemplateChips();
}

export async function openTasks() {
  renderTasks();
  fillPlanWeeks();
  await loadWeekWishes();
  await renderTemplateChips();
  await renderPermanentHint();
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
// Свободные окна и нужные блоки считает приложение (planner.js).
// AI только распределяет блоки по окнам; приложение проверяет ответ
// и само ставит блоки, которые AI пропустил или поставил неправильно.

const MAX_EXTRA = 4; // сколько дополнительных блоков перед экзаменами можно добавить за неделю

const PLAN_SCHEMA = {
  type: 'OBJECT',
  properties: {
    sessions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'STRING', description: 'id of a block, of an extra subject or of a task' },
          date: { type: 'STRING', description: 'YYYY-MM-DD' },
          start: { type: 'STRING', description: 'HH:MM, 24-hour' },
          end: { type: 'STRING', description: 'HH:MM, 24-hour' },
        },
        required: ['id', 'date', 'start', 'end'],
      },
    },
    blockedTimes: {
      type: 'ARRAY',
      description: 'times when the student is busy according to the wishes',
      items: {
        type: 'OBJECT',
        properties: {
          date: { type: 'STRING', description: 'YYYY-MM-DD' },
          start: { type: 'STRING', description: 'HH:MM' },
          end: { type: 'STRING', description: 'HH:MM' },
          reason: { type: 'STRING', description: 'short, in Russian' },
        },
        required: ['date', 'start', 'end'],
      },
    },
    activities: {
      type: 'ARRAY',
      description: 'extra sessions requested in the wishes (gym, other activities, more study)',
      items: {
        type: 'OBJECT',
        properties: {
          category: { type: 'STRING', description: 'gym, other or study' },
          title: { type: 'STRING', description: 'in Russian, e.g. Зал' },
          subject: { type: 'STRING', description: 'only for study: Алгебра, Физика, Геометрия, Английский or SAT' },
          date: { type: 'STRING', description: 'YYYY-MM-DD' },
          start: { type: 'STRING', description: 'HH:MM, 24-hour' },
          end: { type: 'STRING', description: 'HH:MM, 24-hour' },
        },
        required: ['category', 'title', 'date', 'start', 'end'],
      },
    },
    skipBlocks: {
      type: 'ARRAY',
      description: 'blocks left out because the student asked for it',
      items: {
        type: 'OBJECT',
        properties: { id: { type: 'STRING' }, reason: { type: 'STRING', description: 'in Russian' } },
        required: ['id'],
      },
    },
    unmetWishes: {
      type: 'ARRAY',
      description: 'wishes (or parts of wishes) that could not be fulfilled',
      items: {
        type: 'OBJECT',
        properties: {
          wish: { type: 'STRING', description: 'short quote of the wish' },
          reason: { type: 'STRING', description: 'why, in simple Russian' },
        },
        required: ['wish', 'reason'],
      },
    },
  },
  required: ['sessions'],
};

const MAX_ACTIVITIES = 14; // сколько дополнительных занятий по пожеланиям можно добавить за неделю
const ACTIVITY_CATEGORY = { gym: 'gym', other: 'other', study: 'homework' };

function wishesPrompt(wishes, bounds) {
  if (!wishes.permanent && !wishes.week) return '';
  return `
STUDENT'S WISHES (written in Russian by the student). Follow them as well as you can,
but rules 1 and 2 are always stronger. Wishes for this week are more important than permanent ones.
- Permanent wishes (for every week): ${wishes.permanent ? JSON.stringify(wishes.permanent) : '(none)'}
- Wishes for this week: ${wishes.week ? JSON.stringify(wishes.week) : '(none)'}

How to use the wishes:
a) "I am busy / not available / no study at some time" → add the time to "blockedTimes" for EVERY affected date
   of this week (date, start, end, short reason in Russian). "After 17:00" means 17:00–${bounds.end};
   "before 12:00" means from the start of the day to 12:00. Put nothing into blocked times.
b) A non-study activity (gym, sport, training, walk, music, meeting…) → sessions in "activities":
   category "gym" for gym/sport/fitness/training/running, otherwise "other"; short Russian title
   (e.g. "Зал"); length exactly as requested (1,5 часа = 90 minutes); preferably on different days.
   Count activities from "alreadyPlanned": if 2 gym sessions are already planned and 3 are wanted, add only 1.
c) More study (more SAT, more exam preparation, extra practice…) → "activities" with category "study"
   and subject exactly one of: ${PLAN_SUBJECTS.map((x) => x.name).join(', ')}. Title = the subject.
d) A lighter week / fewer blocks of something → you may put such block ids into "skipBlocks" with a reason.
   Never skip blocks without such a wish.
e) Activities follow rules 1 and 2 (inside a free window, 15-minute grid, 15 minutes between sessions)
   and never overlap blockedTimes. At most ${MAX_ACTIVITIES} activities.
f) For every wish (or part of a wish) that you cannot fulfil completely, add an item to "unmetWishes"
   with a short quote of the wish and a simple reason in Russian (for example "не хватило свободных окон").
`;
}

function planPrompt(data, nowText, wishes, bounds) {
  return `You are a study planner for a student in Israel. The week starts on Sunday.
Now is ${nowText}. Your only job is to DISTRIBUTE the given study blocks over the given free windows.
The free windows were already computed by the app: they already exclude classes, gym, other events,
the way home after classes, meals and sleep. Do not invent other times.

DATA (JSON):
- days: date, weekday, freeWindows (start/end, HH:MM), academic (academic-calendar items on that day).
- blocks: study blocks that must be planned. id, subject, minutes (exact length), allowedDates.
  Subject blocks (with afterLessonOn) are preparation after a class; SAT blocks have no class.
- extraSubjects: optional extra exam-preparation blocks (only if upcomingExams is not empty).
- upcomingExams: exams from the academic calendar in the next three weeks.
- tasks: optional extra homework tasks: id, subject, description, deadline (YYYY-MM-DD), minutesNeeded.
- alreadyPlanned: sessions from earlier plans that the student already accepted (they are already
  excluded from the free windows).

RULES:
1. Every session lies COMPLETELY inside one free window of its day. Start on a 15-minute grid (HH:00, :15, :30, :45).
2. Two sessions on the same day must have at least 15 minutes between them.
3. Every block from "blocks" exactly once, with its id (unless it is in "skipBlocks" because of a wish). Its date must be one of its allowedDates —
   prefer the FIRST allowed date (the day of the class); use the next one only if the first has no room.
   Length exactly "minutes" (end = start + minutes).
4. Priority: subject blocks first, then SAT blocks, then extras, then tasks.
5. SAT blocks: spread over the week, on different days, preferably on days with fewer other blocks
   and not on days with "holiday" or "vacation" items.
6. extraSubjects: only if upcomingExams is not empty; at most ${MAX_EXTRA} in total; id = the extra's id
   (may be used several times); length exactly its minutes; more preparation for closer exams.
7. tasks: optional. Sessions of 30 to 120 minutes, on or before the deadline date, total not more than
   minutesNeeded. id = task id.
8. If something does not fit, leave it out. Never break rules 1, 2 and 3 to fit more.
${wishesPrompt(wishes, bounds)}
${JSON.stringify(data, null, 1)}`;
}

function planError(msg) {
  showMsg($('#plan-error'), msg);
}

async function runPlan() {
  planError('');
  if (!(await getApiKey())) { $('#plan-nokey').hidden = false; return; }

  const weekISO = $('#plan-week').value;
  const weekStart = D.fromISO(weekISO);
  const weekEndISO = D.toISO(D.addDays(weekStart, 6));
  const todayISO = D.toISO(D.today());
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const bounds = await getDayBounds();
  const prefs = await getPlanPrefs();

  const days = computeDays({
    weekStart, todayISO, nowMin, bounds, prefs, eventsOn: ctx.eventsOn, academicOn: ctx.academicOn,
  });
  if (!days.some((d) => d.windows.length)) {
    return planError('На этой неделе не осталось свободного времени. Выберите следующую неделю.');
  }
  const acceptedEvents = ctx.state.events.filter((e) => e.source === 'plan');
  const { blocks, impossible } = requiredBlocks({
    weekStart, todayISO, prefs, eventsOn: ctx.eventsOn, days, acceptedEvents,
  });

  const firstISO = days[0].date;
  const lastISO = days[days.length - 1].date;
  const tasks = ctx.state.tasks.filter((t) => !t.done && t.deadline >= firstISO && remainingMinutes(t) > 0);
  const examEnd = D.toISO(D.addDays(D.fromISO(lastISO), EXAM_LOOKAHEAD_DAYS));
  const exams = ctx.state.academic
    .filter((a) => a.type === 'exam' && a.endDate >= firstISO && a.startDate <= examEnd)
    .map((a) => ({ title: a.title, startDate: a.startDate, endDate: a.endDate }));

  // Дополнительные блоки перед экзаменами — по предметам, которые есть в расписании
  const weekSubjects = [...new Set(scheduleTitles(ctx.state.events).map((t) => subjectForTitle(t, prefs)).filter(Boolean))];
  const extras = exams.length
    ? weekSubjects.map((id) => ({ id: `extra-${id}`, subjectId: id, subject: subjectName(id), minutes: prefs.durations[id] }))
    : [];

  const wishes = { permanent: (prefs.permanentWishes || '').trim(), week: $('#plan-wishes').value.trim() };
  const hasWishes = !!(wishes.permanent || wishes.week);
  if (!blocks.length && !tasks.length && !extras.length && !wishes.week) {
    return planError(impossible.length
      ? 'Для блоков после пар не осталось подходящего времени на этой неделе.'
      : 'Нечего планировать: на этой неделе нет пар по предметам плана (проверьте расписание '
        + 'и сопоставление предметов в Настройках), все блоки уже в календаре, а заданий нет.');
  }

  const data = {
    days: days.map((d) => ({
      date: d.date,
      weekday: WEEKDAYS_EN[D.fromISO(d.date).getDay()],
      freeWindows: d.windows.map((w) => ({ start: D.minToTime(w.s), end: D.minToTime(w.e) })),
      academic: d.academic,
    })),
    blocks: blocks.map((b) => ({
      id: b.id,
      subject: subjectName(b.subjectId),
      minutes: b.minutes,
      ...(b.afterLesson ? { afterLessonOn: b.afterLesson } : {}),
      allowedDates: b.allowedDates,
    })),
    extraSubjects: extras.map(({ id, subject, minutes }) => ({ id, subject, minutes })),
    upcomingExams: exams,
    tasks: tasks.map((t) => ({
      id: t.id, subject: t.subject, description: t.description, deadline: t.deadline, minutesNeeded: remainingMinutes(t),
    })),
    alreadyPlanned: acceptedEvents.filter((e) => e.date >= weekISO && e.date <= weekEndISO).map((e) => ({
      title: e.title, category: ctx.categoryName(e.categoryId), date: e.date, start: e.start, end: e.end,
    })),
  };
  const nowText = `${todayISO} (${WEEKDAYS_EN[now.getDay()]}), ${D.minToTime(nowMin)}`;

  const btn = $('#plan-run');
  btn.disabled = true;
  btn.textContent = 'AI думает…';
  try {
    const plan = await runAI('plan', async (ai) => {
      // План требует рассуждений — умеренный уровень (MEDIUM)
      const result = await ai.generate([{ text: planPrompt(data, nowText, wishes, bounds) }], PLAN_SCHEMA, { thinking: 'MEDIUM' });
      ai.stage('Проверяю ответ…');
      const built = buildPlan(result, days, blocks, extras, tasks, hasWishes);

      // Старые непринятые предложения на эту неделю заменяем новыми
      const old = ctx.state.suggestions.filter((s) => s.date >= weekISO && s.date <= weekEndISO);
      for (const s of old) await db.remove('suggestions', s.id);
      const oldIds = new Set(old.map((s) => s.id));
      ctx.state.suggestions = ctx.state.suggestions.filter((s) => !oldIds.has(s.id));
      for (const s of built.sessions) {
        await db.put('suggestions', s);
        ctx.state.suggestions.push(s);
      }
      return built;
    });

    $('#tasks-dialog').close();
    ctx.showWeek(weekStart);
    openSuggestionList(planSummary(plan, impossible, prefs, bounds, tasks, lastISO, hasWishes));
  } catch (err) {
    console.error(err);
    showAIError($('#plan-error'), err);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Предложить план';
  }
}

function makeSuggestion(fields, date, s, e) {
  return {
    id: newId(),
    isSuggestion: true,
    kind: fields.kind,                 // 'subject' | 'sat' | 'extra' | 'task' | 'activity'
    categoryId: fields.categoryId || 'homework', // Зал, Другое — для занятий по пожеланиям
    subjectId: fields.subjectId || null,
    reason: fields.reason || null,
    planBlock: fields.key || null,     // «предмет:день пары» — чтобы не предлагать снова после принятия
    taskId: fields.taskId || null,
    title: fields.title,
    date,
    start: D.minToTime(s),
    end: D.minToTime(e),
    createdAt: new Date().toISOString(),
  };
}

// Проверить ответ AI и дорасставить пропущенное. Ничего, что нарушает ограничения, не проходит.
const timeRange = (date, s, e) => `${dayLabel(date)} ${D.timeRange(D.minToTime(s), D.minToTime(e))}`;

function readTime(r) {
  const start = normalizeTime(r.start);
  const end = normalizeTime(r.end);
  return { date: normalizeDate(r.date), s: start ? D.timeToMin(start) : null, e: end ? D.timeToMin(end) : null };
}

// Найти предмет плана по названию от AI («Физика», «SAT»…)
function planSubjectByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return PLAN_SUBJECTS.find((x) => x.name.toLowerCase() === n)?.id || null;
}

function buildPlan(result, days, blocks, extras, tasks, hasWishes) {
  const raw = result.sessions || [];
  const place = new Placement(days);

  // Пожелания «в это время я занят» — убираем это время из свободных окон
  const blockedApplied = [];
  if (hasWishes) {
    for (const b of result.blockedTimes || []) {
      const t = readTime(b);
      if (!t.date || t.s == null || t.e == null) continue;
      const reason = String(b.reason || '').trim();
      if (place.block(t.date, t.s, t.e, reason)) blockedApplied.push({ ...t, reason });
    }
  }
  // Блоки, которые пользователь попросил не ставить (например, «лёгкая неделя»)
  const skipped = new Map();
  if (hasWishes) {
    for (const x of result.skipBlocks || []) {
      const b = blocks.find((y) => y.id === String(x.id));
      if (b) skipped.set(b.id, String(x.reason || '').trim());
    }
  }

  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const extraById = new Map(extras.map((x) => [x.id, x]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const prio = (r) => {
    const b = blockById.get(r.id);
    if (b) return b.kind === 'subject' ? 0 : 1;
    return extraById.has(r.id) ? 2 : 3;
  };
  const items = raw.map((r) => ({ id: String(r.id || ''), ...readTime(r) })).sort((a, b) => prio(a) - prio(b) || String(a.date).localeCompare(String(b.date)) || a.s - b.s);

  const used = new Set();
  const sessions = [];
  const taskMinutes = new Map();
  let extrasCount = 0;
  let droppedOther = 0; // неправильные доп. блоки и задания (их приложение не дописывает)
  const rejected = [];  // занятия по пожеланиям, которые не прошли проверку, — с причиной

  // Занятия по пожеланиям (зал, другое, дополнительная учёба)
  const placeActivities = () => {
    let count = 0;
    for (const a of result.activities || []) {
      if (!hasWishes) break;
      const t = readTime(a);
      const category = ACTIVITY_CATEGORY[a.category] ? a.category : 'other';
      const subjectId = category === 'study' ? planSubjectByName(a.subject || a.title) : null;
      const title = String((subjectId && subjectName(subjectId)) || a.title || a.subject || 'Занятие').trim().slice(0, 100);
      const when = t.date && t.s != null && t.e != null ? timeRange(t.date, t.s, t.e) : 'время не указано';
      const reject = (why) => rejected.push(`\u2068${title}\u2069 — ${when}: ${why}`);
      if (count >= MAX_ACTIVITIES) { reject(`больше ${MAX_ACTIVITIES} занятий за неделю не добавляется`); continue; }
      const len = t.e - t.s;
      if (t.s != null && t.e != null && (len < 15 || len > 240)) { reject('длительность должна быть от 15 минут до 4 часов'); continue; }
      if (!place.fits(t.date, t.s, t.e)) { reject(place.whyNot(t.date, t.s, t.e) || 'нарушает ограничения'); continue; }
      place.add(t.date, t.s, t.e);
      count++;
      sessions.push(makeSuggestion({
        kind: 'activity', categoryId: ACTIVITY_CATEGORY[category], subjectId, title, reason: 'По вашему пожеланию',
      }, t.date, t.s, t.e));
    }
  };

  let activitiesDone = false;
  for (const r of items) {
    if (!activitiesDone && prio(r) >= 2) { placeActivities(); activitiesDone = true; }
    if (!r.date || r.s == null) { droppedOther++; continue; }
    const b = blockById.get(r.id);
    if (b) {
      const e = r.s + b.minutes; // длительность всегда из настроек
      if (skipped.has(b.id) || used.has(b.id) || !b.allowedDates.includes(r.date) || !place.fits(r.date, r.s, e)) continue;
      place.add(r.date, r.s, e);
      used.add(b.id);
      sessions.push(makeSuggestion({ ...b, title: subjectName(b.subjectId) }, r.date, r.s, e));
      continue;
    }
    const x = extraById.get(r.id);
    if (x) {
      const e = r.s + x.minutes;
      if (extrasCount >= MAX_EXTRA || !place.fits(r.date, r.s, e)) { droppedOther++; continue; }
      place.add(r.date, r.s, e);
      extrasCount++;
      sessions.push(makeSuggestion({ kind: 'extra', subjectId: x.subjectId, title: x.subject }, r.date, r.s, e));
      continue;
    }
    const t = taskById.get(r.id);
    const len = r.e - r.s;
    const total = (taskMinutes.get(r.id) || 0) + len;
    if (!t || r.e == null || len < 30 || len > 120 || r.date > t.deadline
      || total > remainingMinutes(t) || !place.fits(r.date, r.s, r.e)) { droppedOther++; continue; }
    place.add(r.date, r.s, r.e);
    taskMinutes.set(r.id, total);
    sessions.push(makeSuggestion({ kind: 'task', taskId: t.id, title: taskTitle(t) }, r.date, r.s, r.e));
  }

  if (!activitiesDone) placeActivities();

  // Блоки, которые AI пропустил или поставил неправильно, приложение ставит само
  let filledByApp = 0;
  const unplaced = [];
  const satDates = () => new Set(sessions.filter((s) => s.kind === 'sat').map((s) => s.date));
  for (const b of blocks.filter((x) => !used.has(x.id) && !skipped.has(x.id))) {
    let dates = b.allowedDates;
    if (b.kind === 'sat') {
      const taken = satDates();
      const order = lightDaysFirst(place, dates);
      dates = [...order.filter((d) => !taken.has(d)), ...order.filter((d) => taken.has(d))];
    }
    const date = dates.find((d) => place.findSlot(d, b.minutes) != null);
    if (!date) { unplaced.push(b); continue; }
    const s = place.findSlot(date, b.minutes);
    place.add(date, s, s + b.minutes);
    filledByApp++;
    sessions.push(makeSuggestion({ ...b, title: subjectName(b.subjectId) }, date, s, s + b.minutes));
  }

  sessions.sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  const unmet = hasWishes ? (result.unmetWishes || [])
    .map((u) => [String(u.wish || '').trim(), String(u.reason || '').trim()].filter(Boolean).join(' — '))
    .filter(Boolean) : [];
  const skippedList = [...skipped].map(([id, reason]) => ({ block: blockById.get(id), reason }));
  return { sessions, filledByApp, droppedOther, unplaced, blockedApplied, skippedList, rejected, unmet };
}

function planSummary(plan, impossible, prefs, bounds, tasks, lastISO, hasWishes) {
  const { sessions, filledByApp, droppedOther, unplaced, blockedApplied, skippedList, rejected, unmet } = plan;
  const lines = [];
  if (sessions.length) {
    const counts = new Map();
    for (const s of sessions) {
      const name = s.kind === 'task' ? 'Задания' : s.kind === 'extra' ? `${s.title} (экзамен)`
        : s.kind === 'activity' && s.categoryId === 'homework' ? `${s.title} (доп.)` : s.title;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    lines.push(`Предложено блоков: ${sessions.length} — ${[...counts].map(([n, c]) => `${n} ×${c}`).join(', ')}. `
      + 'Они показаны в календаре пунктиром. Примите подходящие — только они попадут в календарь.');
  } else {
    lines.push('Не нашлось, куда поставить блоки. Попробуйте другую неделю или освободите время.');
  }
  lines.push(`Учтено: дорога домой ${prefs.commute} мин, еда ${prefs.meal} мин, последний блок до ${bounds.end}, `
    + `перерыв между блоками ${GAP} мин.`);
  if (filledByApp) {
    lines.push(`${filledByApp} ${plural(filledByApp, 'блок', 'блока', 'блоков')} AI пропустил или поставил `
      + 'с нарушением ограничений — приложение расставило их само.');
  }
  if (droppedOther) {
    lines.push(`Ещё ${droppedOther} ${plural(droppedOther, 'предложение', 'предложения', 'предложений')} AI `
      + `не ${droppedOther === 1 ? 'показано: оно нарушало' : 'показаны: они нарушали'} ограничения.`);
  }
  const missed = [...impossible, ...unplaced.filter((b) => b.kind === 'subject')];
  if (missed.length) {
    lines.push('Не нашлось свободного времени: '
      + missed.map((b) => `${subjectName(b.subjectId)} (после пары ${dayLabel(b.afterLesson)})`).join(', ') + '.');
  }
  const satMissed = unplaced.filter((b) => b.kind === 'sat').length;
  if (satMissed) lines.push(`SAT: не хватило свободных окон ещё для ${satMissed} ${plural(satMissed, 'блока', 'блоков', 'блоков')}.`);

  // Каким заданиям с дедлайном на этой неделе не хватило времени
  const short = tasks.filter((t) => t.deadline <= lastISO).map((t) => {
    const proposed = sessions.filter((s) => s.taskId === t.id).reduce((sum, s) => sum + minutesOf(s), 0);
    return { t, left: remainingMinutes(t) - proposed };
  }).filter((x) => x.left > 0);
  if (short.length) {
    lines.push('Заданиям не хватило времени: ' + short.map((x) => `«${x.t.subject}» (ещё ${formatDuration(x.left)})`).join(', ') + '.');
  }

  // Пожелания: что учтено и что не получилось
  if (hasWishes) {
    const wl = [];
    for (const b of blockedApplied) wl.push(`• Не планировать: ${timeRange(b.date, b.s, b.e)}${b.reason ? ` (${b.reason})` : ''}.`);
    for (const { block: b, reason } of skippedList) {
      const what = b.kind === 'sat' ? 'SAT' : `${subjectName(b.subjectId)} (после пары ${dayLabel(b.afterLesson)})`;
      wl.push(`• Пропущено по пожеланию: ${what}${reason ? ` — ${reason}` : ''}.`);
    }
    const bad = [...rejected.map((r) => `• ${r}`), ...unmet.map((u) => `• ${u}`)];
    if (wl.length) lines.push('Учтено из пожеланий:\n' + wl.join('\n'));
    if (bad.length) lines.push('⚠️ Не получилось выполнить:\n' + bad.join('\n'));
    else if (!wl.length && !sessions.some((s) => s.kind === 'activity')) {
      lines.push('Пожелания переданы AI, но он ничего не изменил из-за них. Попробуйте написать конкретнее: день, время, длительность.');
    }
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
    message: `Это время пересекается с «${D.isolate(conflict.title)}» (${D.timeRange(conflict.start, conflict.end)}). Всё равно добавить?`,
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
    categoryId: s.categoryId || 'homework',
    note: task ? `Дедлайн: ${D.formatDate(D.fromISO(task.deadline))}` : '',
    planSubject: s.subjectId || null, // предмет плана (алгебра, SAT…)
    planBlock: s.planBlock || null,   // блок после какой пары — чтобы не предлагать его снова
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
    el('div', { class: 'sugg-title', textContent: `${D.isolate(s.title)} — ${D.timeRange(s.start, s.end)}` }),
    el('p', { class: 'sugg-when', textContent: `${D.DAY_LONG[D.fromISO(s.date).getDay()]}, ${D.formatDate(D.fromISO(s.date))}` }),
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
  $('#plan-prefs').addEventListener('click', async () => {
    $('#tasks-dialog').close();
    await ctx.openSettings();
    $('#pp-wishes').scrollIntoView({ block: 'center' });
  });

  $('#plan-week').addEventListener('change', loadWeekWishes);
  $('#plan-wishes').addEventListener('input', saveWeekWishes);
  $('#plan-wishes-clear').addEventListener('click', () => { $('#plan-wishes').value = ''; saveWeekWishes(); });
  $('#plan-tpl-edit').addEventListener('click', openTemplates);
  $('#tpl-add').addEventListener('click', () => {
    const card = templateCard();
    $('#tpl-list').append(card);
    $('.tpl-label', card).focus();
  });
  $('#tpl-reset').addEventListener('click', () => {
    $('#tpl-list').replaceChildren(...DEFAULT_TEMPLATES.map(templateCard));
  });
  $('#tpl-cancel').addEventListener('click', () => $('#tpl-dialog').close());
  $('#tpl-save').addEventListener('click', saveTemplates);

  $('#plan-list-close').addEventListener('click', () => $('#plan-list-dialog').close());
  $('#plan-banner-open').addEventListener('click', () => openSuggestionList());
}
