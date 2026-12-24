'use strict';

const crypto = require('crypto');

/** Один стабильный id сессии для всех запросов к OpenCode. */
const OPENCODE_SESSION_ID = crypto.randomUUID();

function trimUrl(value) {
  return String(value || '')
    .trim()
    .replace(/\/+$/, '');
}

function resolveModelBaseUrl(baseUrl, accountId) {
  return trimUrl(String(baseUrl || '').replace('{accountId}', String(accountId || '').trim()));
}

function modelIdOf(item) {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';

  const value =
    item.id ||
    item.name ||
    item.model ||
    item.slug ||
    (typeof item.model_name === 'string' ? item.model_name : '');

  return typeof value === 'string' ? value.trim() : '';
}

function sortModels(models) {
  return [...new Set(models.map((item) => String(item || '').trim()).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b)
  );
}

/**
 * Разбирает ответ OpenAI-совместимого /models или локального сервера.
 * Поддерживаются массивы, { data }, { models }, { result }, { items }.
 */
function parseModelList(payload) {
  let list = [];

  if (Array.isArray(payload)) {
    list = payload;
  } else if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.data)) list = payload.data;
    else if (payload.data && Array.isArray(payload.data.data)) list = payload.data.data;
    else if (payload.data && Array.isArray(payload.data.models)) list = payload.data.models;
    else if (Array.isArray(payload.models)) list = payload.models;
    else if (payload.models && Array.isArray(payload.models.data)) list = payload.models.data;
    else if (Array.isArray(payload.result)) list = payload.result;
    else if (Array.isArray(payload.items)) list = payload.items;
  }

  return sortModels(list.map(modelIdOf));
}

/**
 * Cloudflare Workers AI: /ai/models/search отдаёт все модели каталога.
 * Оставляем текстовые (чат) модели, если API сообщает задачу.
 */
function parseCloudflareModels(payload) {
  const list = Array.isArray(payload?.result)
    ? payload.result
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload)
          ? payload
          : [];

  const withTask = list.some((item) => item && item.task);
  const textModels = withTask
    ? list.filter((item) => {
        const task = item?.task;
        const text = typeof task === 'string' ? task : `${task?.id || ''} ${task?.name || ''}`;
        return /text.?generation/i.test(text);
      })
    : list;

  const models = textModels.map((item) => {
    const id = modelIdOf(item);
    if (!id) return '';
    // В каталоге Cloudflare имя может прийти без @ — в запросах нужен @cf/...
    if (!id.startsWith('@') && /^[a-z0-9-]+\//i.test(id)) return `@${id}`;
    return id;
  });

  return sortModels(models);
}

function requestHeaders(providerId, baseUrl, apiKey) {
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  if (providerId === 'opencode' || /opencode\.ai/i.test(baseUrl)) {
    headers['User-Agent'] = 'Pomogator/0.1.0 (overlay assistant)';
    headers['x-opencode-session'] = OPENCODE_SESSION_ID;
  }

  return headers;
}

function errorDetail(json, text) {
  if (json && typeof json === 'object') {
    const value =
      json.error?.message ||
      json.errors?.[0]?.message ||
      (typeof json.error === 'string' ? json.error : '') ||
      json.message ||
      '';
    if (value) return String(value).replace(/\s+/g, ' ').trim().slice(0, 180);
  }

  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw || /^<!doctype|^<html/i.test(raw)) return '';
  return raw.slice(0, 180);
}

function responseError(response, json, text) {
  const detail = errorDetail(json, text);
  return detail ? `HTTP ${response.status} — ${detail}` : `HTTP ${response.status}`;
}

async function readJson(response) {
  const text = await response.text().catch(() => '');
  if (!text) return { json: null, text: '' };

  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
}

function cloudflareAccountFrom(baseUrl, accountId) {
  const explicit = String(accountId || '').trim();
  if (explicit) return explicit;

  const match = String(baseUrl || '').match(/\/accounts\/([^/]+)\//i);
  return match ? decodeURIComponent(match[1]) : '';
}

async function fetchCloudflareModels({ baseUrl, accountId, apiKey, fetchImpl, timeoutMs }) {
  const account = cloudflareAccountFrom(baseUrl, accountId);
  if (!account) return { ok: false, error: 'Не указан Account ID для Cloudflare' };

  const headers = requestHeaders('cloudflare', baseUrl, apiKey);
  const models = [];
  let lastError = '';

  // У каталога Cloudflare есть постраничный поиск моделей.
  for (let page = 1; page <= 10; page += 1) {
    const url =
      `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}` +
      `/ai/models/search?per_page=100&page=${page}`;

    let response;
    try {
      response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось подключиться к Cloudflare' };
    }

    const { json, text } = await readJson(response);
    if (!response.ok) {
      lastError = responseError(response, json, text);
      break;
    }

    const list = Array.isArray(json?.result) ? json.result : [];
    const parsed = parseCloudflareModels({ result: list });
    models.push(...parsed);

    const totalPages = Number(json?.result_info?.total_pages) || 1;
    if (page >= totalPages || list.length === 0) break;
  }

  const result = sortModels(models);
  if (result.length) return { ok: true, models: result };
  return { ok: false, error: lastError || 'Cloudflare не вернул список моделей' };
}

/**
 * Получает список моделей у провайдера по адресу и ключу.
 * Для Cloudflare, если OpenAI-совместимый /models недоступен, пробует каталог.
 */
async function listProviderModels({
  providerId = 'custom',
  baseUrl = '',
  accountId = '',
  apiKey = '',
  fetchImpl = fetch,
  timeoutMs = 15000,
} = {}) {
  const resolvedBase = resolveModelBaseUrl(baseUrl, accountId);
  if (!resolvedBase) return { ok: false, error: 'Не указан адрес API' };

  const headers = requestHeaders(providerId, resolvedBase, String(apiKey || '').trim());
  let primaryError = '';

  try {
    const response = await fetchImpl(`${resolvedBase}/models`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const { json, text } = await readJson(response);

    if (response.ok) {
      const models = parseModelList(json);
      if (models.length) return { ok: true, models };
      primaryError = 'Сервер вернул пустой список моделей';
    } else {
      primaryError = responseError(response, json, text);
    }
  } catch (err) {
    primaryError = err.message || 'Не удалось подключиться к серверу';
  }

  if (providerId === 'cloudflare') {
    const fallback = await fetchCloudflareModels({
      baseUrl: resolvedBase,
      accountId,
      apiKey,
      fetchImpl,
      timeoutMs,
    });
    if (fallback.ok) return fallback;
    return { ok: false, error: fallback.error || primaryError };
  }

  return { ok: false, error: primaryError };
}

module.exports = {
  listProviderModels,
  parseModelList,
  parseCloudflareModels,
  resolveModelBaseUrl,
};
