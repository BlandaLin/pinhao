import { reasoningPreference } from '../core/model-reasoning.mjs';

// pi-ai reserves this space when calculating the available completion tokens.
const headroomTokens = 4096;
const configurationError = message => Object.assign(new Error(message), { code: 'TECHNICAL_CONFIGURATION_ERROR' });

function pressureBudget(contextWindow, maxTokens) {
  const available = contextWindow - maxTokens - headroomTokens;
  if (available < 1) throw configurationError('模型容量不足以同时保留输出和运行器安全空间，请核对上下文与输出配置');
  return available;
}

export function dshModelCapacity(connection = {}, overrides = {}) {
  const configuredWindow = overrides.contextWindow ?? connection.contextWindow;
  const configuredOutput = overrides.maxTokens ?? connection.maxOutputTokens;
  const contextWindow = configuredWindow ?? 131072;
  const modeLimit = reasoningPreference(connection).reasoning === 'disabled' ? 8192 : 16384;
  const maxTokens = configuredOutput ?? Math.min(modeLimit, Math.floor(contextWindow / 4), contextWindow - headroomTokens - 1);
  if (!Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens) || maxTokens <= 1 || maxTokens >= contextWindow) {
    throw configurationError('请填写有效模型容量：上下文容量必须大于单次输出上限');
  }
  pressureBudget(contextWindow, maxTokens);
  return { contextWindow, maxTokens, capacitySource: { contextWindow: configuredWindow == null ? 'conservative-default' : 'configured',
    maxOutputTokens: configuredOutput == null ? 'conservative-default' : 'configured' } };
}

export function dshCompactionConfig({ contextWindow, maxTokens }) {
  const available = pressureBudget(contextWindow, maxTokens);
  const messageBudget = contextWindow - maxTokens;
  // The pinned profile normally retains 25% of the message budget. Narrow
  // windows must retain less than the compaction threshold after SDK headroom.
  const retention = messageBudget * 0.25 >= available ? { retainRatio: available / (2 * messageBudget) } : {};
  // compaction-basic uses this limit only for its summary call.
  return { headroomTokens, maxTokens: Math.min(8192, maxTokens), ...retention };
}
