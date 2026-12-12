// Небольшие помощники для построения интерфейса.
import * as D from './dates.js';

export const $ = (sel, root = document) => root.querySelector(sel);

export function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Создать элемент: el('div', { class: 'x', onclick: fn }, 'текст', другойЭлемент)
export function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.filter((c) => c != null));
  return e;
}

export function makeBtn(text, cls, onClick) {
  return el('button', { type: 'button', class: cls, textContent: text, onclick: onClick });
}

// Поле с подписью
export function labeled(text, control) {
  return el('label', { class: 'field' }, el('span', { textContent: text }), control);
}

// Выбор времени в 24-часовом формате: два списка — часы и минуты
export function makeTimePicker(value) {
  const h = el('select', { 'aria-label': 'Часы' });
  const m = el('select', { 'aria-label': 'Минуты' });
  for (let i = 0; i < 24; i++) h.add(new Option(D.pad(i)));
  for (let i = 0; i < 60; i += 5) m.add(new Option(D.pad(i)));
  const wrap = el('div', { class: 'time-pick' }, h, ':', m);
  wrap.setValue = (t) => {
    const [hh, mm] = t.split(':');
    h.value = hh;
    if (![...m.options].some((o) => o.value === mm)) m.add(new Option(mm)); // нестандартные минуты, например 08:10
    m.value = mm;
  };
  wrap.getValue = () => `${h.value}:${m.value}`;
  if (value) wrap.setValue(value);
  return wrap;
}

// "8:30", "08.30", "8:30:00" → "08:30"; непонятное → null
export function normalizeTime(t) {
  const match = String(t ?? '').match(/(\d{1,2})[:.](\d{2})/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return `${D.pad(h)}:${D.pad(m)}`;
}

// "2026-12-18" или похожее → "2026-12-18"; непонятное → null
export function normalizeDate(s) {
  const match = String(s ?? '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) return null;
  return `${match[1]}-${D.pad(Number(match[2]))}-${D.pad(Number(match[3]))}`;
}

// "#4f7cff" → "rgba(79, 124, 255, 0.18)"
export function tint(hex, alpha) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export function showMsg(elem, msg) {
  elem.textContent = msg || '';
  elem.hidden = !msg;
}
