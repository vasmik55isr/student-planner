// Связь с Google Gemini.
// Ключ берётся из настроек на устройстве и отправляется только в Google (в заголовке, не в адресе).
//
// Почему ответ читается «потоком» (streamGenerateContent):
// обычный запрос молчит, пока модель не закончит весь ответ. Если это дольше ~60 секунд,
// Safari на iPhone (и посредники в сети, например iCloud Private Relay) обрывают «молчащее»
// соединение — Google при этом считает запрос успешным, а приложение получает ошибку.
// В потоковом режиме Google присылает ответ кусочками по мере готовности, соединение не молчит.

import * as db from './db.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_MODEL = 'gemini-flash-latest';
const MAX_IMAGE_SIDE = 2400;              // большие фото уменьшаем, чтобы запрос был быстрее
const MAX_PDF_BYTES = 15 * 1024 * 1024;
export const TIMEOUT_MS = 120 * 1000;     // сколько ждём одну попытку
export const RETRY_PAUSES = [3000, 8000]; // паузы перед повторами при 503 (не больше 2 повторов — бережём дневной лимит)

// kind: 'nokey' | 'key' | 'overloaded' | 'daily' | 'minute' | 'timeout' | 'format' | 'network' | 'canceled' | 'other'
export class GeminiError extends Error {
  constructor(message, info = {}) {
    super(message);
    Object.assign(this, info);
  }
}

export const getApiKey = async () => (await db.getSetting('geminiKey')) || '';

// Во сколько по местному времени сбросится дневной лимит (полночь по Калифорнии; в Израиле — 10:00 или 09:00 летом/зимой)
export function dailyResetTime() {
  const la = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
  const t = new Date();
  t.setMinutes(0, 0, 0);
  for (let i = 1; i <= 26; i++) {
    t.setHours(t.getHours() + 1);
    if (Number(la.format(t)) % 24 === 0) {
      return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    }
  }
  return '10:00';
}

// Понятное сообщение по коду ответа Google
function httpError(status, msg, raw) {
  const all = `${msg} ${raw}`;
  if (status === 400 && /api.?key|API_KEY_INVALID/i.test(all)) {
    return ['key', 'Неверный ключ Gemini. Проверьте его в Настройках.'];
  }
  if (status === 401 || status === 403) return ['key', 'Неверный ключ Gemini или у него нет доступа. Проверьте его в Настройках.'];
  if (status === 429) {
    if (/PerDay|per day|daily/i.test(all)) {
      return ['daily', `Дневной лимит запросов исчерпан (429), сбросится в ${dailyResetTime()}.`];
    }
    if (/PerMinute|per minute/i.test(all)) {
      return ['minute', 'Слишком много запросов за минуту (429). Подождите минуту и попробуйте снова.'];
    }
    return ['daily', `Лимит запросов исчерпан (429). Если это лимит в минуту — подождите минуту; `
      + `если дневной — он сбросится в ${dailyResetTime()}.`];
  }
  if (status === 503) return ['overloaded', 'Google перегружен (503). Попробуйте через несколько минут.'];
  if (status >= 500) return ['overloaded', `Сервер Google ответил ошибкой (${status}). Попробуйте через несколько минут.`];
  return ['other', `Ошибка Gemini (${status}). ${msg}`];
}

// Простой запрос (список моделей)
async function call(path, key, options = {}) {
  let res;
  try {
    res = await fetch(`${BASE}/${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    });
  } catch {
    throw new GeminiError('Нет связи с Gemini. Проверьте интернет.', { kind: 'network' });
  }
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    const msg = errorMessage(raw);
    const [kind, text] = httpError(res.status, msg, raw);
    throw new GeminiError(text, { kind, status: res.status, snippet: raw.slice(0, 300) });
  }
  return res.json();
}

function errorMessage(raw) {
  try {
    const j = JSON.parse(raw);
    return (Array.isArray(j) ? j[0] : j)?.error?.message || '';
  } catch {
    return '';
  }
}

// Выбрать самую новую стабильную модель Flash, доступную по ключу.
// Названия моделей у Google меняются, поэтому не прописываем их жёстко.
export async function pickModel(key, force = false) {
  if (!force) {
    const cached = await db.getSetting('geminiModel');
    if (cached) return cached;
  }
  const data = await call('models?pageSize=1000', key);
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''));
  const newestFirst = (a, b) => modelVersion(b) - modelVersion(a);
  const stable = names.filter((n) => /^gemini-\d+(\.\d+)?-flash$/.test(n)).sort(newestFirst);
  const preview = names.filter((n) => /^gemini-\d+(\.\d+)?-flash-preview[\w-]*$/.test(n)).sort(newestFirst);
  const model = stable[0]
    || (names.includes('gemini-flash-latest') ? 'gemini-flash-latest' : null)
    || preview[0]
    || FALLBACK_MODEL;
  await db.setSetting('geminiModel', model);
  return model;
}

const modelVersion = (n) => parseFloat((String(n).match(/^gemini-(\d+(?:\.\d+)?)-flash/) || [])[1]) || 0;

// Проверка ключа: возвращает название модели или выбрасывает понятную ошибку
export const testKey = (key) => pickModel(key, true);

// Минимальные «размышления» модели: у Gemini 3 и новее — уровень minimal, у 2.x — бюджет 0
function thinkingConfig(model) {
  const v = modelVersion(model);
  if (v >= 3 || !v) return { thinkingLevel: 'minimal' };
  return { thinkingBudget: 0 };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('', 'AbortError')); }, { once: true });
});

// Разобрать поток ответа Google (строки «data: {...}»). Возвращает текст ответа (без «мыслей»).
async function readStream(res, state, onStatus) {
  let buf = '';
  const handleLine = (line) => {
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { state.badChunks++; return; }
    if (chunk.error) {
      state.streamError = chunk.error;
      return;
    }
    const cand = chunk.candidates?.[0];
    if (cand?.finishReason) state.finishReason = cand.finishReason;
    if (chunk.promptFeedback?.blockReason) state.finishReason = chunk.promptFeedback.blockReason;
    if (chunk.usageMetadata) state.usage = chunk.usageMetadata;
    for (const p of cand?.content?.parts || []) {
      if (p.thought || !p.text) continue;
      if (!state.text) onStatus({ phase: 'writing' });
      state.text += p.text;
    }
  };
  const feed = (str) => {
    buf += str;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    lines.forEach(handleLine);
  };

  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      feed(dec.decode(value, { stream: true }));
    }
    feed(dec.decode());
  } else {
    feed(await res.text());
  }
  handleLine(buf.trim());
}

// Одна попытка запроса. Бросает GeminiError с подробностями.
async function attempt(model, key, body, signal, onStatus, info) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, TIMEOUT_MS);
  const onUserAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onUserAbort, { once: true });
  const state = { text: '', finishReason: '', usage: null, streamError: null, badChunks: 0 };
  const started = Date.now();
  info.model = model;
  info.snippet = '';
  info.status = null;
  try {
    onStatus({ phase: 'sending' });
    let res;
    try {
      res = await fetch(`${BASE}/models/${model}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw fetchFailure(e, signal, timedOut, info);
    }
    info.status = res.status;
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      const msg = errorMessage(raw);
      const [kind, text] = httpError(res.status, msg, raw);
      throw new GeminiError(text, { ...info, kind, status: res.status, detail: msg, snippet: raw.slice(0, 400) });
    }
    onStatus({ phase: 'thinking' });
    try {
      await readStream(res, state, onStatus);
    } catch (e) {
      throw fetchFailure(e, signal, timedOut, { ...info, snippet: state.text.slice(0, 400) });
    }
    if (state.streamError) {
      const code = state.streamError.code || 0;
      const [kind, text] = httpError(code, state.streamError.message || '', JSON.stringify(state.streamError));
      throw new GeminiError(text, { ...info, kind, status: code, detail: state.streamError.message });
    }
    return state;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onUserAbort);
    info.lastAttemptMs = Date.now() - started;
    info.finishReason = state.finishReason;
    info.usage = state.usage;
    info.snippet = info.snippet || state.text.slice(0, 400);
  }
}

function fetchFailure(e, userSignal, timedOut, info) {
  if (userSignal?.aborted) return new GeminiError('Отменено.', { ...info, kind: 'canceled' });
  if (timedOut) {
    return new GeminiError(`AI отвечает слишком долго (больше ${TIMEOUT_MS / 1000} секунд). `
      + 'Возможно, Google перегружен — попробуйте позже.', { ...info, kind: 'timeout' });
  }
  return new GeminiError('Связь с Gemini прервалась. Проверьте интернет и не сворачивайте приложение, пока AI думает.',
    { ...info, kind: 'network', detail: String(e?.message || e) });
}

// Отправить запрос и получить ответ в виде JSON по заданной схеме.
// options: { maxTokens, signal (отмена), onStatus({ phase, attempt, of, waitMs }) }
// phase: sending → thinking → writing → (retry) ; после ответа — checking
export async function generateJSON(parts, schema, { maxTokens = 4096, signal, onStatus = () => {} } = {}) {
  const key = await getApiKey();
  if (!key) throw new GeminiError('Сначала добавьте ключ Gemini в Настройках.', { kind: 'nokey' });

  const started = Date.now();
  const info = { attempts: 0, model: '', status: null };
  let model = await pickModel(key);
  let useThinking = true;
  const makeBody = () => ({
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: schema,
      temperature: 0,
      maxOutputTokens: maxTokens,
      ...(useThinking ? { thinkingConfig: thinkingConfig(model) } : {}),
    },
  });

  let state;
  let retries = 0;
  for (;;) {
    info.attempts++;
    try {
      state = await attempt(model, key, makeBody(), signal, onStatus, info);
      break;
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      err.elapsedMs = Date.now() - started;
      for (const k of ['model', 'attempts', 'lastAttemptMs', 'finishReason', 'usage', 'snippet']) {
        if (err[k] == null || err[k] === '') err[k] = info[k];
      }
      if (err.kind === 'canceled') throw err;
      // Модель устарела — выбираем заново (не считается повтором)
      if (err.status === 404 && info.attempts <= 2) {
        model = await pickModel(key, true);
        continue;
      }
      // Эта модель не понимает настройку «размышлений» — без неё
      if (err.status === 400 && useThinking && /think/i.test(err.detail || err.snippet || '')) {
        useThinking = false;
        continue;
      }
      if (err.status === 503 && retries < RETRY_PAUSES.length) {
        const waitMs = RETRY_PAUSES[retries];
        retries++;
        onStatus({ phase: 'retry', attempt: retries, of: RETRY_PAUSES.length, waitMs });
        try {
          await sleep(waitMs, signal);
        } catch {
          throw new GeminiError('Отменено.', { ...info, kind: 'canceled' });
        }
        continue;
      }
      throw err;
    }
  }

  onStatus({ phase: 'checking' });
  const done = { ...info, elapsedMs: Date.now() - started };
  const text = state.text.trim();
  if (!text) {
    const why = state.finishReason && state.finishReason !== 'STOP' ? ` (причина: ${state.finishReason})` : '';
    throw new GeminiError(`AI не вернул ответ${why}. Попробуйте ещё раз или другой файл.`, { ...done, kind: 'format' });
  }
  try {
    // На всякий случай убираем ```json … ```, если модель их добавила
    return { data: JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')), info: done };
  } catch {
    const cut = state.finishReason === 'MAX_TOKENS' ? ' Ответ оборвался: он оказался слишком длинным.' : '';
    throw new GeminiError(`AI ответил в неверном формате.${cut} Попробуйте ещё раз.`, { ...done, kind: 'format', snippet: text.slice(0, 400) });
  }
}

// Текст для кнопки «Подробности» (без ключа)
export function errorDetails(err) {
  const lines = [];
  lines.push(`Тип: ${err.kind || 'other'}`);
  if (err.status) lines.push(`Код ответа: ${err.status}`);
  if (err.model) lines.push(`Модель: ${err.model}`);
  if (err.attempts) lines.push(`Попыток: ${err.attempts}`);
  if (err.elapsedMs != null) lines.push(`Ожидание всего: ${Math.round(err.elapsedMs / 1000)} сек`);
  if (err.lastAttemptMs != null) lines.push(`Последняя попытка: ${Math.round(err.lastAttemptMs / 1000)} сек`);
  if (err.finishReason) lines.push(`Причина окончания: ${err.finishReason}`);
  if (err.usage) {
    const u = err.usage;
    lines.push(`Токены: вход ${u.promptTokenCount ?? '?'}, ответ ${u.candidatesTokenCount ?? '?'}, размышления ${u.thoughtsTokenCount ?? 0}`);
  }
  if (err.detail) lines.push(`Сообщение: ${err.detail}`);
  if (err.snippet) lines.push(`Начало ответа:\n${err.snippet}`);
  if (!err.status && !err.model) lines.push(`Сообщение: ${err.message}`);
  lines.push(`Время: ${new Date().toLocaleString('ru-RU')}`);
  return lines.join('\n');
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new GeminiError('Не удалось прочитать файл.', { kind: 'other' }));
    r.readAsDataURL(file);
  });
}

// Подготовить картинку или PDF к отправке в Gemini
export async function fileToPart(file) {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF_BYTES) throw new GeminiError('PDF слишком большой (больше 15 МБ).', { kind: 'other' });
    return { inlineData: { mimeType: 'application/pdf', data: await readAsBase64(file) } };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new GeminiError('Не удалось открыть картинку. Попробуйте другой файл.', { kind: 'other' }));
      i.src = url;
    });
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
    return { inlineData: { mimeType: 'image/jpeg', data } };
  } finally {
    URL.revokeObjectURL(url);
  }
}
