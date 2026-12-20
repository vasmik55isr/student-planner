// Работа с датами и временем.
// Неделя начинается с воскресенья, время 24 часа, даты ДД.ММ.ГГГГ.

export const DAY_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
export const DAY_LONG = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];

export const pad = (n) => String(n).padStart(2, '0');

// Сегодня, без времени
export function today() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

// Date → "2026-12-18" (так даты хранятся в базе)
export function toISO(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "2026-12-18" → Date
export function fromISO(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

// Date → "18.12.2026" (так даты показываются пользователю)
export function formatDate(d) {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

// Date → "18.12"
export function formatShort(d) {
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}`;
}

export function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

// Воскресенье той недели, в которую попадает дата
export function startOfWeek(d) {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  return addDays(r, -r.getDay());
}

// "14:30" → 870 (минут от полуночи)
export function timeToMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

// 870 → "14:30"
export function minToTime(m) {
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

// Время «16:30–18:00» для показа в тексте. Обёрнуто в невидимые метки «слева направо»
// (LRI … PDI): рядом с ивритом браузер иначе может показать его наоборот — «18:00–16:30».
export const timeRange = (start, end) => `\u2066${start}–${end}\u2069`;

// Пользовательский текст (например, название на иврите) внутри русской строки:
// метки FSI … PDI отделяют его направление письма от соседнего текста.
export const isolate = (text) => `\u2068${text}\u2069`;
