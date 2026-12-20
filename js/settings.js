// Окно «Настройки»: ключ Gemini, границы дня и настройки AI-плана.
import * as db from './db.js';
import * as D from './dates.js';
import { $, el, showMsg, makeTimePicker } from './ui.js';
import { testKey, usageToday, pingGemini } from './gemini.js';
import { confirmDanger } from './dialogs.js';
import { initBackup, resetBackupStatus } from './backup.js';
import {
  PLAN_SUBJECTS, getPlanPrefs, savePlanPrefs, subjectForTitle, scheduleTitles,
} from './planner.js';

const DEFAULT_DAY = { start: '08:00', end: '22:30' };
let dayStart;
let dayEnd;
let appState; // общее состояние приложения (нужны названия предметов из расписания)

// Начало дня и время, до которого заканчивается последний блок AI-плана
export async function getDayBounds() {
  return {
    start: (await db.getSetting('dayStart')) || DEFAULT_DAY.start,
    end: (await db.getSetting('dayEnd')) || DEFAULT_DAY.end,
  };
}

async function saveDayBounds() {
  const status = $('#day-status');
  const start = dayStart.getValue();
  const end = dayEnd.getValue();
  if (D.timeToMin(end) <= D.timeToMin(start)) {
    status.className = 'error';
    return showMsg(status, 'Конец дня должен быть позже начала.');
  }
  await db.setSetting('dayStart', start);
  await db.setSetting('dayEnd', end);
  status.className = 'hint';
  showMsg(status, `✓ Сохранено: с ${start}, последний блок до ${end}`);
}

// ---------- Настройки AI-плана ----------

function minutesText(m) {
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!m) return 'не учитывать';
  return [h ? `${h} ч` : '', r ? `${r} мин` : ''].filter(Boolean).join(' ');
}

function fillMinutes(select, from, to, step, value) {
  select.replaceChildren();
  for (let m = from; m <= to; m += step) select.add(new Option(minutesText(m), String(m)));
  if (![...select.options].some((o) => o.value === String(value))) select.add(new Option(minutesText(value), String(value)));
  select.value = String(value);
}

async function updatePrefs(change, message = '✓ Сохранено') {
  const prefs = await getPlanPrefs();
  change(prefs);
  await savePlanPrefs(prefs);
  showMsg($('#pp-status'), message);
}

async function renderPlanPrefs() {
  const prefs = await getPlanPrefs();
  showMsg($('#pp-status'), '');
  fillMinutes($('#pp-commute'), 0, 180, 15, prefs.commute);
  fillMinutes($('#pp-meal'), 0, 120, 15, prefs.meal);

  const sat = $('#pp-sat');
  sat.replaceChildren(...[...Array(15)].map((_, i) => new Option(String(i))));
  sat.value = String(prefs.satPerWeek);
  $('#pp-wishes').value = prefs.permanentWishes || '';
  $('#pp-english').value = prefs.englishGroup || '';

  // Длительность блока для каждого предмета
  $('#pp-durations').replaceChildren(...PLAN_SUBJECTS.map((subj) => {
    const sel = el('select', { 'aria-label': `Длительность: ${subj.name}` });
    fillMinutes(sel, 30, 240, 15, prefs.durations[subj.id]);
    sel.addEventListener('change', () => updatePrefs((p) => { p.durations[subj.id] = Number(sel.value); }));
    return el('label', { class: 'pp-row' }, el('span', { textContent: subj.name }), sel);
  }));

  // Сопоставление предметов из расписания с предметами плана
  const titles = scheduleTitles(appState.events);
  if (!titles.length) {
    $('#pp-map').replaceChildren(el('p', { class: 'hint',
      textContent: 'Расписание пар ещё не загружено — сопоставление появится после загрузки.' }));
    return;
  }
  $('#pp-map').replaceChildren(...titles.map((title) => {
    const sel = el('select', { 'aria-label': `Предмет плана для «${title}»` });
    sel.add(new Option('— не для плана —', ''));
    for (const subj of PLAN_SUBJECTS.filter((x) => x.fromSchedule)) sel.add(new Option(subj.name, subj.id));
    sel.value = subjectForTitle(title, prefs);
    const auto = el('span', { class: 'pp-auto', textContent: 'авто' });
    auto.hidden = Object.prototype.hasOwnProperty.call(prefs.subjectMap, title);
    sel.addEventListener('change', () => {
      auto.hidden = true;
      updatePrefs((p) => { p.subjectMap[title] = sel.value; });
    });
    return el('label', { class: 'pp-row' }, el('span', { class: 'pp-title', dir: 'auto', textContent: title }), auto, sel);
  }));
}

// Счётчик запросов к Gemini за сегодня (считаются запросы с этого устройства)
async function renderUsage() {
  const u = await usageToday();
  const left = Math.max(0, u.limit - u.main);
  const box = $('#ai-usage');
  let text = `Запросов к Gemini за сегодня: ${u.main} из ${u.limit}. Сброс в ${u.reset}.`;
  if (u.lite) text += ` Запасная (облегчённая) модель: ${u.lite} — у неё свой лимит.`;
  if (left === 0) text += ' ⚠️ Дневной лимит, скорее всего, исчерпан.';
  else if (left < 5) text += ` ⚠️ Осталось меньше 5 запросов (${left}).`;
  text += ' Считаются только запросы с этого устройства.';
  box.textContent = text;
  box.classList.toggle('warn', left < 5);
}

export async function openSettings() {
  const key = await db.getSetting('geminiKey');
  $('#key-input').value = key || '';
  $('#key-input').type = 'password';
  $('#key-toggle').textContent = 'Показать';
  $('#key-delete').hidden = !key;
  showMsg($('#key-status'), key ? 'Ключ сохранён на этом устройстве.' : 'Ключ ещё не добавлен.');
  $('#key-status').className = 'hint';
  $('#ping-status').hidden = true;
  await renderUsage();
  const day = await getDayBounds();
  dayStart.setValue(day.start);
  dayEnd.setValue(day.end);
  showMsg($('#day-status'), '');
  await renderPlanPrefs();
  resetBackupStatus();
  $('#settings-dialog').showModal();
}

export function initSettings(state) {
  appState = state;
  $('#pp-commute').addEventListener('change', () => updatePrefs((p) => { p.commute = Number($('#pp-commute').value); }));
  $('#pp-meal').addEventListener('change', () => updatePrefs((p) => { p.meal = Number($('#pp-meal').value); }));
  $('#pp-sat').addEventListener('change', () => updatePrefs((p) => { p.satPerWeek = Number($('#pp-sat').value); }));
  // Постоянные пожелания сохраняются, когда пользователь перестал печатать
  let wishTimer;
  $('#pp-wishes').addEventListener('input', () => {
    clearTimeout(wishTimer);
    wishTimer = setTimeout(() => updatePrefs((p) => { p.permanentWishes = $('#pp-wishes').value.trim(); },
      '✓ Постоянные пожелания сохранены'), 500);
  });

  let engTimer;
  $('#pp-english').addEventListener('input', () => {
    clearTimeout(engTimer);
    engTimer = setTimeout(() => updatePrefs((p) => { p.englishGroup = $('#pp-english').value.trim(); },
      '✓ Группа по английскому сохранена'), 500);
  });

  dayStart = makeTimePicker(DEFAULT_DAY.start);
  dayEnd = makeTimePicker(DEFAULT_DAY.end);
  $('#day-start-box').append(dayStart);
  $('#day-end-box').append(dayEnd);
  dayStart.addEventListener('change', saveDayBounds);
  dayEnd.addEventListener('change', saveDayBounds);

  $('#key-toggle').addEventListener('click', () => {
    const input = $('#key-input');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('#key-toggle').textContent = input.type === 'password' ? 'Показать' : 'Скрыть';
  });

  $('#key-save').addEventListener('click', async () => {
    const key = $('#key-input').value.trim();
    const status = $('#key-status');
    if (!key) { status.className = 'error'; return showMsg(status, 'Вставьте ключ.'); }
    await db.setSetting('geminiKey', key);
    await db.removeSetting('geminiModel');
    $('#key-delete').hidden = false;
    status.className = 'hint';
    showMsg(status, 'Ключ сохранён. Проверяю…');
    try {
      const model = await testKey(key);
      showMsg(status, `✓ Ключ работает. Модель: ${model}`);
    } catch (err) {
      status.className = 'error';
      showMsg(status, `Ключ сохранён, но проверка не прошла: ${err.message}`);
    }
  });

  // Проверка связи: короткий текстовый запрос к модели (1 запрос из лимита)
  $('#key-ping').addEventListener('click', async () => {
    const box = $('#ping-status');
    const btn = $('#key-ping');
    box.hidden = false;
    box.className = 'hint';
    box.textContent = 'Отправляю запрос «ответь OK»…';
    btn.disabled = true;
    try {
      const r = await pingGemini();
      box.innerHTML = '';
      box.className = r.ok ? 'hint' : 'error';
      box.append(r.ok ? `✓ Связь есть. Gemini ответил: «${r.text}»` : `✗ ${r.message || 'Gemini ответил пустым текстом.'}`);
      const pre = el('pre', { class: 'err-details', hidden: true, textContent: r.details });
      const more = el('button', {
        type: 'button',
        class: 'link-btn',
        textContent: 'Подробности',
        onclick: () => {
          pre.hidden = !pre.hidden;
          more.textContent = pre.hidden ? 'Подробности' : 'Скрыть подробности';
        },
      });
      box.append(' ', more, pre);
    } catch (err) {
      box.className = 'error';
      box.textContent = err.message;
    } finally {
      btn.disabled = false;
      await renderUsage();
    }
  });

  $('#key-delete').addEventListener('click', async () => {
    if (!(await confirmDanger('Удалить ключ Gemini с этого устройства?'))) return;
    await db.removeSetting('geminiKey');
    await db.removeSetting('geminiModel');
    await db.removeSetting('geminiLiteModel');
    await db.removeSetting('geminiSafe');
    $('#key-input').value = '';
    $('#key-delete').hidden = true;
    $('#key-status').className = 'hint';
    showMsg($('#key-status'), 'Ключ удалён.');
  });

  initBackup();
  $('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
}
