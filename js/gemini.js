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
export const RETRY_PAUSES = [3000];      // пауза перед повтором при 503 (только 1 повтор — бережём дневной лимит)
export const DAILY_LIMIT = 20;            // запросов в день на бесплатном тарифе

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
  if (status === 400) return ['badrequest', 'Google не принял запрос (400). Нажмите «Подробности» и пришлите текст разработчику.'];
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
    throw new GeminiError('Нет связи с Gemini. Проверьте интернет.', { kind: 'network', source: 'network' });
  }
  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    const msg = errorMessage(raw);
    const [kind, text] = httpError(res.status, msg, raw);
    throw new GeminiError(text, { kind, status: res.status, detail: msg, snippet: raw.slice(0, 300) });
  }
  return res.json();
}

// Текст ошибки из JSON-ответа Google; '' — если это не JSON Google
function errorMessage(raw) {
  try {
    const j = JSON.parse(raw);
    return (Array.isArray(j) ? j[0] : j)?.error?.message || '';
  } catch {
    return '';
  }
}

const modelVersion = (n) => parseFloat((String(n).match(/^gemini-(\d+(?:\.\d+)?)-flash/) || [])[1]) || 0;
const isLite = (n) => /flash-lite/.test(String(n));

async function listModels(key) {
  const data = await call('models?pageSize=1000', key);
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''));
}

const newestFirst = (a, b) => modelVersion(b) - modelVersion(a);

// Выбрать самую новую стабильную модель Flash, доступную по ключу.
// Названия моделей у Google меняются, поэтому не прописываем их жёстко.
export async function pickModel(key, force = false) {
  if (!force) {
    const cached = await db.getSetting('geminiModel');
    if (cached) return cached;
  }
  const names = await listModels(key);
  const stable = names.filter((n) => /^gemini-\d+(\.\d+)?-flash$/.test(n)).sort(newestFirst);
  const preview = names.filter((n) => /^gemini-\d+(\.\d+)?-flash-preview[\w-]*$/.test(n)).sort(newestFirst);
  const model = stable[0]
    || (names.includes('gemini-flash-latest') ? 'gemini-flash-latest' : null)
    || preview[0]
    || FALLBACK_MODEL;
  await db.setSetting('geminiModel', model);
  return model;
}

// Запасная облегчённая модель (Flash-Lite) — у неё свой отдельный лимит. null — если её нет.
async function pickLiteModel(key) {
  const cached = await db.getSetting('geminiLiteModel');
  if (cached) return cached;
  let names;
  try { names = await listModels(key); } catch { return null; }
  const stable = names.filter((n) => /^gemini-\d+(\.\d+)?-flash-lite$/.test(n)).sort(newestFirst);
  const preview = names.filter((n) => /^gemini-\d+(\.\d+)?-flash-lite-preview[\w-]*$/.test(n)).sort(newestFirst);
  const model = stable[0]
    || (names.includes('gemini-flash-lite-latest') ? 'gemini-flash-lite-latest' : null)
    || preview[0]
    || null;
  if (model) await db.setSetting('geminiLiteModel', model);
  return model;
}

// Проверка ключа: возвращает название модели или выбрасывает понятную ошибку
export const testKey = async (key) => {
  await db.removeSetting('geminiLiteModel');
  await db.removeSetting('geminiSafe');
  return pickModel(key, true);
};

// ---------- Счётчик запросов за сегодня ----------
// Дневной лимит бесплатного тарифа сбрасывается в полночь по Калифорнии (в Израиле — около 10:00).

const quotaDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

async function countRequest(model) {
  const u = (await db.getSetting('aiUsage')) || {};
  const day = quotaDay();
  const perModel = u.day === day ? { ...u.perModel } : {};
  perModel[model] = (perModel[model] || 0) + 1;
  await db.setSetting('aiUsage', { day, perModel });
}

// { main: запросы к основной модели, lite: к запасной, limit, reset: '10:00' }
export async function usageToday() {
  const u = (await db.getSetting('aiUsage')) || {};
  const perModel = u.day === quotaDay() ? u.perModel || {} : {};
  let main = 0;
  let lite = 0;
  for (const [m, n] of Object.entries(perModel)) {
    if (isLite(m)) lite += n; else main += n;
  }
  return { main, lite, limit: DAILY_LIMIT, reset: dailyResetTime() };
}

// ---------- Параметры запроса ----------
// По документации Gemini API:
//  • gemini-3.8-flash НЕ поддерживает уровень размышлений «minimal» (только low/medium/high) —
//    из-за этого были ошибки 400. Берём LOW — самый низкий уровень, который есть у всех Flash 3.x.
//  • Flash-Lite по умолчанию думает минимально — ему ничего не указываем.
//  • У Gemini 2.x размышления выключаются бюджетом 0.
//  • responseSchema — устаревшее поле, вместо него responseJsonSchema (обычная JSON-схема).
//  • temperature новые модели игнорируют — не отправляем.
function thinkingFor(model) {
  if (isLite(model)) return null;
  const v = modelVersion(model);
  if (v >= 3) return { thinkingLevel: 'LOW' };
  if (v >= 2.5) return { thinkingBudget: 0 };
  return null; // неизвестная версия (например, gemini-flash-latest) — по умолчанию
}

// Схема в стиле Gemini (type: 'OBJECT') → обычная JSON-схема (type: 'object')
export function toJsonSchema(s) {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'type' && typeof v === 'string') out.type = v.toLowerCase();
    else if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v).map(([n, x]) => [n, toJsonSchema(x)]));
    else out[k] = toJsonSchema(v);
  }
  return out;
}

// safe = «простой» запрос: только JSON-режим и схема (после ошибки 400)
function generationConfig(model, schema, maxTokens, safe) {
  const cfg = { responseMimeType: 'application/json', responseJsonSchema: toJsonSchema(schema) };
  if (safe) return cfg;
  cfg.maxOutputTokens = maxTokens;
  const t = thinkingFor(model);
  if (t) cfg.thinkingConfig = t;
  return cfg;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('', 'AbortError')); }, { once: true });
});

// ---------- Чтение потока ----------
// Google присылает события вида «data: {...}» и пустую строку между ними.
// Собираем текст ответа (без «мыслей»), причину окончания и ошибку, если она пришла внутри потока.
function makeStreamParser(state, onStatus) {
  let buf = '';
  let dataLines = [];
  const handleChunk = (chunk) => {
    state.chunks++;
    if (chunk.error) { state.streamError = chunk.error; return; }
    const cand = chunk.candidates?.[0];
    if (cand?.finishReason) state.finishReason = cand.finishReason;
    if (chunk.promptFeedback?.blockReason) state.finishReason = chunk.promptFeedback.blockReason;
    if (chunk.usageMetadata) state.usage = chunk.usageMetadata;
    for (const p of cand?.content?.parts || []) {
      if (p.thought || typeof p.text !== 'string' || !p.text) continue;
      if (!state.text) onStatus({ phase: 'writing' });
      state.text += p.text;
    }
  };
  const dispatch = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    try { handleChunk(JSON.parse(payload)); } catch { state.badChunks++; }
  };
  const line = (l) => {
    if (l === '') return dispatch();
    if (l.startsWith('data:')) dataLines.push(l.slice(5).replace(/^ /, ''));
  };
  return {
    feed(str) {
      if (state.raw.length < 600) state.raw += str.slice(0, 600 - state.raw.length);
      state.rawAll += str;
      buf += str;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach(line);
    },
    end() {
      if (buf) line(buf);
      buf = '';
      dispatch();
      // Ответ пришёл не потоком, а обычным JSON — тоже разбираем
      if (!state.chunks && state.rawAll.trim()) {
        try {
          const j = JSON.parse(state.rawAll);
          (Array.isArray(j) ? j : [j]).forEach(handleChunk);
        } catch { /* не JSON */ }
      }
    },
  };
}

async function readStream(res, parser) {
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(dec.decode(value, { stream: true }));
    }
    parser.feed(dec.decode());
  } else {
    parser.feed(await res.text());
  }
  parser.end();
}

// Одна попытка = один запрос к Google. Возвращает state или бросает GeminiError.
// В rec записывается, чем закончилась попытка (для «Подробностей»).
async function attempt(model, key, body, signal, onStatus, rec) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, TIMEOUT_MS);
  const onUserAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onUserAbort, { once: true });
  const state = { text: '', finishReason: '', usage: null, streamError: null, badChunks: 0, chunks: 0, raw: '', rawAll: '' };
  const started = Date.now();
  const fail = (message, info) => new GeminiError(message, info);
  const broken = (e) => {
    if (signal?.aborted) { rec.source = 'canceled'; return fail('Отменено.', { kind: 'canceled' }); }
    if (timedOut) {
      rec.source = 'timeout';
      return fail(`AI отвечает слишком долго (больше ${TIMEOUT_MS / 1000} секунд). Возможно, Google перегружен — попробуйте позже.`,
        { kind: 'timeout' });
    }
    rec.source = rec.status ? 'cut' : 'network'; // код уже пришёл — значит, оборвался сам поток ответа
    rec.detail = String(e?.message || e || '');
    return fail('Соединение с Google оборвалось. Проверьте интернет и не сворачивайте приложение, пока AI отвечает.',
      { kind: 'network', detail: rec.detail });
  };
  try {
    onStatus({ phase: 'sending', model });
    await countRequest(model);
    let res;
    try {
      res = await fetch(`${BASE}/models/${model}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw broken(e);
    }
    rec.status = res.status;
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      const msg = errorMessage(raw);
      rec.source = msg ? 'google' : 'http';
      rec.detail = msg;
      rec.snippet = raw.slice(0, 400);
      const [kind, text] = httpError(res.status, msg, raw);
      throw fail(text, { kind, status: res.status, detail: msg });
    }
    onStatus({ phase: 'thinking' });
    const parser = makeStreamParser(state, onStatus);
    try {
      await readStream(res, parser);
    } catch (e) {
      parser.end();
      // Поток оборвался, но если весь JSON уже пришёл — принимаем ответ
      if (!signal?.aborted && !timedOut && isCompleteJSON(state.text)) {
        rec.source = 'ok-cut';
        return state;
      }
      rec.snippet = (state.text || state.raw).slice(0, 400);
      throw broken(e);
    }
    rec.snippet = (state.text || state.raw).slice(0, 400);
    if (state.streamError) {
      const code = state.streamError.code || 0;
      rec.source = 'google-stream';
      rec.status = code;
      rec.detail = state.streamError.message || '';
      const [kind, text] = httpError(code, rec.detail, JSON.stringify(state.streamError));
      throw fail(text, { kind, status: code, detail: rec.detail });
    }
    rec.source = state.finishReason ? 'ok' : 'ok-nofinish';
    return state;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onUserAbort);
    rec.ms = Date.now() - started;
    rec.finishReason = state.finishReason;
    rec.usage = state.usage;
  }
}

function isCompleteJSON(text) {
  try { JSON.parse(cleanJSON(text)); return !!text.trim(); } catch { return false; }
}
const cleanJSON = (t) => t.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');

// Отправить запрос и получить ответ в виде JSON по заданной схеме.
// options: { maxTokens, signal (отмена), onStatus({ phase, ... }) }
// phase: sending → thinking → writing; retry (повтор после 503); fallback (запасная модель); checking
// Сколько запросов максимум: основная модель + 1 повтор при 503 + 1 запрос к запасной модели.
// (Плюс один «простой» запрос, если Google ответил 400 на настройки модели.)
export async function generateJSON(parts, schema, { maxTokens = 8192, signal, onStatus = () => {} } = {}) {
  const key = await getApiKey();
  if (!key) throw new GeminiError('Сначала добавьте ключ Gemini в Настройках.', { kind: 'nokey' });

  const started = Date.now();
  const attempts = [];
  const safeModels = (await db.getSetting('geminiSafe')) || {};
  let model = await pickModel(key);
  let retries = 0;
  let triedLite = false;
  let repicked = false;
  let state;

  for (;;) {
    const safe = !!safeModels[model];
    const rec = { model, safe, status: null, source: '', ms: 0 };
    attempts.push(rec);
    try {
      state = await attempt(model, key, { contents: [{ role: 'user', parts }], generationConfig: generationConfig(model, schema, maxTokens, safe) },
        signal, onStatus, rec);
      break;
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      Object.assign(err, { attempts, model, elapsedMs: Date.now() - started });
      if (err.kind === 'canceled') throw err;
      // Модель устарела — выбираем заново
      if (err.status === 404 && !repicked && !isLite(model)) {
        repicked = true;
        model = await pickModel(key, true);
        continue;
      }
      // Google не принял настройки запроса — один раз пробуем самый простой запрос и запоминаем это
      if (err.status === 400 && err.kind !== 'key' && !safe) {
        safeModels[model] = true;
        await db.setSetting('geminiSafe', safeModels);
        continue;
      }
      if (err.status === 503 || (err.kind === 'overloaded' && err.status >= 500)) {
        if (retries < RETRY_PAUSES.length) {
          const waitMs = RETRY_PAUSES[retries];
          retries++;
          onStatus({ phase: 'retry', attempt: retries, of: RETRY_PAUSES.length, waitMs });
          try { await sleep(waitMs, signal); } catch { throw new GeminiError('Отменено.', { kind: 'canceled', attempts }); }
          continue;
        }
        if (!triedLite) {
          triedLite = true;
          const lite = await pickLiteModel(key);
          if (lite && lite !== model) {
            model = lite;
            onStatus({ phase: 'fallback', model });
            continue;
          }
        }
      }
      throw err;
    }
  }

  onStatus({ phase: 'checking' });
  const last = attempts[attempts.length - 1];
  const done = { attempts, model, status: last.status, elapsedMs: Date.now() - started, lastAttemptMs: last.ms, usedLite: isLite(model) };
  const text = cleanJSON(state.text);
  if (!text) {
    const why = state.finishReason && state.finishReason !== 'STOP' ? ` (причина: ${state.finishReason})` : '';
    throw new GeminiError(`AI не вернул ответ${why}. Попробуйте ещё раз или другой файл.`, { ...done, kind: 'format' });
  }
  try {
    return { data: JSON.parse(text), info: done };
  } catch {
    let why = '';
    if (state.finishReason === 'MAX_TOKENS') why = ' Ответ оборвался: он оказался слишком длинным.';
    else if (!state.finishReason) {
      last.source = 'cut';
      throw new GeminiError('Соединение оборвалось до конца ответа. Попробуйте ещё раз.', { ...done, kind: 'network' });
    }
    throw new GeminiError(`AI ответил в неверном формате.${why} Попробуйте ещё раз.`, { ...done, kind: 'format' });
  }
}

const SOURCE_TEXT = {
  ok: 'ответ получен полностью',
  'ok-nofinish': 'ответ получен (без отметки об окончании)',
  'ok-cut': 'поток оборвался, но ответ уже пришёл целиком',
  cut: 'поток оборвался до конца ответа',
  google: 'ошибка от Google (JSON)',
  'google-stream': 'ошибка от Google внутри потока (JSON)',
  http: 'ошибка НЕ от Google (ответ не JSON — прокси/сеть)',
  network: 'соединение оборвалось (ответа от Google нет)',
  timeout: `нет ответа за ${TIMEOUT_MS / 1000} сек`,
  canceled: 'отменено',
};

// Текст для кнопки «Подробности» (без ключа)
export function errorDetails(err) {
  const lines = [];
  lines.push(`Тип: ${err.kind || 'other'}`);
  if (err.model) lines.push(`Модель: ${err.model}`);
  if (err.status) lines.push(`Код ответа: ${err.status}`);
  const att = err.attempts || [];
  if (att.length) {
    lines.push(`Попыток (запросов к Google): ${att.length}`);
    att.forEach((a, i) => {
      lines.push(`  ${i + 1}) ${a.model}${a.safe ? ' (простой запрос)' : ''} — код ${a.status ?? 'нет'}, `
        + `${SOURCE_TEXT[a.source] || a.source || '?'}, ${(a.ms / 1000).toFixed(1)} сек`
        + `${a.finishReason ? `, окончание ${a.finishReason}` : ''}`);
    });
  }
  if (err.elapsedMs != null) lines.push(`Ожидание всего: ${Math.round(err.elapsedMs / 1000)} сек`);
  const lastA = att[att.length - 1];
  if (lastA?.usage) {
    const u = lastA.usage;
    lines.push(`Токены: вход ${u.promptTokenCount ?? '?'}, ответ ${u.candidatesTokenCount ?? '?'}, размышления ${u.thoughtsTokenCount ?? 0}`);
  }
  const detail = err.detail || lastA?.detail;
  if (detail) lines.push(`Сообщение: ${detail}`);
  const snippet = lastA?.snippet || err.snippet;
  if (snippet) lines.push(`Начало ответа:\n${snippet}`);
  if (!att.length && !err.status) lines.push(`Сообщение: ${err.message}`);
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
