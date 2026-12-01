import { anthropicHeaders } from './anthropic-adapter.mjs';
import { fetchModel, validateModelTarget } from './model-network.mjs';
import { MODEL_CONNECTION_PROTOCOLS, normalizeBaseUrl, resolveConnectionProtocol } from './model-presets.mjs';

const failure = (message, code, category, statusCode) => ({
  ok: false, message, code, category, ...(statusCode !== undefined && { statusCode }),
});

function httpFailure(status) {
  if (status === 401 || status === 403) return failure('API 密钥无效或无权读取模型列表', 'MODEL_LIST_AUTH', 'authentication', status);
  if (status === 404) return failure('该接口未提供模型列表', 'MODEL_LIST_UNAVAILABLE', 'transport', status);
  if (status === 429) return failure('模型列表请求过于频繁，请稍后再试', 'MODEL_LIST_RATE_LIMIT', 'rate_limit', status);
  return failure(`读取模型列表失败（HTTP ${status}）`, 'MODEL_LIST_HTTP_ERROR', 'transport', status);
}

function requestFailure(error, signal) {
  const reason = signal?.aborted ? signal.reason : error;
  const timeoutCodes = ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];
  if (reason?.name === 'TimeoutError' || timeoutCodes.includes(error?.cause?.code ?? error?.code)) {
    return failure('获取模型列表时连接超时，请重试', 'MODEL_LIST_TIMEOUT', 'timeout');
  }
  if (signal?.aborted || reason?.name === 'AbortError') return failure('已取消获取模型列表', 'MODEL_LIST_CANCELLED', 'cancelled');
  if (error instanceof SyntaxError) return failure('接口返回的模型列表格式无效', 'MODEL_LIST_INVALID_RESPONSE', 'response_structure');
  return failure('无法连接模型列表接口，请检查地址与网络设置', 'MODEL_LIST_NETWORK_ERROR', 'transport');
}

export function sameModelOrigin(baseUrl, savedBaseUrl) {
  try {
    return validateModelTarget(normalizeBaseUrl(baseUrl)).origin === validateModelTarget(normalizeBaseUrl(savedBaseUrl)).origin;
  } catch {
    return false;
  }
}

export async function listProviderModels({ baseUrl, apiKey, protocol, signal = AbortSignal.timeout(15_000) } = {}) {
  if (protocol !== undefined && !MODEL_CONNECTION_PROTOCOLS.includes(protocol)) {
    return failure('模型 API 协议不受支持', 'MODEL_LIST_INVALID_PROTOCOL', 'transport');
  }
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  let target;
  try {
    target = validateModelTarget(normalizedBaseUrl);
    target.pathname = `${target.pathname.replace(/\/+$/, '')}/models`;
    validateModelTarget(target, normalizedBaseUrl);
  } catch {
    return failure('模型 API 地址无效，请输入 HTTP 或 HTTPS 地址', 'MODEL_LIST_INVALID_URL', 'transport');
  }

  try {
    const key = apiKey?.trim();
    const native = resolveConnectionProtocol({ baseUrl: normalizedBaseUrl, protocol }) === 'anthropic';
    const headers = native ? anthropicHeaders(key) : key ? { Authorization: `Bearer ${key}` } : undefined;
    const models = new Set();
    const cursors = new Set([target.searchParams.get('after_id')]);
    const invalid = () => failure('接口返回的模型列表格式无效', 'MODEL_LIST_INVALID_RESPONSE', 'response_structure');
    while (true) {
      const response = await fetchModel(target.href, { method: 'GET', headers, signal });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return httpFailure(response.status);
      }
      const payload = await response.json();
      const entries = native ? payload?.data : [payload?.data, payload?.models, payload].find(Array.isArray);
      if (!Array.isArray(entries)) return invalid();
      for (const entry of entries) {
        const candidates = native ? [entry?.id] : typeof entry === 'string' ? [entry] : [entry?.id, entry?.name];
        const id = candidates.find(value => typeof value === 'string' && value.trim());
        if (id) models.add(id.trim());
      }
      if (!native || payload.has_more !== true) break;
      const cursor = payload.last_id;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return invalid();
      cursors.add(cursor);
      target.searchParams.delete('before_id');
      target.searchParams.set('after_id', cursor);
    }
    return { ok: true, models: [...models].sort((a, b) => a.localeCompare(b, 'en')), normalizedBaseUrl };
  } catch (error) {
    return requestFailure(error, signal);
  }
}

export async function listModelsForConnection({ baseUrl, apiKey, protocol } = {}, savedConnection, secrets) {
  const signal = AbortSignal.timeout(15_000);
  const target = baseUrl ?? savedConnection?.baseUrl;
  const sameOrigin = sameModelOrigin(target, savedConnection?.baseUrl);
  let key = apiKey;
  if (key === undefined && savedConnection?.keyCipher && sameOrigin &&
      (protocol === undefined || MODEL_CONNECTION_PROTOCOLS.includes(protocol))) {
    try {
      if (!secrets?.decrypt) throw new Error('No secret store');
      key = await secrets.decrypt(savedConnection.keyCipher);
    } catch {
      return failure('无法读取已保存的 API 密钥，请重新填写密钥', 'MODEL_LIST_KEY_UNAVAILABLE', 'authentication');
    }
  }
  return listProviderModels({ baseUrl: target, apiKey: key, protocol: protocol === undefined && sameOrigin ? savedConnection.protocol : protocol, signal });
}
