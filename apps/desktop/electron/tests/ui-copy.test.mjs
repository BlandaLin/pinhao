import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const views = {};
const previousWindow = globalThis.window;
const report = { summary: { total: 1, translated: 1, untranslated: 0, skipped: 0, completeness: 100, verdict: 'complete' } };
const completion = {
  report,
  text: '已提取文字检查清单\n  费用未知发送 4\n  提供方报告已知费用（原计价口径）未知',
  textUsage: {
    total: { requests: 4, httpAttempts: 4, unknownCostRequests: 4, unknownUsageAttempts: 1, unknownCostAttempts: 4,
      uncertainDispatchAttempts: 0, unresolvedRequests: 0, evidenceRounds: 0, evidenceQueries: 0, localPages: 0,
      pageHits: 0, paidEvidenceContinuations: 0, historicalUnassignedRequests: 0, knownCost: null,
      promptTokens: 1000, completionTokens: 500, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: null },
    delivery: { acceptedSourceCharacters: 100, knownCostPerThousandSourceCharacters: null },
    warnings: [],
    referenceEstimate: {
      label: { zh: '按参考单价估算', en: 'Estimated by reference rates' },
      coveredAttempts: 3, unpricedAttempts: 1,
      totals: [{ currency: 'CNY', amount: 0.0012345678 }, { currency: 'USD', amount: 0.0023 }],
      sources: [{ version: 'example-1', source: 'Official rate card', sourceUrl: 'https://example.com/prices', effectiveDate: '2026-01-01',
        note: { zh: '按请求所记录的模型别名匹配单价。', en: 'Rates matched the model alias recorded with the request.' } }],
    },
  },
};
globalThis.window = { pinhao: { completionReport: async () => completion } };
try {
  for (const language of ['zh', 'en']) {
    const result = await build({ entryPoints: [fileURLToPath(new URL('../../src/status.tsx', import.meta.url))],
      bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
      define: { __PINHAO_UI_LANGUAGE__: JSON.stringify(language) },
      external: ['react', 'react/jsx-runtime', 'react-dom', 'lucide-react'] });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
    views[language] = module.exports;
  }
} finally {
  globalThis.window = previousWindow;
}

const idle = {
  total: 12, counted: 12, done: 2, remaining: 10, percent: 16.7,
  throughput: null, etaMs: null, etaAt: null, confidence: 'none',
  phases: { pending: 10, translated: 2, proofread: 0, skipped: 0 },
  blockers: [], paused: false, finished: false, phaseLabel: '文字处理中',
  runtime: { active: 0, limit: 3, queued: 0, running: 0 },
};

for (const language of ['zh', 'en']) {
  const render = progress => renderToStaticMarkup(createElement(views[language].ProgressPanel, { progress }));
  test(`${language}: idle progress keeps its counts without claiming active work or estimating an ETA`, () => {
    const html = render(idle);
    assert.match(html, /2 \/ 12/);
    assert.match(html, /16\.7%/);
    assert.doesNotMatch(html, /估算|文字处理中|Estimating|remaining time/i);
  });
  test(`${language}: a review with no returned results describes saving behavior rather than saved results`, () => {
    const html = render({ ...idle, runtime: { active: 1, limit: 3, queued: 0, running: 1 },
      review: { stage: 'scene', total: 12, reviewed: 0, skipped: 0 } });
    assert.match(html, /0 \/ 12/);
    assert.match(html, language === 'zh' ? /审阅结果自动保存/ : /Reviews are saved automatically/);
    assert.doesNotMatch(html, /审阅已保存|Reviews saved;/);
  });
  test(`${language}: a reopened review shows saved scene and finalized totals even after a completed build`, () => {
    for (const finished of [false, true]) {
      const sceneProgress = { total: 2022, reviewed: 1840, skipped: 0 };
      const progress = views[language].readProgress({ proofread: 3,
        progress: { ...idle, total: 2024, counted: 2022, done: 2022, remaining: 0, percent: 100, paused: !finished, finished },
        reviewRound: { stage: 'scene', progress: sceneProgress, ...(finished && { sceneProgress }) },
      });
      const html = render(progress);
      assert.match(html, language === 'zh' ? /场景已审 1,840 \/ 2,022 条/ : /Scene Reviewed 1,840 \/ 2,022 entries/);
      assert.match(html, language === 'zh' ? /已定稿 3/ : /Finalized 3/);
      assert.match(html, language === 'zh' ? /校对已暂停/ : /Proofreading paused/);
      assert.match(html, /aria-valuenow="91"/);
      assert.doesNotMatch(html, /本轮制作完成|Production round complete/);
    }
  });
  test(`${language}: saved proofreading does not promise a build while paused`, () => {
    const html = render({ ...idle, paused: true, done: 12, remaining: 0,
      review: { stage: 'committed', total: 12, reviewed: 12, skipped: 0 } });
    assert.match(html, language === 'zh' ? /校对结果已保存/ : /Proofreading results saved/);
    assert.doesNotMatch(html, /准备生成成品|Preparing the build/);
  });
  test(`${language}: the finished checklist exposes reference rates separately from unknown provider charges`, async () => {
    const view = views[language];
    const checklist = await view.requestCompletionReport({ projectId: 'project' });
    const html = renderToStaticMarkup(createElement(view.CompletionCard, { projectId: 'project', completion: checklist.report }));
    assert.match(html, language === 'zh' ? /查看清单/ : /View checklist/);
    assert.match(html, language === 'zh'
      ? /本地参考估算：约 CNY &lt; 0\.01 \/ USD &lt; 0\.01（已覆盖 3 \/ 4 次请求，仅供参考，非服务商最终账单）/
      : /Local reference estimate: ~CNY &lt; 0\.01 \/ USD &lt; 0\.01 \(3 \/ 4 requests covered; reference only, not your provider&#x27;s final bill\)/);
    const [ledger, estimate] = checklist.text.split(language === 'zh' ? '按参考单价估算' : 'Estimated by reference rates');
    assert.match(ledger, language === 'zh' ? /提供方报告已知费用（原计价口径）未知/ : /Known provider-reported charges \(original billing basis\) Unknown/);
    assert.match(ledger, language === 'zh' ? /费用未知发送 4/ : /attempts with unknown charges 4/);
    assert.match(estimate, language === 'zh' ? /覆盖尝试 3 \/ 4.*不可估尝试 1/ : /Covered attempts 3 \/ 4.*unpriced attempts 1/);
    assert.match(estimate, /CNY 0\.0012345678\n  USD 0\.0023/);
    assert.match(estimate, language === 'zh' ? /参考单价来源 Official rate card · 生效日 2026-01-01/ : /Reference rate source Official rate card · effective date 2026-01-01/);
    assert.match(estimate, /example-1\n  https:\/\/example\.com\/prices/);
    assert.match(estimate, language === 'zh' ? /按请求所记录的模型别名匹配单价/ : /Rates matched the model alias recorded with the request/);
  });
}
