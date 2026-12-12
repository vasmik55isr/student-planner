// Связь с Google Gemini.
// Ключ берётся из настроек на устройстве и отправляется только в Google.

import * as db from './db.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const FALLBACK_MODEL = 'gemini-flash-latest';
const MAX_IMAGE_SIDE = 2400;              // большие фото уменьшаем, чтобы запрос был быстрее
const MAX_PDF_BYTES = 15 * 1024 * 1024;

export class GeminiError extends Error {}

export const getApiKey = async () => (await db.getSetting('geminiKey')) || '';

function friendly(status, msg) {
  if (status === 400 && /api key/i.test(msg)) return 'Ключ Gemini не подходит. Проверьте его в Настройках.';
  if (status === 401 || status === 403) return 'Ключ Gemini не подходит или у него нет доступа. Проверьте его в Настройках.';
  if (status === 429) return 'Слишком много запросов или закончился бесплатный лимит Gemini. Подождите минуту и попробуйте снова.';
  if (status >= 500) return 'Сервер Gemini сейчас не отвечает. Попробуйте чуть позже.';
  return `Ошибка Gemini (${status}). ${msg}`;
}

async function call(path, key, options = {}) {
  let res;
  try {
    res = await fetch(`${BASE}/${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    });
  } catch {
    throw new GeminiError('Нет связи с Gemini. Проверьте интернет.');
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).error?.message || ''; } catch { /* пустой ответ */ }
    const err = new GeminiError(friendly(res.status, msg));
    err.status = res.status;
    throw err;
  }
  return res.json();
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
  const version = (n) => parseFloat((n.match(/^gemini-(\d+(?:\.\d+)?)-flash/) || [])[1]) || 0;
  const newestFirst = (a, b) => version(b) - version(a);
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
export const testKey = (key) => pickModel(key, true);

// Отправить запрос и получить ответ в виде JSON по заданной схеме
export async function generateJSON(parts, schema) {
  const key = await getApiKey();
  if (!key) throw new GeminiError('Сначала добавьте ключ Gemini в Настройках.');
  const body = JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 },
  });
  const send = (model) => call(`models/${model}:generateContent`, key, { method: 'POST', body });

  let data;
  try {
    data = await send(await pickModel(key));
  } catch (err) {
    if (err.status !== 404) throw err;
    data = await send(await pickModel(key, true)); // модель устарела — выбираем заново
  }

  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new GeminiError('Gemini не вернул ответ. Попробуйте другую картинку.');
  try {
    return JSON.parse(text);
  } catch {
    throw new GeminiError('Gemini вернул непонятный ответ. Попробуйте ещё раз.');
  }
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(new GeminiError('Не удалось прочитать файл.'));
    r.readAsDataURL(file);
  });
}

// Подготовить картинку или PDF к отправке в Gemini
export async function fileToPart(file) {
  if (file.type === 'application/pdf') {
    if (file.size > MAX_PDF_BYTES) throw new GeminiError('PDF слишком большой (больше 15 МБ).');
    return { inlineData: { mimeType: 'application/pdf', data: await readAsBase64(file) } };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new GeminiError('Не удалось открыть картинку. Попробуйте другой файл.'));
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
