import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCompletionReport, completionReportText } from './completion-report.mjs';
import { reviewCoverageFor } from './review-round.mjs';

test('complete extracted text does not imply a publishable or runtime-verified game', () => {
  const report = buildCompletionReport([{ id: 'line', source: 'The gate is open.', translation: '大门已打开。', status: 'proofread' }],
    { builds: [{ id: 'build', runtimeVerified: false, outputModified: true,
      checks: [{ name: '资源文字覆盖', status: 'pending', detail: '还有候选保留原文' }] }] });
  const text = completionReportText(report);
  assert.doesNotMatch(text, /可发布|可以发布/);
  assert.match(text, /已提取的文字条目检查完成/);
  assert.match(text, /成品文件已有变动/);
  assert.match(text, /实机游玩验证：待完成/);
  assert.match(text, /还有候选保留原文/);
});

test('completion uses the same missing-translation rule as accepted text rather than raw equality', () => {
  const report = buildCompletionReport([
    { id: 'name', kind: 'speaker_name', source: '悠真', translation: '悠真', status: 'proofread' },
    { id: 'label', source: 'ATK', translation: 'ATK', status: 'translated' },
    { id: 'sentence', source: 'The door is still locked.', translation: 'The door is still locked.', status: 'translated' },
  ]);
  const missing = report.blockers.find(blocker => blocker.kind === 'identical');
  assert.equal(missing.count, 1);
  assert.deepEqual(missing.samples.map(sample => sample.id), ['sentence']);
});

test('completion itemizes review records and ignores a stale sampling stamp', () => {
  const round = { id: 'round' };
  const reviewed = { id: 'a', source: 'Cancel', translation: '取消', sourceHash: 'a-source', revision: 4, status: 'proofread' };
  const covered = { ...reviewed, id: 'b', status: 'translated' };
  const exempt = { ...covered, id: 'c' };
  const stale = { ...covered, id: 'old', revision: 5 };
  const states = [
    { ...reviewed, reviewCoverage: reviewCoverageFor(round, reviewed, 'reviewed') },
    { ...covered, reviewCoverage: reviewCoverageFor(round, covered, 'representative', { groupKey: 'group', representativeId: reviewed.id }) },
    { ...exempt, reviewCoverage: reviewCoverageFor(round, exempt, 'exempt', { groupKey: 'other-group', representativeId: exempt.id }) },
    { ...covered, id: 'd', review: { status: 'needs_evidence' } },
    { ...reviewed, id: 'e', confirmation: { source: 'external', stage: 'proofreading' } },
    { ...stale, reviewCoverage: reviewCoverageFor(round, { ...stale, revision: 4 }, 'exempt', { groupKey: 'old-group', representativeId: stale.id }) },
  ];
  const report = buildCompletionReport(states);
  assert.equal(report.summary.translated, 6);
  assert.deepEqual(report.reviewCoverage, { reviewed: 1, representative: 1, exempt: 1, needs_evidence: 1, human: 1 });
  assert.match(completionReportText(report), /逐句校对 1 · 同组复用校对 1 · 低风险跳过 1 · 待确认疑点 1 · 人工确认 1/);
});
