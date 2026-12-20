// Связь с Google Gemini.
// Ключ берётся из настроек на устройстве и отправляется только в Google (в заголовке, не в адресе).
//
// Запрос — обычный generateContent (как до 15.12, когда импорт работал): без потока
// и без ограничения длины ответа (maxOutputTokens). Размышления модели ограничиваются
// параметром thinkingConfig.thinkingLevel (см. thinkingFor ниже).

import * as db from './db.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_MODEL = 'gemini-flash-latest';
const MAX_IMAGE_SIDE = 2400;              // большие фото уменьшаем, чтобы запрос был быстрее
const MAX_PDF_BYTES = 15 * 1024 * 1024;
export const TIMEOUT_MS = 180 * 1000;     // сколько ждём одну попытку
const RETRY_PAUSE_MS = 3000;              // пауза перед единственным повтором при 503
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

// Проверка ключа: возвращает название модели или выбрасывает понятную ошибку
// (запрашивает только список моделей — запрос к модели не тратится)
export const testKey = async (key) => {
  await db.removeSetting('geminiLiteModel'); // настройки от версии 15.12 больше не нужны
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

// { main: запросы к основной модели, lite: к облегчённой (было до 20.12), limit, reset: '10:00' }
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

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('', 'AbortError')); }, { once: true });
});

// Размер картинок/файлов в запросе, КБ (base64 → байты)
function inlineKB(parts) {
  let bytes = 0;
  for (const p of parts) {
    const d = p.inline_data?.data || p.inlineData?.data;
    if (d) bytes += Math.floor((d.length * 3) / 4);
  }
  return Math.round(bytes / 1024);
}

// Одна попытка = один запрос generateContent. Возвращает JSON ответа Google или бросает GeminiError.
// В rec записывается, чем закончилась попытка (для «Подробностей»).
async function attempt(model, key, body, signal, onStatus, rec) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, TIMEOUT_MS);
  const onUserAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onUserAbort, { once: true });
  // Ответ приходит целиком в конце, поэтому этап «AI читает…» показываем через пару секунд
  const thinkTimer = setTimeout(() => onStatus({ phase: 'thinking' }), 1500);
  const started = Date.now();
  const broken = (e) => {
    if (signal?.aborted) { rec.source = 'canceled'; return new GeminiError('Отменено.', { kind: 'canceled' }); }
    if (timedOut) {
      rec.source = 'timeout';
      return new GeminiError(`AI отвечает слишком долго (больше ${TIMEOUT_MS / 1000} секунд). Попробуйте ещё раз позже.`,
        { kind: 'timeout' });
    }
    rec.source = rec.status ? 'cut' : 'network';
    rec.detail = String(e?.message || e || '');
    return new GeminiError('Соединение с Google оборвалось. Проверьте интернет и не сворачивайте приложение, пока AI отвечает.',
      { kind: 'network', detail: rec.detail });
  };
  try {
    onStatus({ phase: 'sending', model });
    await countRequest(model);
    let res;
    let raw;
    try {
      res = await fetch(`${BASE}/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      rec.status = res.status;
      raw = await res.text();
    } catch (e) {
      throw broken(e);
    }
    rec.snippet = raw.slice(0, 400);
    if (!res.ok) {
      const msg = errorMessage(raw);
      rec.source = msg ? 'google' : 'http';
      rec.detail = msg;
      const [kind, text] = httpError(res.status, msg, raw);
      throw new GeminiError(text, { kind, status: res.status, detail: msg });
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      rec.source = 'http';
      throw new GeminiError('Пришёл ответ не от Google (не JSON). Проверьте интернет и попробуйте ещё раз.', { kind: 'network' });
    }
    const cand = data.candidates?.[0];
    rec.finishReason = cand?.finishReason || data.promptFeedback?.blockReason || '';
    rec.usage = data.usageMetadata || null;
    rec.text = (cand?.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    rec.snippet = rec.text ? rec.text.slice(0, 400) : rec.snippet;
    rec.source = 'ok';
    return data;
  } finally {
    clearTimeout(timer);
    clearTimeout(thinkTimer);
    signal?.removeEventListener('abort', onUserAbort);
    rec.ms = Date.now() - started;
  }
}

// Запрос с повторами: при 404 — заново выбрать модель, при 503 (и других 5xx) — 1 повтор через 3 сек.
// Возвращает { rec, attempts, model, elapsedMs }.
async function request(key, body, { signal, onStatus = () => {}, kb = 0 } = {}) {
  const started = Date.now();
  const attempts = [];
  let model = await pickModel(key);
  let retried = false;
  let repicked = false;
  for (;;) {
    const rec = { model, status: null, source: '', ms: 0, kb };
    attempts.push(rec);
    try {
      const b = typeof body === 'function' ? body(model) : body;
      rec.thinking = b.generationConfig?.thinkingConfig || null;
      await attempt(model, key, b, signal, onStatus, rec);
      return { rec, attempts, model, elapsedMs: Date.now() - started };
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      Object.assign(err, { attempts, model, elapsedMs: Date.now() - started });
      if (err.kind === 'canceled') throw err;
      if (err.status === 404 && !repicked) { // модель устарела — выбираем заново
        repicked = true;
        model = await pickModel(key, true);
        continue;
      }
      if (err.status >= 500 && !retried) {
        retried = true;
        onStatus({ phase: 'retry', attempt: 1, of: 1, waitMs: RETRY_PAUSE_MS });
        try { await sleep(RETRY_PAUSE_MS, signal); } catch { throw new GeminiError('Отменено.', { kind: 'canceled', attempts }); }
        continue;
      }
      throw err;
    }
  }
}

// Насколько много модели «размышлять» перед ответом (меньше — быстрее).
// По документации Gemini API (generationConfig.thinkingConfig.thinkingLevel):
//   gemini-3.x-flash — уровни LOW, MEDIUM, HIGH (MINIMAL у gemini-3.8-flash НЕТ — даёт ошибку 400);
//   у 3.8-flash по умолчанию MEDIUM. Модели 2.5 вместо уровня понимают только thinkingBudget (токены).
// level: 'LOW' | 'MEDIUM' | 'HIGH'
const BUDGET_2_5 = { LOW: 1024, MEDIUM: 4096, HIGH: 8192 };
export function thinkingFor(model, level) {
  if (!level) return null;
  const v = modelVersion(model);
  if (v && v < 3) return v >= 2.5 ? { thinkingBudget: BUDGET_2_5[level] } : null;
  return { thinkingLevel: level };
}

const cleanJSON = (t) => t.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');

// Отправить запрос и получить ответ в виде JSON по заданной схеме.
// Тело запроса — как до 15.12: contents + generationConfig { responseMimeType, responseSchema },
// плюс thinkingConfig, если задан уровень размышлений (БЕЗ maxOutputTokens: размышления считаются в его
// лимит, и 15.12 из-за этого ответ оставался пустым).
// options: { thinking ('LOW' | 'MEDIUM'), signal (отмена), onStatus({ phase, ... }) }
// phase: sending → thinking; retry (повтор после 503); checking
export async function generateJSON(parts, schema, { thinking, signal, onStatus = () => {} } = {}) {
  const key = await getApiKey();
  if (!key) throw new GeminiError('Сначала добавьте ключ Gemini в Настройках.', { kind: 'nokey' });
  const makeBody = (model, withThinking = true) => {
    const generationConfig = { responseMimeType: 'application/json', responseSchema: schema };
    const t = withThinking ? thinkingFor(model, thinking) : null;
    if (t) generationConfig.thinkingConfig = t;
    return { contents: [{ role: 'user', parts }], generationConfig };
  };
  let r;
  try {
    r = await request(key, makeBody, { signal, onStatus, kb: inlineKB(parts) });
  } catch (err) {
    // Если новая модель не примет настройку размышлений (400 про thinking) — один запрос без неё
    if (!(err instanceof GeminiError) || err.status !== 400 || !thinking || !/think/i.test(err.detail || '')) throw err;
    console.warn('Gemini: thinkingConfig не принят, повтор без него', err.detail);
    r = await request(key, (m) => makeBody(m, false), { signal, onStatus, kb: inlineKB(parts) });
    r.attempts = [...err.attempts, ...r.attempts];
  }
  onStatus({ phase: 'checking' });
  const { rec } = r;
  const done = { attempts: r.attempts, model: r.model, status: rec.status, elapsedMs: r.elapsedMs, lastAttemptMs: rec.ms };
  console.info('Gemini:', rec.status, rec.finishReason, rec.usage, `${rec.kb} КБ`);
  const text = cleanJSON(rec.text || '');
  if (!text) {
    rec.source = 'empty';
    const why = rec.finishReason && rec.finishReason !== 'STOP' ? ` (причина: ${rec.finishReason})` : '';
    throw new GeminiError(`AI не вернул ответ${why}. Попробуйте ещё раз или другой файл.`, { ...done, kind: 'format' });
  }
  try {
    return { data: JSON.parse(text), info: done };
  } catch {
    rec.source = 'badjson';
    const why = rec.finishReason === 'MAX_TOKENS' ? ' Ответ оборвался: он оказался слишком длинным.' : '';
    throw new GeminiError(`AI ответил в неверном формате.${why} Попробуйте ещё раз.`, { ...done, kind: 'format' });
  }
}

// Проверка связи: короткий текстовый запрос «ответь OK» (тратит 1 запрос из дневного лимита).
// Возвращает { ok, text, details }; не бросает ошибок, кроме отсутствия ключа.
export async function pingGemini() {
  const key = await getApiKey();
  if (!key) throw new GeminiError('Сначала добавьте ключ Gemini в Настройках.', { kind: 'nokey' });
  const body = { contents: [{ role: 'user', parts: [{ text: 'Reply with exactly one word: OK' }] }] };
  try {
    const r = await request(key, body);
    const info = { kind: 'ping', attempts: r.attempts, model: r.model, status: r.rec.status, elapsedMs: r.elapsedMs };
    return { ok: !!r.rec.text.trim(), text: r.rec.text.trim(), details: errorDetails(info) };
  } catch (err) {
    if (!(err instanceof GeminiError)) throw err;
    return { ok: false, text: '', message: err.message, details: errorDetails(err) };
  }
}

const SOURCE_TEXT = {
  ok: 'ответ получен',
  empty: 'ответ получен, но в нём нет текста',
  badjson: 'ответ получен, но это не JSON',
  cut: 'соединение оборвалось во время ответа',
  google: 'ошибка от Google (JSON)',
  http: 'ответ НЕ от Google (не JSON — прокси/сеть)',
  network: 'соединение оборвалось (ответа от Google нет)',
  timeout: `нет ответа за ${TIMEOUT_MS / 1000} сек`,
  canceled: 'отменено',
};

// Текст для кнопки «Подробности» (ключа здесь нет и быть не может)
export function errorDetails(err) {
  const lines = [];
  lines.push(`Тип: ${err.kind || 'other'}`);
  if (err.model) lines.push(`Модель: ${err.model}`);
  if (err.status) lines.push(`Код ответа: ${err.status}`);
  const att = err.attempts || [];
  if (att.length) {
    lines.push(`Попыток (запросов к Google): ${att.length}`);
    att.forEach((a, i) => {
      lines.push(`  ${i + 1}) ${a.model} — код ${a.status ?? 'нет'}, `
        + `${SOURCE_TEXT[a.source] || a.source || '?'}, ${(a.ms / 1000).toFixed(1)} сек`);
    });
  }
  if (err.elapsedMs != null) lines.push(`Ожидание всего: ${Math.round(err.elapsedMs / 1000)} сек`);
  const lastA = att[att.length - 1];
  if (lastA) {
    lines.push(`Отправлено картинок/файлов: ${lastA.kb ? `${lastA.kb} КБ` : 'нет'}`);
    const t = lastA.thinking;
    lines.push(`Размышления: ${t ? Object.entries(t).map(([k, v]) => `${k} ${v}`).join(', ') : 'по умолчанию модели'}`);
    lines.push(`finishReason: ${lastA.finishReason || 'нет'}`);
    const u = lastA.usage;
    if (u) {
      lines.push(`Токены (usageMetadata): вход ${u.promptTokenCount ?? '?'}, ответ ${u.candidatesTokenCount ?? 0}, `
        + `размышления ${u.thoughtsTokenCount ?? 0}, всего ${u.totalTokenCount ?? '?'}`);
      const mod = (u.promptTokensDetails || []).map((d) => `${d.modality} ${d.tokenCount}`).join(', ');
      if (mod) lines.push(`  вход по видам: ${mod}`);
    } else {
      lines.push('Токены (usageMetadata): Google их не прислал');
    }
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
    return { inline_data: { mime_type: 'application/pdf', data: await readAsBase64(file) } };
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
    const data = canvas.toDataURL('image/jpeg', 0.92).split(',')[1] || '';
    // Пустой холст (например, iPhone не смог нарисовать картинку) — не отправляем «пустышку»
    if (data.length < 2000) throw new GeminiError('Не удалось подготовить картинку. Попробуйте другой скриншот.', { kind: 'other' });
    return { inline_data: { mime_type: 'image/jpeg', data } };
  } finally {
    URL.revokeObjectURL(url);
  }
}
