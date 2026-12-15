// Окно ожидания ответа AI: что сейчас происходит, таймер, примерное время, прогресс, «Отменить».
// А также показ ошибки AI с кнопкой «Подробности».
import * as db from './db.js';
import { $, el } from './ui.js';
import { generateJSON, errorDetails } from './gemini.js';

const DEFAULT_ESTIMATE_SEC = 30; // оценка для самого первого запроса
const KEEP_LAST = 5;             // сколько последних длительностей помним

// Тексты этапов для каждого вида запроса
const TEXTS = {
  schedule: { sending: 'Отправляю расписание…', thinking: 'AI читает расписание…', writing: 'AI записывает пары…' },
  academic: { sending: 'Отправляю календарь…', thinking: 'AI читает календарь…', writing: 'AI записывает события…' },
  plan: { sending: 'Отправляю данные недели…', thinking: 'AI составляет план…', writing: 'AI записывает план…' },
};

// Длительности запоминаются отдельно для импорта (расписание и календарь) и для плана
const timeKey = (kind) => (kind === 'plan' ? 'plan' : 'import');

async function estimateSec(kind) {
  const all = (await db.getSetting('aiTimes')) || {};
  const list = all[timeKey(kind)] || [];
  if (!list.length) return DEFAULT_ESTIMATE_SEC;
  return Math.max(3, Math.round(list.reduce((a, b) => a + b, 0) / list.length));
}

async function rememberTime(kind, sec) {
  const all = (await db.getSetting('aiTimes')) || {};
  const k = timeKey(kind);
  all[k] = [...(all[k] || []), Math.round(sec)].slice(-KEEP_LAST);
  await db.setSetting('aiTimes', all);
}

// Запустить работу с AI и показать окно ожидания.
// job(ai) — асинхронная функция; внутри неё:
//   ai.stage('Готовлю картинку…')                  — свой текст этапа
//   await ai.generate(parts, schema, { maxTokens }) — запрос к Gemini (с отменой и этапами)
export async function runAI(kind, job) {
  const dlg = $('#ai-wait');
  const texts = TEXTS[kind];
  const estimate = await estimateSec(kind);
  const ctrl = new AbortController();
  const started = Date.now();
  let attemptStart = started;
  let retryText = '';

  const setStage = (text) => { $('#ai-stage').textContent = text; };
  const setRetry = (text) => { retryText = text; $('#ai-retry').textContent = text; $('#ai-retry').hidden = !text; };
  setStage('Готовлю запрос…');
  setRetry('');
  $('#ai-usual').textContent = `обычно около ${estimate} сек`;
  $('#ai-cancel').disabled = false;
  $('#ai-cancel').onclick = () => {
    ctrl.abort();
    setStage('Отменяю…');
    $('#ai-cancel').disabled = true;
  };
  dlg.oncancel = (e) => { e.preventDefault(); $('#ai-cancel').click(); }; // Esc = «Отменить»

  const tick = () => {
    const total = (Date.now() - started) / 1000;
    const part = (Date.now() - attemptStart) / 1000;
    $('#ai-elapsed').textContent = `Прошло ${Math.floor(total)} сек`;
    const over = part > estimate;
    $('#ai-bar').classList.toggle('over', over);
    $('#ai-bar-fill').style.width = over ? '100%' : `${Math.min(97, (part / estimate) * 100)}%`;
    $('#ai-slow').hidden = !over;
  };
  tick();
  const timer = setInterval(tick, 250);
  dlg.showModal();

  const onStatus = (s) => {
    if (s.phase === 'retry') {
      setStage(`Google перегружен (503). Жду ${Math.round(s.waitMs / 1000)} сек…`);
      setRetry(`Повторная попытка ${s.attempt} из ${s.of}…`);
      attemptStart = Date.now() + s.waitMs;
      return;
    }
    if (s.phase === 'fallback') {
      setRetry('Основная модель перегружена — пробую запасную (облегчённую)…');
      return;
    }
    if (s.phase === 'sending') attemptStart = Date.now();
    if (s.phase === 'checking') return setStage('Проверяю ответ…');
    setStage(texts[s.phase] || '');
    if (retryText) setRetry(retryText);
  };

  const ai = {
    signal: ctrl.signal,
    stage: setStage,
    async generate(parts, schema, opts = {}) {
      const { data, info } = await generateJSON(parts, schema, { ...opts, signal: ctrl.signal, onStatus });
      if (info.lastAttemptMs) await rememberTime(kind, info.lastAttemptMs / 1000);
      return data;
    },
  };

  try {
    return await job(ai);
  } finally {
    clearInterval(timer);
    dlg.close();
  }
}

// Показать ошибку под кнопкой; для ошибок AI — с кнопкой «Подробности».
// Если пользователь сам нажал «Отменить» — ничего не показываем.
export function showAIError(box, err) {
  box.innerHTML = '';
  if (!err || err.kind === 'canceled') { box.hidden = true; return; }
  box.append(err.message || 'Что-то пошло не так.');
  if (err.kind && err.kind !== 'nokey') {
    const pre = el('pre', { class: 'err-details', hidden: true, textContent: errorDetails(err) });
    const btn = el('button', {
      type: 'button',
      class: 'link-btn',
      textContent: 'Подробности',
      onclick: () => {
        pre.hidden = !pre.hidden;
        btn.textContent = pre.hidden ? 'Подробности' : 'Скрыть подробности';
      },
    });
    box.append(' ', btn, pre);
  }
  box.hidden = false;
}
