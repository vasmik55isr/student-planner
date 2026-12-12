// Окно «Настройки»: ключ Gemini и границы дня пользователя.
import * as db from './db.js';
import * as D from './dates.js';
import { $, showMsg, makeTimePicker } from './ui.js';
import { testKey } from './gemini.js';
import { confirmDanger } from './dialogs.js';

const DEFAULT_DAY = { start: '08:00', end: '22:00' };
let dayStart;
let dayEnd;

// Начало и конец дня пользователя (AI-план не ставит дела вне этих границ)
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
  showMsg(status, `✓ Сохранено: с ${start} до ${end}`);
}

export async function openSettings() {
  const key = await db.getSetting('geminiKey');
  $('#key-input').value = key || '';
  $('#key-input').type = 'password';
  $('#key-toggle').textContent = 'Показать';
  $('#key-delete').hidden = !key;
  showMsg($('#key-status'), key ? 'Ключ сохранён на этом устройстве.' : 'Ключ ещё не добавлен.');
  $('#key-status').className = 'hint';
  const day = await getDayBounds();
  dayStart.setValue(day.start);
  dayEnd.setValue(day.end);
  showMsg($('#day-status'), '');
  $('#settings-dialog').showModal();
}

export function initSettings() {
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

  $('#key-delete').addEventListener('click', async () => {
    if (!(await confirmDanger('Удалить ключ Gemini с этого устройства?'))) return;
    await db.removeSetting('geminiKey');
    await db.removeSetting('geminiModel');
    $('#key-input').value = '';
    $('#key-delete').hidden = true;
    $('#key-status').className = 'hint';
    showMsg($('#key-status'), 'Ключ удалён.');
  });

  $('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
}
