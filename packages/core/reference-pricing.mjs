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
    const { promptTokens, completionTokens, cacheReadTokens } = usage ?? {};
    const cached = cacheReadTokens ?? 0;
    if (!row || ![promptTokens, completionTokens, cached].every(validTokens)) { unpricedAttempts++; continue; }
    const { hit, miss, output, sourceUrl } = row.rates[currency];
    const missInputTokens = Math.max(0, promptTokens - cached);
    const amount = (BigInt(cached) * hit + BigInt(missInputTokens) * miss + BigInt(completionTokens) * output) * peakMultiplier(host, time);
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
