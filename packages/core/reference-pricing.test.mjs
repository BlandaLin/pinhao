import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeVerifiedBilling } from './provider.mjs';
import { estimateReferencePricing, loadReferenceEstimate } from './reference-pricing.mjs';
import { createRequestArtifact, loadTextRequestLedger } from './request-artifacts.mjs';
import { summarizeTextRequests, textSendStopReason } from './usage.mjs';

const sentAt = '2026-11-27T14:55:00.000Z';
const usage = Object.freeze({ promptTokens: 100_000, cacheReadTokens: 20_000, completionTokens: 30_000,
  reasoningTokens: 27_000, cost: null });
const attempt = Object.freeze({ host: 'api.deepseek.com', model: 'deepseek-chat', sentAt, usage });
const usd = amount => [{ currency: 'USD', amount }];

test('reference rates price cached input, uncached input and output once, with effective UTC windows', () => {
  const offPeak = estimateReferencePricing([attempt]);
  assert.deepEqual(offPeak.totals, usd(0.03006));
  assert.deepEqual(offPeak.label, { zh: '按参考单价估算', en: 'Estimated by reference rates' });
  assert.equal(offPeak.sources[0].effectiveDate, '2026-09-10');
  assert.equal(offPeak.sources[0].sourceUrl, 'https://api-docs.deepseek.com/quick_start/pricing/');
  assert.match(offPeak.sources[0].note.en, /local Flash reference mapping/);
  assert.deepEqual(estimateReferencePricing([{ ...attempt, sentAt: '2026-11-27T06:00:00Z', model: 'deepseek-reasoner' }]).totals,
    usd(0.06012));
  assert.deepEqual(estimateReferencePricing([{ ...attempt, usage: { ...usage, cacheReadTokens: undefined } }]).totals, usd(0.033));
  assert.deepEqual(estimateReferencePricing([{ ...attempt, usage: { ...usage, promptTokens: 1, completionTokens: 0 } }]).totals,
    usd(0.00006));
});

test('absent receipts, incomplete usage and unmatched host, model, currency or date are unpriced', () => {
  const overrides = [
    { usage: undefined }, { usage: { ...usage, promptTokens: null } }, { usage: { ...usage, completionTokens: undefined } },
    { usage: { ...usage, cacheReadTokens: -1 } }, { usage: { ...usage, completionTokens: 0.5 } },
    { host: 'proxy.deepseek.com' }, { host: 'api.deepseek.com:8443' }, { model: 'deepseek-chat-unknown' }, { model: undefined },
    { currency: 'EUR' }, { currency: null }, { sentAt: undefined }, { sentAt: '2026-09-10T03:59:59Z' },
    { sentAt: '2026-10-16T14:55:00Z', model: 'deepseek-v4.1-flash-1017' },
  ];
  const result = estimateReferencePricing(overrides.map(override => ({ ...attempt, ...override })));
  assert.deepEqual({ ...result, label: undefined }, { label: undefined, coveredAttempts: 0, unpricedAttempts: overrides.length,
    totals: [], sources: [] });
});

test('reference amounts stay in the currency of each applicable rate', () => {
  const result = estimateReferencePricing([attempt, { ...attempt, currency: 'CNY' },
    { ...attempt, host: 'api.openai.com', model: 'gpt-4.1-mini-2025-04-14' }]);
  assert.equal(result.coveredAttempts, 3);
  assert.equal(result.unpricedAttempts, 0);
  assert.deepEqual(result.totals, [{ currency: 'CNY', amount: 0.2004 }, { currency: 'USD', amount: 0.11206 }]);
  assert.equal(result.sources.length, 3);
  assert.ok(result.sources.some(source => source.sourceUrl.endsWith('/zh-cn/quick_start/pricing/')));
});

test('only the matching terminal send gets priced and reading the estimate preserves the amount cap and receipts', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pinhao-reference-pricing-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const connection = { baseUrl: 'https://api.deepseek.com/v1', model: 'unlisted-configured-model',
    verifiedBilling: { maxInputTokens: 200_000, outputLimitField: 'max_tokens', currency: 'USD',
      inputPerMillion: 2, outputPerMillion: 4 } };
  const verified = normalizeVerifiedBilling(connection), originalConnection = structuredClone(connection);
  const artifact = await createRequestArtifact({ directory, requestId: 'receipt', clock: () => sentAt,
    request: { ...connection, role: 'translation', projectId: 'project' } });
  const reservation = { tokens: 150_000, cost: 0.1, currency: 'USD' };
  for (const index of [1, 2, 3]) {
    await artifact.observe({ type: 'send', index, dispatched: true, reservation });
    await artifact.observe({ type: 'headers', index, statusCode: 200 });
  }
  await artifact.observe({ type: 'send-terminal', index: 2, terminal: 'response', usage, responseModel: 'deepseek-v4.1-flash-1017', referenceCurrency: 'CNY' });
  await artifact.observe({ type: 'send-terminal', index: 3, terminal: 'response', usage, responseModel: 'unlisted-served-model' });
  await artifact.observe({ type: 'parsed', index: 3, transportRequests: 3, usage });
  await artifact.finish({ transportRequests: 3, usage });
  const { entries } = await loadTextRequestLedger(directory, { projectId: 'project' });
  const saved = JSON.stringify(entries), before = summarizeTextRequests(entries);
  const receiptFile = path.join(artifact.reference().directory, 'result.json');
  const receiptBefore = await readFile(receiptFile);
  const cap = { index: 1, budget: { maxCost: 0.35, currency: 'USD' }, reservation };
  assert.equal(textSendStopReason(entries, undefined, cap), 'text-cost-limit');
  const estimate = await loadReferenceEstimate(entries, directory);
  assert.equal(estimate.coveredAttempts, 1);
  assert.equal(estimate.unpricedAttempts, 2);
  assert.deepEqual(estimate.totals, [{ currency: 'CNY', amount: 0.2004 }]);
  assert.equal(estimate.sources[0].effectiveDate, '2026-10-17');
  assert.equal(before.total.knownCost, null);
  assert.equal(before.total.unknownCostAttempts, 3);
  assert.equal(entries[0].usage.cost, null);
  assert.deepEqual(summarizeTextRequests(entries), before);
  assert.equal(JSON.stringify(entries), saved);
  assert.deepEqual(await readFile(receiptFile), receiptBefore);
  assert.deepEqual(connection, originalConnection);
  assert.deepEqual(normalizeVerifiedBilling(connection), verified);
  assert.equal(textSendStopReason(entries, undefined, cap), 'text-cost-limit');
});

test('WO-11A aggregate controls keep historical billing and reference totals separate', () => {
  const controls = [
    { attempts: 42, promptTokens: 127_992, cacheReadTokens: 20_224, completionTokens: 10_795, expected: 0.022702872 },
    { attempts: 124, promptTokens: 550_227, cacheReadTokens: 75_776, completionTokens: 94_377, expected: 0.128021178 },
  ];
  const divide = (total, count, index) => Math.floor(total / count) + Number(index < total % count);
  for (const { attempts, promptTokens, cacheReadTokens, completionTokens, expected } of controls) {
    const reports = Array.from({ length: attempts }, (_, index) => Object.freeze({
      promptTokens: divide(promptTokens, attempts, index), cacheReadTokens: divide(cacheReadTokens, attempts, index),
      completionTokens: divide(completionTokens, attempts, index), reasoningTokens: 27, cost: null,
    }));
    const rows = reports.map(usage => ({ status: 'received', usage, sends: { 1: { dispatched: true } } }));
    const before = summarizeTextRequests(rows);
    const estimate = estimateReferencePricing(reports.map(usage => ({ ...attempt, usage })));
    assert.equal(before.total.knownCost, null);
    assert.equal(before.total.unknownCostAttempts, attempts);
    assert.deepEqual(summarizeTextRequests(rows), before);
    assert.deepEqual(estimate.totals, usd(expected));
    assert.equal(estimate.coveredAttempts, attempts);
    assert.equal(estimate.unpricedAttempts, 0);
  }
});


test('expanded reference catalog covers Anthropic cache writes, OpenAI GPT-5 mini, Gemini Flash, and DashScope Qwen-Flash', () => {
  const claude = estimateReferencePricing([{
    host: 'api.anthropic.com',
    model: 'claude-sonnet-4-6',
    sentAt,
    usage: { promptTokens: 100_000, cacheReadTokens: 60_000, cacheWriteTokens: 10_000, completionTokens: 20_000, cost: null },
  }]);
  assert.equal(claude.coveredAttempts, 1);
  assert.deepEqual(claude.totals, usd(0.4455));

  const others = estimateReferencePricing([
    { host: 'api.openai.com', model: 'gpt-5-mini', sentAt, usage: { promptTokens: 100_000, cacheReadTokens: 20_000, completionTokens: 10_000, cost: null } },
    { host: 'api.openai.com', model: 'gpt-5.4-mini', sentAt, usage: { promptTokens: 100_000, cacheReadTokens: 20_000, completionTokens: 10_000, cost: null } },
    { host: 'generativelanguage.googleapis.com', model: 'gemini-3-flash', sentAt, usage: { promptTokens: 100_000, cacheReadTokens: 20_000, completionTokens: 10_000, cost: null } },
    { host: 'dashscope-intl.aliyuncs.com', model: 'qwen-flash', sentAt, usage: { promptTokens: 100_000, cacheReadTokens: 20_000, completionTokens: 10_000, cost: null } },
  ]);
  assert.equal(others.coveredAttempts, 4);
  assert.equal(others.unpricedAttempts, 0);
  // 0.0405 (gpt-5-mini) + 0.1065 (gpt-5.4-mini) + 0.071 (gemini-3-flash) + 0.0082 (qwen-flash) = 0.2262
  assert.deepEqual(others.totals, usd(0.2262));
});
