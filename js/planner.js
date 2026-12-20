// Расчёты AI-плана, которые делает само приложение (а не AI):
// настройки плана, сопоставление предметов, свободные окна, нужные блоки,
// проверка ответа AI и дорасстановка пропущенных блоков.
// Здесь нет работы с экраном — только вычисления.
import * as db from './db.js';
import * as D from './dates.js';

// Предметы плана. fromSchedule — есть в расписании пар; SAT — только в свободное время.
export const PLAN_SUBJECTS = [
  { id: 'algebra', name: 'Алгебра', fromSchedule: true },
  { id: 'physics', name: 'Физика', fromSchedule: true },
  { id: 'geometry', name: 'Геометрия', fromSchedule: true },
  { id: 'english', name: 'Английский', fromSchedule: true },
  { id: 'sat', name: 'SAT', fromSchedule: false },
];
export const subjectName = (id) => PLAN_SUBJECTS.find((s) => s.id === id)?.name || id;

export const GAP = 15;              // минимальный перерыв между блоками и вокруг событий, минут
const STEP = 15;                    // блоки начинаются на сетке 15 минут
const LUNCH_AT = 13 * 60;           // обед в дни без пар — около 13:00
const LUNCH_LATEST = 15 * 60;       // …но не позже 15:00
const MIN_WINDOW = 30;              // окна короче 30 минут не считаем

export const DEFAULT_PREFS = {
  durations: { algebra: 120, physics: 120, geometry: 120, english: 120, sat: 120 },
  satPerWeek: 3,
  commute: 60,      // дорога домой после последней пары
  meal: 45,         // еда после возвращения домой (обед в дни без пар)
  subjectMap: {},   // «название из расписания» → id предмета плана ('' — не для плана)
  permanentWishes: '', // постоянные пожелания: учитываются в каждом плане
  englishGroup: '',    // моя группа по английскому (например «מתקדמים ב»): при импорте остальные группы убираются
};

export async function getPlanPrefs() {
  const saved = (await db.getSetting('planPrefs')) || {};
  return {
    ...DEFAULT_PREFS,
    ...saved,
    durations: { ...DEFAULT_PREFS.durations, ...(saved.durations || {}) },
    subjectMap: { ...(saved.subjectMap || {}) },
  };
}
export const savePlanPrefs = (prefs) => db.setSetting('planPrefs', prefs);

// ---------- Сопоставление предметов расписания с предметами плана ----------

const GUESS = [
  ['algebra', /אלגבר|algebra|алгебр/i],
  ['geometry', /גאומטר|גיאומטר|geometr|геометр/i],
  ['physics', /פיזיק|פיסיק|physic|физик/i],
  ['english', /אנגלית|english|англ/i],
];

// Угадать предмет плана по названию из расписания (иврит, английский или русский)
export function guessSubject(title) {
  const t = String(title || '').replace(/[֑-ׇ]/g, ''); // убрать огласовки иврита
  return GUESS.find(([, re]) => re.test(t))?.[0] || '';
}

export function subjectForTitle(title, prefs) {
  if (Object.prototype.hasOwnProperty.call(prefs.subjectMap, title)) return prefs.subjectMap[title];
  return guessSubject(title);
}

// ---------- Моя группа по английскому ----------

// Слова текста без огласовок и знаков ׳ ״ ' " — для сравнения «מתקדמים ב׳» и «מתקדמים ב»
export function words(text) {
  return String(text || '').toLowerCase()
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[\u05F3\u05F4'"`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

// Подходит ли пара к группе: все слова настройки есть в предмете/группе/преподавателе/аудитории
export function matchesGroup(lesson, group) {
  const need = words(group);
  if (!need.length) return true;
  const have = new Set(words([lesson.subject, lesson.group, lesson.teacher, lesson.room].join(' ')));
  return need.every((w) => have.has(w));
}

// Оставить из пар английского только мою группу.
// Возвращает { lessons, removed, notFound }: если ни одна группа не подошла — ничего не убираем.
export function filterEnglishGroup(lessons, prefs) {
  const group = (prefs.englishGroup || '').trim();
  const isEnglish = (l) => subjectForTitle(l.subject, prefs) === 'english' || guessSubject(l.group) === 'english';
  const english = lessons.filter(isEnglish);
  if (!group || !english.length) return { lessons, removed: 0, notFound: false };
  const mine = english.filter((l) => matchesGroup(l, group));
  if (!mine.length) return { lessons, removed: 0, notFound: true };
  // Несколько подходящих групп в одно и то же время (одинаковый уровень у разных преподавателей) —
  // одна пара, аудитории через « / »
  const merged = [];
  for (const l of mine) {
    const same = merged.find((m) => m.day === l.day && m.start === l.start && m.end === l.end);
    if (!same) { merged.push({ ...l }); continue; }
    if (l.room && !same.room.split(' / ').includes(l.room)) same.room = same.room ? `${same.room} / ${l.room}` : l.room;
  }
  const rest = lessons.filter((l) => !isEnglish(l));
  return { lessons: [...rest, ...merged], removed: english.length - merged.length, notFound: false };
}

// Все разные названия предметов из загруженных расписаний
export function scheduleTitles(events) {
  return [...new Set(events.filter((e) => e.source === 'schedule').map((e) => e.title.trim()))]
    .sort((a, b) => a.localeCompare(b));
}

// ---------- Свободные окна ----------

const ceilStep = (m) => Math.ceil(m / STEP) * STEP;
const floorStep = (m) => Math.floor(m / STEP) * STEP;

// Вычесть занятые промежутки из промежутка [from, to]
function subtract(from, to, busy) {
  let free = [{ s: from, e: to }];
  for (const b of busy) {
    free = free.flatMap((f) => {
      if (b.e <= f.s || b.s >= f.e) return [f];
      const parts = [];
      if (b.s > f.s) parts.push({ s: f.s, e: b.s });
      if (b.e < f.e) parts.push({ s: b.e, e: f.e });
      return parts;
    });
  }
  return free;
}

const isLesson = (e) => e.source === 'schedule' || e.categoryId === 'lessons';

// Посчитать дни недели (с сегодняшнего) и свободные окна в каждом.
// opts: { weekStart (Date), todayISO, nowMin, bounds {start,end}, prefs, eventsOn, academicOn }
export function computeDays(opts) {
  const { weekStart, todayISO, nowMin, bounds, prefs, eventsOn, academicOn } = opts;
  const days = [];
  for (let i = 0; i < 7; i++) {
    const iso = D.toISO(D.addDays(weekStart, i));
    if (iso < todayISO) continue;
    const events = eventsOn(iso);
    const lessons = events.filter(isLesson);
    const latest = D.timeToMin(bounds.end);
    let earliest;
    const busy = events.map((e) => ({ s: D.timeToMin(e.start) - GAP, e: D.timeToMin(e.end) + GAP }));
    let lunch = null;

    if (lessons.length) {
      // День с парами: после последней пары — дорога домой и еда
      const lastEnd = Math.max(...lessons.map((e) => D.timeToMin(e.end)));
      earliest = lastEnd + prefs.commute + prefs.meal;
    } else {
      // День без пар: с начала дня, дорогу не учитываем, но есть обед
      earliest = D.timeToMin(bounds.start);
    }
    if (iso === todayISO) earliest = Math.max(earliest, nowMin + GAP);

    if (!lessons.length && prefs.meal > 0) {
      // Обед около 13:00 в первое время, не занятое событиями
      for (let t = LUNCH_AT; t <= LUNCH_LATEST; t += STEP) {
        const cand = { s: t, e: t + prefs.meal };
        if (cand.s >= earliest && !events.some((e) => D.timeToMin(e.start) < cand.e && cand.s < D.timeToMin(e.end))) {
          lunch = cand;
          busy.push(cand);
          break;
        }
      }
    }

    const windows = earliest >= latest ? [] : subtract(earliest, latest, busy.sort((a, b) => a.s - b.s))
      .map((w) => ({ s: ceilStep(w.s), e: floorStep(w.e) }))
      .filter((w) => w.e - w.s >= MIN_WINDOW);

    days.push({
      date: iso,
      hasLessons: lessons.length > 0,
      earliest,
      latest,
      lunch,
      windows,
      events: events.map((e) => ({ s: D.timeToMin(e.start), e: D.timeToMin(e.end), title: e.title })),
      blocked: [], // время, занятое по пожеланиям пользователя
      academic: academicOn(iso).map((a) => ({ type: a.type, title: a.title })),
    });
  }
  return days;
}

// ---------- Какие блоки нужны на неделе ----------

// Подготовка после каждого дня с парой по предмету: в тот же день или на следующий,
// но раньше дня следующей пары по этому предмету. Плюс SAT.
// Возвращает { blocks, impossible } — impossible: блоки, для которых нет допустимого дня.
export function requiredBlocks({ weekStart, todayISO, prefs, eventsOn, days, acceptedEvents }) {
  const weekDates = [...Array(7)].map((_, i) => D.toISO(D.addDays(weekStart, i)));
  const planDates = new Set(days.map((d) => d.date));
  const accepted = new Set(acceptedEvents.map((e) => e.planBlock).filter(Boolean));

  // По каждому предмету — дни недели, когда есть пара
  const lessonDays = new Map();
  for (const iso of weekDates) {
    for (const e of eventsOn(iso).filter((x) => x.source === 'schedule')) {
      const subj = subjectForTitle(e.title.trim(), prefs);
      if (!subj || subj === 'sat') continue;
      if (!lessonDays.has(subj)) lessonDays.set(subj, new Set());
      lessonDays.get(subj).add(iso);
    }
  }

  const blocks = [];
  const impossible = [];
  for (const subj of PLAN_SUBJECTS.filter((s) => s.fromSchedule).map((s) => s.id)) {
    const dates = [...(lessonDays.get(subj) || [])].sort();
    dates.forEach((lessonDate, i) => {
      const next = dates[i + 1] || null;
      const dayAfter = D.toISO(D.addDays(D.fromISO(lessonDate), 1));
      const candidates = [lessonDate, dayAfter].filter((d) => weekDates.includes(d) && (!next || d < next));
      if (candidates.every((d) => d < todayISO)) return; // уже прошло
      const key = `${subj}:${lessonDate}`;
      if (accepted.has(key)) return;                    // уже в календаре
      const block = {
        id: `b${blocks.length + impossible.length + 1}`,
        kind: 'subject',
        subjectId: subj,
        minutes: prefs.durations[subj],
        afterLesson: lessonDate,
        key,
        allowedDates: candidates.filter((d) => planDates.has(d)),
      };
      (block.allowedDates.length ? blocks : impossible).push(block);
    });
  }

  // SAT: сколько ещё нужно на этой неделе (уже принятые не считаем заново)
  const satAccepted = acceptedEvents.filter((e) => e.planSubject === 'sat' && weekDates.includes(e.date)).length;
  const satNeeded = Math.max(0, prefs.satPerWeek - satAccepted);
  for (let i = 1; i <= satNeeded; i++) {
    blocks.push({
      id: `sat${i}`,
      kind: 'sat',
      subjectId: 'sat',
      minutes: prefs.durations.sat,
      allowedDates: [...planDates],
    });
  }
  return { blocks, impossible, satAccepted };
}

// ---------- Проверка ответа AI и дорасстановка ----------

const HOLIDAY_TYPES = ['holiday', 'vacation'];

// Расстановка: следит, чтобы блоки были внутри окон и с перерывом между собой
export class Placement {
  constructor(days) {
    this.days = new Map(days.map((d) => [d.date, d]));
    this.placed = new Map(days.map((d) => [d.date, []]));
  }

  fits(date, s, e) {
    const day = this.days.get(date);
    if (!day || e <= s) return false;
    if (!day.windows.some((w) => s >= w.s && e <= w.e)) return false;
    return this.placed.get(date).every((p) => e + GAP <= p.s || p.e + GAP <= s);
  }

  add(date, s, e) { this.placed.get(date).push({ s, e }); }

  // Пожелание «в это время я занят»: убрать промежуток из свободных окон дня
  block(date, s, e, reason) {
    const day = this.days.get(date);
    if (!day || e <= s) return false;
    day.windows = day.windows.flatMap((w) => subtract(w.s, w.e, [{ s: s - GAP, e: e + GAP }]))
      .map((w) => ({ s: ceilStep(w.s), e: floorStep(w.e) }))
      .filter((w) => w.e - w.s >= MIN_WINDOW);
    day.blocked.push({ s, e, reason });
    return true;
  }

  // Понятное объяснение, почему блок нельзя поставить в это время (или '' — можно)
  whyNot(date, s, e) {
    const day = this.days.get(date);
    const t = (m) => D.minToTime(m);
    if (!day) return 'этот день уже прошёл или не входит в неделю плана';
    if (s == null || e == null || e <= s) return 'непонятное время';
    const ev = day.events.find((x) => x.s - GAP < e && s < x.e + GAP);
    // \u2068…\u2069 — чтобы название на иврите не перемешивало порядок текста вокруг
    if (ev) return `пересекается с «\u2068${ev.title}\u2069» (${D.timeRange(t(ev.s), t(ev.e))}) или без перерыва ${GAP} мин`;
    const bl = day.blocked.find((x) => x.s - GAP < e && s < x.e + GAP);
    if (bl) return `в это время вы заняты${bl.reason ? ` (${bl.reason})` : ''}`;
    if (s < day.earliest) {
      return day.hasLessons
        ? `раньше ${t(day.earliest)}: в этот день до этого времени пары, дорога домой и еда`
        : `раньше ${t(day.earliest)} — до начала дня`;
    }
    if (e > day.latest) return `заканчивается позже ${t(day.latest)} — время сна`;
    if (day.lunch && day.lunch.s < e && s < day.lunch.e) return `пересекается с обедом (${D.timeRange(t(day.lunch.s), t(day.lunch.e))})`;
    if (this.placed.get(date).some((p) => !(e + GAP <= p.s || p.e + GAP <= s))) {
      return `пересекается с другим блоком плана или без перерыва ${GAP} мин`;
    }
    if (!day.windows.some((w) => s >= w.s && e <= w.e)) return 'не помещается в свободное окно';
    return '';
  }

  count(date) { return this.placed.get(date).length; }

  // Самое раннее подходящее время в этот день
  findSlot(date, minutes) {
    const day = this.days.get(date);
    if (!day) return null;
    for (const w of day.windows) {
      for (let s = w.s; s + minutes <= w.e; s += STEP) {
        if (this.fits(date, s, s + minutes)) return s;
      }
    }
    return null;
  }

  isHoliday(date) {
    return this.days.get(date)?.academic.some((a) => HOLIDAY_TYPES.includes(a.type));
  }
}

// Дни для SAT/доп. блоков: сначала менее загруженные, без каникул; при равенстве — раньше
export function lightDaysFirst(place, dates) {
  return [...dates].sort((a, b) => (place.isHoliday(a) - place.isHoliday(b))
    || (place.count(a) - place.count(b)) || a.localeCompare(b));
}
