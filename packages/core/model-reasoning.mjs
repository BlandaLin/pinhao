import { inferPresetByBaseUrl, resolveConnectionProtocol } from './model-presets.mjs';

export const REASONING_MODES = Object.freeze(['auto', 'enabled', 'disabled', 'minimal']);
export const REASONING_PROTOCOLS = Object.freeze(['auto', 'thinking-object', 'enable-thinking', 'reasoning-effort', 'openrouter', 'chat-template-kwargs', 'anthropic']);

export function reasoningPreference(connection = {}) {
  const reasoning = connection.reasoning ?? 'auto';
  const reasoningProtocol = connection.reasoningProtocol ?? 'auto';
  if (!REASONING_MODES.includes(reasoning)) throw new Error('模型推理请选择跟随模型默认、开启、关闭或最低推理');
  if (!REASONING_PROTOCOLS.includes(reasoningProtocol)) throw new Error('推理接口格式无效');
  return { ...(reasoning !== 'auto' && { reasoning }), ...(reasoningProtocol !== 'auto' && { reasoningProtocol }) };
}

export function modelConnectionIdentityFields(connection = {}) {
  const { reasoning, reasoningProtocol } = reasoningPreference(connection);
  const protocol = connection.protocol ?? (resolveConnectionProtocol(connection) === 'anthropic' ? 'anthropic' : undefined);
  return [...(reasoning ? [reasoning] : []), ...(reasoningProtocol ? [['reasoningProtocol', reasoningProtocol]] : []),
    ...(protocol ? [['protocol', protocol]] : [])];
}

export function resolveReasoningProtocol(connection = {}) {
  if (resolveConnectionProtocol(connection) === 'anthropic') return 'anthropic';
  const protocol = connection.reasoningProtocol;
  if (protocol !== 'auto' && REASONING_PROTOCOLS.includes(protocol)) return protocol;
  const preset = inferPresetByBaseUrl(connection.baseUrl);
  return preset?.protocol === 'openai-compatible' ? preset.reasoningProtocol : undefined;
}

export function applyModelReasoning(body, connection = {}, { fallback, maxTokens = body.max_tokens ?? body.max_completion_tokens } = {}) {
  const { reasoning } = reasoningPreference(connection);
  const preset = resolveConnectionProtocol(connection) === 'anthropic' ? undefined : inferPresetByBaseUrl(connection.baseUrl);
  if (preset?.reasoningSplit && body.reasoning_split === undefined) body = { ...body, reasoning_split: true };
  if (!reasoning) return body;

  const protocol = resolveReasoningProtocol(connection);
  if (!protocol) throw Object.assign(new Error('此接口尚未识别推理协议，请在设置中为该自定义接口选择“推理接口格式”，或将“模型推理”设为“跟随模型默认”。'),
    { code: 'MODEL_REASONING_UNSUPPORTED' });
  if (fallback === 'omit') return body;

  const low = fallback === 'low' || (reasoning === 'disabled' && preset?.noDisableReasoning);
  const minimal = reasoning === 'minimal';
  const enabled = reasoning === 'enabled';
  switch (protocol) {
    case 'anthropic': {
      if (fallback === 'legacy-enabled') {
        const budget = Math.min(4096, Math.max(1024, Math.floor((maxTokens ?? 4096) / 2)));
        return { ...body, thinking: { type: 'enabled', budget_tokens: budget } };
      }
      if (reasoning === 'disabled' && !low) return { ...body, thinking: { type: 'disabled' } };
      return { ...body, thinking: { type: 'adaptive' }, output_config: { effort: low || minimal ? 'low' : 'high' } };
    }
    case 'openrouter':
      return { ...body, reasoning: low || minimal ? { effort: low ? 'low' : 'minimal' } : { enabled } };
    case 'thinking-object':
      return low || minimal ? { ...body, thinking: { type: 'enabled' }, reasoning_effort: 'low' }
        : { ...body, thinking: { type: reasoning } };
    case 'enable-thinking':
      return low || minimal ? { ...body, enable_thinking: true, thinking_budget: 1024 } : { ...body, enable_thinking: enabled };
    case 'reasoning-effort':
      return { ...body, reasoning_effort: low ? 'low' : ({ disabled: 'none', minimal: 'minimal', enabled: 'medium' })[reasoning] };
    case 'chat-template-kwargs':
      return low ? body : { ...body, chat_template_kwargs: { ...body.chat_template_kwargs, enable_thinking: enabled } };
  }
}

const fieldName = String.raw`(?:thinking|enable_thinking|thinking_budget|reasoning[_ ]effort|reasoning|chat_template_kwargs|output_config|budget_tokens)(?:\.[a-z_]+)*`;
const fieldToken = String.raw`['"\x60]?\b${fieldName}\b['"\x60]?`;
const fieldLabel = '(?:parameter|field|argument|property)';
const refusal = String.raw`(?:unsupported|unknown|unrecognized|unexpected|invalid|not\s+(?:supported|allowed|accepted|permitted|recognized|implemented))`;
const rejectedSetting = new RegExp(String.raw`^(?:${fieldName})$`, 'i');
const rejectedValue = String.raw`['"\x60](?:none|disabled|minimal|adaptive)['"\x60]`;
const parameterMessages = [
  new RegExp(String.raw`\b${refusal}\s+(?:(?:request|keyword)\s+)?${fieldLabel}s?(?:\s+(?:supplied|named))?\s*[:=]?\s*${fieldToken}`, 'i'),
  new RegExp(String.raw`\b${refusal}\s+${fieldToken}(?=\s*(?:[:=.!;]|$))`, 'i'),
  new RegExp(String.raw`\b${refusal}\s+(?:parameter\s+)?value\s+(?:of|for)\s+(?:(?:the\s+)?${fieldLabel}\s+)?${fieldToken}`, 'i'),
  new RegExp(String.raw`${fieldToken}\s*(?::\s*)?(?:(?:${fieldLabel}|value)\s+)?(?:(?:is|are)\s+)?(?:${refusal}\b|must\s+be\b|should\s+be\b)`, 'i'),
  new RegExp(String.raw`\b(?:does\s+not|doesn't|cannot)\s+support\s+(?:the\s+)?${fieldToken}(?=\s*(?:[.!;:]|$)|\s+${fieldLabel}\b)`, 'i'),
  new RegExp(String.raw`\b(?:(?:does\s+not|doesn't)\s+support\s+disabling|cannot\s+disable)\s+${fieldToken}(?=\s*(?:[.!;]|$))`, 'i'),
  new RegExp(String.raw`\b${refusal}\s+(?:parameter\s+)?value\s*[:=]?\s*${rejectedValue}(?:\s+for\s+${fieldToken}|(?=\s*(?:[.!;]|$)))`, 'i'),
  new RegExp(String.raw`${rejectedValue}\s+(?:(?:is|are)\s+)?${refusal}(?=\s*(?:[.!;]|$)|\s+for\s+(?:this|the)\s+model\b)`, 'i'),
  new RegExp(String.raw`\badaptive thinking\s+(?:is\s+)?${refusal}\b|\bthinking\s+(?:cannot|can't)\s+be\s+disabled\b`, 'i'),
  new RegExp(String.raw`${fieldToken}\s*:\s*(?:extra inputs are not permitted|input should be|input tag.+does not match)\b`, 'i'),
  new RegExp(String.raw`${fieldToken}\s+['"\x60][\w-]+['"\x60]\s+is\s+${refusal}\b`, 'i'),
  /\bto turn thinking off on this model, send .+ instead of \{"type":\s*"disabled"\}/i,
];
const nonParameterFailure = /\b(?:auth(?:entication|orization)?(?:[_ ](?:error|failed|required))?|unauthori[sz]ed|permission[_ ](?:denied|error)|invalid[_ ](?:api[_ ]key|token)|incorrect[_ ]api[_ ]key|rate[_ ]limit(?:[_ ](?:exceeded|error))?|too many requests|context[_ ]?(?:length|window|limit)(?:[_ ]?exceeded)?|token[_ ]limit[_ ]exceeded|(?:prompt|input) is too long|insufficient[_ ]quota)\b/i;
const parameterFailure = /(?:\b(?:invalid|unsupported|unknown|unrecognized|unexpected|not (?:supported|allowed|permitted)|must be|should be)\b|^(?:unsupported_(?:parameter|value)|unknown_parameter|invalid_(?:parameter|value)|extra_forbidden|literal_error|enum|string_type)$)/i;

function rejectionMessage(error) {
  const message = typeof error === 'string' ? error : error?.message ?? error?.msg;
  return typeof message === 'string' ? message : '';
}

function unrelatedRejection(error) {
  return [error?.code, error?.type, rejectionMessage(error)].some(value => typeof value === 'string' && nonParameterFailure.test(value));
}

function isReasoningRejection(error) {
  if (unrelatedRejection(error)) return false;
  const message = rejectionMessage(error);
  const location = error?.loc;
  const field = error?.param ?? (Array.isArray(location) && location[0] === 'body' && location.every(part => typeof part === 'string')
    ? location.slice(1).join('.') : undefined);
  return (typeof field === 'string' && rejectedSetting.test(field) && [error?.code, error?.type, message]
    .some(value => typeof value === 'string' && parameterFailure.test(value))) || parameterMessages.some(pattern => pattern.test(message));
}

export function rejectsReasoningParam(text) {
  let response;
  try { response = JSON.parse(text); } catch { return isReasoningRejection(text); }
  const error = response?.error ?? response;
  if (unrelatedRejection(error)) return false;
  const nested = error?.metadata?.raw;
  let nestedError = nested;
  try { nestedError = JSON.parse(nested); } catch { /* Some providers use plain text. */ }
  const details = Array.isArray(response?.detail) ? response.detail : [];
  return [error, nestedError?.error ?? nestedError, ...details].some(isReasoningRejection);
}
