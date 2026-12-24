'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  listProviderModels,
  parseModelList,
  parseCloudflareModels,
} = require('../src/models');

function response(status, payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

test('список моделей разбирается из OpenAI и локальных форматов', () => {
  assert.deepEqual(
    parseModelList({ data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-b' }] }),
    ['model-a', 'model-b']
  );
  assert.deepEqual(parseModelList({ models: ['qwen', { name: 'llama' }] }), ['llama', 'qwen']);
  assert.deepEqual(parseModelList([{ id: 'x' }, 'y']), ['x', 'y']);
  assert.deepEqual(parseModelList({}), []);
});

test('каталог Cloudflare оставляет текстовые модели и ставит префикс @', () => {
  const models = parseCloudflareModels({
    result: [
      { name: '@cf/meta/llama', task: { id: 'text-generation', name: 'Text Generation' } },
      { name: '@cf/baai/bge', task: { id: 'text-embeddings', name: 'Text Embeddings' } },
      { name: 'cf/google/gemma', task: { id: 'text-generation', name: 'Text Generation' } },
    ],
  });

  assert.deepEqual(models, ['@cf/google/gemma', '@cf/meta/llama']);
});

test('listProviderModels запрашивает /models с ключом и заголовками OpenCode', async () => {
  const calls = [];

  const result = await listProviderModels({
    providerId: 'opencode',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1/',
    apiKey: 'secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { data: [{ id: 'glm-5.3-flash' }, { id: 'kimi-k3' }] });
    },
  });

  assert.deepEqual(result, { ok: true, models: ['glm-5.3-flash', 'kimi-k3'] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://opencode.ai/inference/go/openai/v1/models');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret');
  assert.ok(calls[0].options.headers['x-opencode-session']);
  assert.match(calls[0].options.headers['User-Agent'], /Pomogator/);
});

test('listProviderModels подставляет Account ID в адрес', async () => {
  let requested = '';

  const result = await listProviderModels({
    providerId: 'custom',
    baseUrl: 'https://api.example.test/accounts/{accountId}/v1',
    accountId: 'acc-123',
    apiKey: 'key',
    fetchImpl: async (url) => {
      requested = url;
      return response(200, { models: ['m1'] });
    },
  });

  assert.deepEqual(result, { ok: true, models: ['m1'] });
  assert.equal(requested, 'https://api.example.test/accounts/acc-123/v1/models');
});

test('Cloudflare при 404 на /models переходит к каталогу моделей', async () => {
  const urls = [];

  const result = await listProviderModels({
    providerId: 'cloudflare',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
    accountId: '0123456789abcdef0123456789abcdef',
    apiKey: 'cf-key',
    fetchImpl: async (url) => {
      urls.push(url);
      if (url.endsWith('/models')) return response(404, 'not found');

      return response(200, {
        result: [
          { name: '@cf/openai/gpt-oss-120b', task: { name: 'Text Generation' } },
          { name: '@cf/baai/bge-m3', task: { name: 'Text Embeddings' } },
        ],
        result_info: { page: 1, total_pages: 1 },
      });
    },
  });

  assert.deepEqual(result, { ok: true, models: ['@cf/openai/gpt-oss-120b'] });
  assert.equal(urls.length, 2);
  assert.match(urls[0], /accounts\/0123456789abcdef0123456789abcdef\/ai\/v1\/models$/);
  assert.match(urls[1], /\/ai\/models\/search\?per_page=100&page=1$/);
});

test('listProviderModels отдаёт понятную ошибку HTTP с сообщением сервера', async () => {
  const result = await listProviderModels({
    providerId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'bad',
    fetchImpl: async () =>
      response(401, { error: { message: 'Invalid API key' } }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'HTTP 401 — Invalid API key');
});
