const loopbackHostnames = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

function providerPreset(id, name, group, baseUrl, reasoningProtocol, placeholderModel, options = {}) {
  const local = group === 'local';
  const hostnames = local ? loopbackHostnames : Object.freeze([new URL(baseUrl).hostname]);
  return Object.freeze({ id, name, group, protocol: 'openai-compatible', baseUrl, hostnames,
    reasoningProtocol, requiresKey: !local, supportsModelList: true, placeholderModel, ...options });
}

const mandatorySplitReasoning = { reasoningSplit: true, noDisableReasoning: true };

export const MODEL_PROVIDER_PRESETS = Object.freeze([
  providerPreset('deepseek', 'DeepSeek 官方', 'china', 'https://api.deepseek.com', 'thinking-object', 'deepseek-flash'),
  providerPreset('dashscope-cn', '阿里百炼 · 国内', 'china', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'enable-thinking', 'qwen-plus-latest'),
  providerPreset('volcengine-ark', '火山方舟 · 豆包', 'china', 'https://ark.cn-beijing.volces.com/api/v3', 'thinking-object', 'doubao-seed-2-1-pro-260915'),
  providerPreset('bigmodel-cn', '智谱 BigModel · 国内', 'china', 'https://open.bigmodel.cn/api/paas/v4', 'thinking-object', 'GLM-5.3-Flash'),
  providerPreset('siliconflow-cn', '硅基流动 · 国内', 'china', 'https://api.siliconflow.cn/v1', 'enable-thinking', 'Qwen/Qwen3.6-35B-A3B'),
  providerPreset('moonshot-cn', '月之暗面 Kimi · 国内', 'china', 'https://api.moonshot.cn/v1', 'thinking-object', 'kimi-k2.6'),
  providerPreset('minimax-cn', 'MiniMax · 国内', 'china', 'https://api.minimaxi.com/v1', 'reasoning-effort', 'MiniMax-M2.7', mandatorySplitReasoning),
  providerPreset('openrouter', 'OpenRouter', 'global', 'https://openrouter.ai/api/v1', 'openrouter', 'deepseek/deepseek-v4.1-flash'),
  providerPreset('openai', 'OpenAI 官方', 'global', 'https://api.openai.com/v1', 'reasoning-effort', 'gpt-5.4-mini'),
  providerPreset('anthropic', 'Anthropic Claude', 'global', 'https://api.anthropic.com/v1', 'anthropic', 'claude-sonnet-4-6', { protocol: 'anthropic' }),
  providerPreset('gemini', 'Google Gemini', 'global', 'https://generativelanguage.googleapis.com/v1beta/openai', 'reasoning-effort', 'gemini-3.8-flash'),
  providerPreset('xai', 'xAI Grok', 'global', 'https://api.x.ai/v1', 'reasoning-effort', 'grok-4.7', { noDisableReasoning: true }),
  providerPreset('dashscope-intl', '阿里百炼 · 国际', 'global', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'enable-thinking', 'qwen-plus-latest'),
  providerPreset('z-ai', '智谱 Z.ai · 国际', 'global', 'https://api.z.ai/api/paas/v4', 'thinking-object', 'GLM-5.3-Flash'),
  providerPreset('siliconflow-intl', '硅基流动 · 国际', 'global', 'https://api.siliconflow.com/v1', 'enable-thinking', 'Qwen/Qwen3.6-35B-A3B'),
  providerPreset('moonshot-intl', 'Moonshot Kimi · 国际', 'global', 'https://api.moonshot.ai/v1', 'thinking-object', 'kimi-k2.6'),
  providerPreset('minimax-intl', 'MiniMax · 国际', 'global', 'https://api.minimax.io/v1', 'reasoning-effort', 'MiniMax-M2.7', mandatorySplitReasoning),
  providerPreset('ollama', 'Ollama 本地', 'local', 'http://localhost:11434/v1', 'reasoning-effort', 'qwen3:8b'),
  providerPreset('lmstudio', 'LM Studio 本地', 'local', 'http://localhost:1234/v1', 'chat-template-kwargs', 'qwen/qwen3-8b'),
  providerPreset('vllm', 'vLLM / 本地服务', 'local', 'http://localhost:8000/v1', 'chat-template-kwargs', 'Qwen/Qwen3-8B'),
]);

function parseHttpUrl(value) {
  const url = URL.parse(value ?? '');
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
}

export function normalizeBaseUrl(raw) {
  const value = String(raw ?? '').trim();
  const url = parseHttpUrl(value);
  if (!url) return value;
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models|messages)$/, '').replace(/\/+$/, '');
  return `${url.origin}${path}${url.search}${url.hash}`;
}

function loopbackHostname(hostname) {
  return loopbackHostnames.includes(hostname) || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

export function isLocalBaseUrl(baseUrl) {
  return loopbackHostname(parseHttpUrl(baseUrl)?.hostname.replace(/\.$/, ''));
}

export function inferPresetByBaseUrl(baseUrl) {
  const url = parseHttpUrl(baseUrl);
  if (!url) return undefined;
  const hostname = url.hostname.replace(/\.$/, '');
  if (loopbackHostname(hostname)) {
    return MODEL_PROVIDER_PRESETS.find(preset => preset.group === 'local' && new URL(preset.baseUrl).port === url.port);
  }
  return MODEL_PROVIDER_PRESETS.find(preset => preset.group !== 'local' && preset.hostnames.includes(hostname));
}

export const MODEL_CONNECTION_PROTOCOLS = Object.freeze(['openai-compatible', 'anthropic']);

export function resolveConnectionProtocol(connection = {}) {
  if (MODEL_CONNECTION_PROTOCOLS.includes(connection.protocol)) return connection.protocol;
  return inferPresetByBaseUrl(connection.baseUrl)?.protocol ?? 'openai-compatible';
}
