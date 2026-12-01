import { loadTextRequestEvidence } from './request-artifacts.mjs';
import { textRequestDispatchedReceipts } from './usage.mjs';

const flash = {
  host: 'api.deepseek.com', effectiveDate: '2026-09-10', effectiveAt: '2026-09-10T04:00:00Z',
  source: 'DeepSeek API · V4.1 Flash',
  // Milli-units of currency per million tokens. DeepSeek's off-peak rate is half of peak.
  rates: {
    USD: { hit: 3n, miss: 150n, output: 600n, sourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing/' },
    CNY: { hit: 20n, miss: 1000n, output: 4000n, sourceUrl: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/' },
  },
  note: {
    zh: '按 UTC 周内常规高峰和空闲时段估算，法定节假日沿用同一周时段。未报告币种时使用美元参考价。',
    en: 'Uses regular weekday peak and off-peak windows in UTC, including on public holidays. Uses USD reference rates when the receipt has no currency.',
  },
};
const anthropicNote = {
  zh: '按 Anthropic 公开标准单价估算，含 5 分钟临时提示词缓存写入（1.25×）与读取（0.1×）参考费率。',
  en: 'Uses Anthropic published standard rates, including 5-minute ephemeral prompt cache write (1.25x) and read (0.1x) reference rates.',
};
const tieredNote = {
  zh: '按标准短上下文档位公开单价估算；超长上下文或阶梯优惠请以服务商账单为准。',
  en: 'Uses standard-context published list rates; check your provider invoice for long-context tiers or discounts.',
};
const catalog = [
  { ...flash, version: 'deepseek-v4.1-flash-2026-09-10', models: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4.1-flash'] },
  { ...flash, version: 'deepseek-v4.1-flash-1017', effectiveDate: '2026-10-17', effectiveAt: '2026-10-17T00:00:00Z',
    models: ['deepseek-v4.1-flash-1017'] },
  { ...flash, version: 'deepseek-legacy-alias-flash-reference-2026-09-10', models: ['deepseek-chat', 'deepseek-reasoner'], note: {
    zh: `旧 API 名称使用本地 Flash 参考映射。DeepSeek 曾公布两种旧名称指向 V4 Flash，旧名称停用后的后端型号未获确认。${flash.note.zh}`,
    en: `Legacy API names use a local Flash reference mapping. DeepSeek previously mapped both names to V4 Flash. The backend model after the announced retirement is unconfirmed. ${flash.note.en}`,
  } },
  { host: 'api.openai.com', models: ['gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14'], version: 'openai-gpt-4.1-mini-2025-04-14',
    source: 'OpenAI API · GPT-4.1 mini', effectiveDate: '2025-04-14', effectiveAt: '2025-04-14T00:00:00Z',
    rates: { USD: { hit: 100n, miss: 400n, output: 1600n, sourceUrl: 'https://openai.com/index/gpt-4-1/' } } },
  { host: 'api.openai.com', models: ['gpt-5-mini'], version: 'openai-gpt-5-mini-2025-08-07',
    source: 'OpenAI API · GPT-5 mini', effectiveDate: '2025-08-07', effectiveAt: '2025-08-07T00:00:00Z',
    rates: { USD: { hit: 25n, miss: 250n, output: 2000n, sourceUrl: 'https://openai.com/api/pricing/' } } },
  { host: 'api.openai.com', models: ['gpt-5.4-mini'], version: 'openai-gpt-5.4-mini-2026-03-01',
    source: 'OpenAI API · GPT-5.4 mini', effectiveDate: '2026-03-01', effectiveAt: '2026-03-01T00:00:00Z', note: tieredNote,
    rates: { USD: { hit: 75n, miss: 750n, output: 4500n, sourceUrl: 'https://openai.com/api/pricing/' } } },
  { host: 'api.anthropic.com', models: ['claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'],
    version: 'anthropic-claude-sonnet-4-6-2026-01-01', source: 'Anthropic API · Claude Sonnet 4.5 / 4.6',
    effectiveDate: '2026-01-01', effectiveAt: '2026-01-01T00:00:00Z', note: anthropicNote,
    rates: { USD: { hit: 300n, write: 3750n, miss: 3000n, output: 15000n, sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing' } } },
  { host: 'api.anthropic.com', models: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
    version: 'anthropic-claude-haiku-4-5-2025-10-01', source: 'Anthropic API · Claude Haiku 4.5',
    effectiveDate: '2025-10-01', effectiveAt: '2025-10-01T00:00:00Z', note: anthropicNote,
    rates: { USD: { hit: 100n, write: 1250n, miss: 1000n, output: 5000n, sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing' } } },
  { host: 'api.anthropic.com', models: ['claude-opus-4-6', 'claude-opus-4-5', 'claude-opus-4-5-20251101'],
    version: 'anthropic-claude-opus-4-6-2026-01-01', source: 'Anthropic API · Claude Opus 4.5 / 4.6',
    effectiveDate: '2026-01-01', effectiveAt: '2026-01-01T00:00:00Z', note: anthropicNote,
    rates: { USD: { hit: 500n, write: 6250n, miss: 5000n, output: 25000n, sourceUrl: 'https://docs.anthropic.com/en/docs/about-claude/pricing' } } },
  { host: 'generativelanguage.googleapis.com', models: ['gemini-2.5-flash'],
    version: 'google-gemini-2.5-flash-2025-06-01', source: 'Google Gemini API · Gemini 2.5 Flash',
    effectiveDate: '2025-06-01', effectiveAt: '2025-06-01T00:00:00Z', note: tieredNote,
    rates: { USD: { hit: 30n, miss: 300n, output: 2500n, sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing' } } },
  { host: 'generativelanguage.googleapis.com', models: ['gemini-3-flash', 'gemini-3-flash-preview'],
    version: 'google-gemini-3-flash-2026-01-01', source: 'Google Gemini API · Gemini 3 Flash',
    effectiveDate: '2026-01-01', effectiveAt: '2026-01-01T00:00:00Z', note: tieredNote,
    rates: { USD: { hit: 50n, miss: 500n, output: 3000n, sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing' } } },
  { host: 'dashscope-intl.aliyuncs.com', models: ['qwen-flash'],
    version: 'dashscope-intl-qwen-flash-2026-01-01', source: 'Alibaba Cloud Model Studio · Qwen-Flash',
    effectiveDate: '2026-01-01', effectiveAt: '2026-01-01T00:00:00Z', note: tieredNote,
    rates: { USD: { hit: 10n, miss: 50n, output: 400n, sourceUrl: 'https://www.alibabacloud.com/help/en/model-studio/models' } } },
];

const validTokens = value => Number.isSafeInteger(value) && value >= 0;
const utcTime = value => typeof value === 'string' && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
const label = Object.freeze({ zh: '按参考单价估算', en: 'Estimated by reference rates' });

function peakMultiplier(host, time) {
  if (host !== flash.host) return 1n;
  const date = new Date(time), day = date.getUTCDay(), hour = date.getUTCHours();
  return day >= 1 && day <= 5 && (hour >= 1 && hour < 4 || hour >= 6 && hour < 10) ? 2n : 1n;
}

/** Each input is one dispatched attempt. `usage` is present only for a receipt tied to that send. */
export function estimateReferencePricing(attempts) {
  const totals = new Map(), sources = new Map();
  let coveredAttempts = 0, unpricedAttempts = 0;
  for (const { host, model, currency = 'USD', sentAt, usage } of attempts) {
    const time = utcTime(sentAt);
    const modelName = typeof model === 'string' ? model.toLowerCase() : undefined;
    const row = catalog.findLast(entry => entry.host === host && entry.models.includes(modelName)
      && Object.hasOwn(entry.rates, currency) && time >= Date.parse(entry.effectiveAt));
    const { promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens } = usage ?? {};
    const cached = cacheReadTokens ?? 0;
    const rate = row?.rates[currency];
    const written = rate?.write !== undefined ? (cacheWriteTokens ?? 0) : 0;
    if (!row || ![promptTokens, completionTokens, cached, written].every(validTokens)) { unpricedAttempts++; continue; }
    const { hit, write, miss, output, sourceUrl } = rate;
    const missInputTokens = Math.max(0, promptTokens - cached - written);
    const amount = (BigInt(cached) * hit + BigInt(written) * (write ?? 0n) + BigInt(missInputTokens) * miss + BigInt(completionTokens) * output) * peakMultiplier(host, time);
    const { version, source, effectiveDate, note } = row;
    sources.set(`${version}/${currency}`, { version, source, sourceUrl, effectiveDate, ...(note ? { note: { ...note } } : {}) });
    totals.set(currency, (totals.get(currency) ?? 0n) + amount);
    coveredAttempts++;
  }
  return { label, coveredAttempts, unpricedAttempts, totals: [...totals].sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, milliUnits]) => ({ currency, amount: Number(milliUnits) / 1_000_000_000 })), sources: [...sources.values()] };
}

function artifactHost(baseUrl) {
  if (typeof baseUrl !== 'string') return;
  try {
    const url = new URL(baseUrl);
    if (url.protocol === 'https:') return url.host;
  } catch { /* Unrecognized endpoints have no reference rate. */ }
}

function* referenceAttempts(entries, artifacts) {
  const byId = new Map(artifacts.map(artifact => [artifact.id, artifact]));
  for (const entry of entries) {
    const { request, result, events = [] } = byId.get(entry.requestId) ?? {};
    const projectId = request?.requestContext?.projectId ?? request?.projectId ?? result?.requestContext?.projectId;
    const bound = projectId === entry.projectId && [request?.requestId, result?.id].every(id => id === undefined || id === entry.requestId);
    const host = bound ? artifactHost(request?.baseUrl) : undefined;
    const bindingModel = request?.recoveryBinding?.connection?.model;
    const requestedModel = bindingModel === undefined || bindingModel === request?.model ? request?.model : undefined;
    for (const { index, usage, currency } of textRequestDispatchedReceipts(entry)) {
      const send = events.find(event => event.type === 'send' && (event.index ?? 1) === index && event.dispatched !== false);
      const terminal = events.findLast(event => event.type === 'send-terminal' && event.index === index);
      const { responseModel = requestedModel, referenceCurrency } = terminal ?? {};
      const chosenCurrency = currency === null || referenceCurrency === null || currency && referenceCurrency && currency !== referenceCurrency
        ? null : referenceCurrency ?? currency;
      yield { host, usage: send?.simulated ? undefined : usage, currency: chosenCurrency,
        sentAt: send?.at ?? (index === 1 ? result?.sentAt : undefined), model: responseModel };
    }
  }
}

/** Read original model and dispatch time locally. Pricing never feeds back into the durable ledger. */
export async function loadReferenceEstimate(entries, requestsDirectory) {
  if (!entries.length) return estimateReferencePricing([]);
  const { artifacts } = await loadTextRequestEvidence(requestsDirectory);
  return estimateReferencePricing(referenceAttempts(entries, artifacts));
}
