import { randomUUID } from 'node:crypto';
import { configureRequestSlots, modelConnectionKey, normalizeTextRequestBudget, normalizeVerifiedBilling, normalizeTranslationStyle } from '../provider.mjs';
import { createTextWire } from '../text-wire.mjs';
import { applyModelReasoning, reasoningPreference } from '../model-reasoning.mjs';
import { listModelsForConnection, sameModelOrigin } from '../model-discovery.mjs';
import { MODEL_CONNECTION_PROTOCOLS, normalizeBaseUrl, resolveConnectionProtocol } from '../model-presets.mjs';
import { textStructureFailure, asError } from './failures.mjs';
import { clone } from './project-state.mjs';

export const roles = ['technical', 'translation', 'proofreading'];
const defaultConnection = () => ({ baseUrl: 'https://api.openai.com/v1', model: '', hasKey: false });
const connectionCapacity = connection => Object.fromEntries(['contextWindow', 'maxOutputTokens'].flatMap(key => {
  const value = connection?.[key];
  if (value == null || value === '') return [];
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('模型上下文与最大输出需要填写正整数，留空使用程序默认容量');
  return [[key, value]];
}));

export const menuReviewPercent = value => Number.isInteger(value) && value >= 1 && value <= 100 ? value : 0;
export const defaultSettings = (targetLanguage = 'zh-Hans') => ({ connection: defaultConnection(), roles: Object.fromEntries(roles.map((role) => [role, { useShared: true, connection: defaultConnection() }])), concurrency: 3, pauseOnLocalFailure: false, processImages: false, proofreading: true, lowRiskMenuReviewPercent: 0, translationStyle: '', targetLanguage, fontPath: '', textRequestBudget: normalizeTextRequestBudget({}, { auto: true }) });

export const publicSettings = (value) => {
  const settings = clone(value);
  for (const conn of [settings.connection, ...roles.map((r) => settings.roles[r].connection)]) {
    conn.hasKey = Boolean(conn.keyCipher);
    delete conn.keyCipher;
    delete conn.apiKey;
  }
  return settings;
};

export function createServiceSettings({
  projectState, secrets, provider, defaultFontPath, defaultTargetLanguage, slots, secretValues, emit,
  errorMessage, wake,
}) {
  const { store } = projectState;

  let settings = store.one('settings', 'global') ?? { id: 'global', ...defaultSettings(defaultTargetLanguage), fontPath: defaultFontPath };
  if (!settings.targetLanguage?.trim()) settings.targetLanguage = defaultTargetLanguage;
  settings.textRequestBudget = normalizeTextRequestBudget(settings.textRequestBudget, { auto: true });
  settings.lowRiskMenuReviewPercent = menuReviewPercent(settings.lowRiskMenuReviewPercent);
  configureRequestSlots(settings.concurrency);

  const configuredConnection = role => {
    const connectionRole = role === 'proofreading' ? 'translation' : role;
    return settings.roles[connectionRole].useShared ? settings.connection : settings.roles[connectionRole].connection;
  };
  // Preflight resolves encrypted credentials once for synchronous queue eligibility.
  const cooldownKeys = new Map();
  const configKey = connection => JSON.stringify([connection.baseUrl, connection.model, connection.keyCipher]);
  const cooldownKeyFor = (role, fixed) => {
    const selected = fixed ?? configuredConnection(role);
    return cooldownKeys.get(configKey(selected)) ?? modelConnectionKey(selected);
  };
  const connectionFor = async (role, fixed) => {
    const selected = fixed ?? configuredConnection(role);
    const protocol = resolveConnectionProtocol(selected);
    const connection = { baseUrl: selected.baseUrl, model: selected.model, ...reasoningPreference(selected), ...connectionCapacity(selected),
      ...((selected.protocol || protocol === 'anthropic') && { protocol }), ...(selected.presetId && { presetId: selected.presetId }),
      verifiedBilling: normalizeVerifiedBilling(selected) };
    if (!connection.model.trim()) throw new Error(role === 'technical' ? '请在模型设置中填写技术模型名称，或为技术助手选择已配置的共享连接' : '请在设置中填写模型名称');
    const url = new URL(connection.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('API 地址需要 HTTP 或 HTTPS');
    if (selected.keyCipher) {
      if (!secrets?.decrypt) throw new Error('请重启工作台，恢复密钥保护服务后重试');
      connection.apiKey = await secrets.decrypt(selected.keyCipher);
      secretValues.add(connection.apiKey);
      cooldownKeys.set(configKey(selected), modelConnectionKey(connection));
    }
    return connection;
  };

  const projectStyle = project => normalizeTranslationStyle(project?.runConfig?.translationStyle ?? settings.translationStyle);

  const commands = {
    async saveSettings(input) {
      if (!input || !Number.isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > 32) throw new Error('并发数范围为 1 到 32');
      const percent = input.lowRiskMenuReviewPercent ?? settings.lowRiskMenuReviewPercent;
      if (percent !== 0 && menuReviewPercent(percent) !== percent) throw new Error('低风险菜单抽审比例须为 1 到 100 的整数，关闭时为 0');
      const next = { id: 'global', ...defaultSettings(defaultTargetLanguage), concurrency: input.concurrency,
        lowRiskMenuReviewPercent: percent,
        textRequestBudget: normalizeTextRequestBudget(input.textRequestBudget ?? settings.textRequestBudget, { auto: true }) };
      const persistConnection = async (incoming, previous) => {
        const result = { baseUrl: normalizeBaseUrl(incoming?.baseUrl), model: String(incoming?.model ?? '').trim(), ...reasoningPreference(incoming), ...connectionCapacity(incoming) };
        if (incoming?.protocol !== undefined && !MODEL_CONNECTION_PROTOCOLS.includes(incoming.protocol)) throw new Error('模型 API 协议不受支持');
        const protocol = resolveConnectionProtocol({ ...result, protocol: incoming?.protocol });
        if (incoming?.protocol || protocol === 'anthropic') result.protocol = protocol;
        if (typeof incoming?.presetId === 'string' && incoming.presetId.trim()) result.presetId = incoming.presetId.trim();
        const url = new URL(result.baseUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('API 地址格式无效');
        applyModelReasoning({}, result);
        const verifiedBilling = normalizeVerifiedBilling({ ...result,
          verifiedBilling: incoming?.apiKey && incoming.verifiedBilling?.binding ? undefined : incoming?.verifiedBilling });
        if (verifiedBilling) result.verifiedBilling = verifiedBilling;
        if (incoming?.apiKey) {
          if (!secrets?.encrypt) throw new Error('请通过桌面主机保存密钥');
          secretValues.add(incoming.apiKey);
          result.keyCipher = await secrets.encrypt(incoming.apiKey);
        } else if (previous?.keyCipher && sameModelOrigin(result.baseUrl, previous.baseUrl)) result.keyCipher = previous.keyCipher;
        return result;
      };
      next.connection = await persistConnection(input.connection, settings.connection);
      next.roles = {};
      for (const role of roles) next.roles[role] = { useShared: input.roles?.[role]?.useShared !== false, connection: await persistConnection(input.roles?.[role]?.connection ?? defaultConnection(), settings.roles[role].connection) };
      next.pauseOnLocalFailure = Boolean(input.pauseOnLocalFailure);
      next.processImages = Boolean(input.processImages);
      next.proofreading = input.proofreading !== false;
      next.translationStyle = normalizeTranslationStyle(input.translationStyle ?? settings.translationStyle) ?? '';
      next.targetLanguage = input.targetLanguage?.trim() || defaultTargetLanguage;
      next.fontPath = typeof input.fontPath === 'string' ? input.fontPath : '';
      settings = next; configureRequestSlots(settings.concurrency); store.put('settings', settings); emit('settings'); wake(); return publicSettings(settings);
    },
    async listModels({ role = 'shared', ...input } = {}) {
      if (role !== 'shared' && !roles.includes(role)) return { ok: false, message: '模型连接角色无效' };
      return listModelsForConnection(input, role === 'shared' ? settings.connection : configuredConnection(role), secrets);
    },
    async testConnection({ role = 'translation' } = {}) {
      const slot = slots.tryAcquire({ id: `connection:${randomUUID()}`, kind: 'connection' });
      if (!slot) return { ok: false, message: '任务池正在处理模型请求，请稍后测试连接。' };
      try {
        const taskRole = role === 'shared' ? 'translation' : role;
        const connection = await connectionFor(taskRole, role === 'shared' ? settings.connection : undefined);
        const wire = taskRole === 'technical' ? undefined : createTextWire({ task: taskRole,
          ...(taskRole === 'proofreading' ? { responseProtocol: 'pinhao-review-1' } : {}),
          units: [{ id: 'connection-probe', source: 'Good morning.', ...(taskRole === 'proofreading' ? { currentTranslation: 'Morning.' } : {}) }], referenceOnly: [], glossary: [] });
        const result = await provider({ role: taskRole, connection,
          system: wire ? `这是短文字连接测试。${wire.review ? '逐条校对现译' : '翻译原文'}，目标语言：${settings.targetLanguage}。按下方分段协议交付，不附加说明。` : 'Reply only with JSON: {"records":[]}',
          prompt: wire?.prompt ?? '连接测试。请返回 {"records":[]}。', ...(wire ? { wire } : {}),
          signal: AbortSignal.any([slot.signal, AbortSignal.timeout(20000)]) });
        const valid = !wire ? Array.isArray(result?.records) : wire.review ? result?.review?.reviewedIds?.includes('connection-probe')
          : result?.records?.length === 1 && result.records[0].id === 'connection-probe' && typeof result.records[0].translation === 'string' && Boolean(result.records[0].translation.trim());
        if (!valid || result.responseRepair || result.evidenceRequests?.length) throw Object.assign(
          new Error('接口已响应，但短文字交稿未通过，请检查模型返回格式后重试'), { code: 'INVALID_RESPONSE', category: 'response_structure' });
        const note = result.reasoningFallback === 'low' ? '已自动切换为最低推理模式'
          : result.reasoningFallback === 'legacy-enabled' ? '已自动切换为兼容推理模式'
          : result.reasoningFallback === 'omit' ? '接口拒绝了推理参数，已改用模型默认设置' : undefined;
        return { ok: true, message: wire ? '接口连接与短文字交稿测试通过' : '接口连接与基础返回测试通过', ...(note && { note }) };
      } catch (error) {
        const statusCode = Number(error?.statusCode);
        const retryAfterMs = Number(error?.retryAfterMs);
        const categories = ['cancelled', 'provider_capacity', 'rate_limit', 'authentication', 'output_truncated', 'response_structure', 'model_refusal', 'reasoning_only', 'empty_response', 'timeout', 'transport'];
        const category = error?.name === 'TimeoutError' ? 'timeout' : error?.category ?? (textStructureFailure(error) ? 'response_structure' : undefined);
        return {
          ok: false, message: errorMessage(error),
          ...(asError(error).code ? { code: asError(error).code } : {}),
          ...(Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? { statusCode } : {}),
          ...(categories.includes(category) ? { category } : {}),
          ...(error?.retryAfterMs != null && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
        };
      }
      finally { slot.release(); }
    },
  };

  return {
    getSettings: () => settings, configuredConnection, connectionFor, cooldownKeyFor, projectStyle, commands,
  };
}
