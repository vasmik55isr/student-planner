// Окно «Настройки». Пока здесь только ключ Gemini.
import * as db from './db.js';
import { $, showMsg } from './ui.js';
import { testKey } from './gemini.js';

export async function openSettings() {
  const key = await db.getSetting('geminiKey');
  $('#key-input').value = key || '';
  $('#key-input').type = 'password';
  $('#key-toggle').textContent = 'Показать';
  $('#key-delete').hidden = !key;
  showMsg($('#key-status'), key ? 'Ключ сохранён на этом устройстве.' : 'Ключ ещё не добавлен.');
  $('#key-status').className = 'hint';
  $('#settings-dialog').showModal();
}

export function initSettings() {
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
    if (!confirm('Удалить ключ Gemini с этого устройства?')) return;
    await db.removeSetting('geminiKey');
    await db.removeSetting('geminiModel');
    $('#key-input').value = '';
    $('#key-delete').hidden = true;
    $('#key-status').className = 'hint';
    showMsg($('#key-status'), 'Ключ удалён.');
  });

  $('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
}
