import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createAdapterLab } from './adapter-lab.mjs';
import { createDisplayVerifier } from './display-review.mjs';
import { runAdaptation } from '../adaptation.mjs';
import { scopeAdaptationCoverage } from '../adaptation-pool.mjs';
import { scanCoverage } from '../coverage.mjs';

async function fixture(t, verifier) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-review-failure-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const gameDir = path.join(root, 'source'); await mkdir(gameDir); await writeFile(path.join(gameDir, 'story.txt'), 'Hello');
  verifier.isFresh = async () => true;
  const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), displayVerifier: verifier });
  const candidate = await lab.writeAdapter({ manifest: { schemaVersion: 1, id: 'review-test', version: '1.0.0', engine: 'Neutral', license: 'MIT', scope: { files: ['story.txt'] } },
    code: `({detect(){return true},extract(host){return {units:[{id:'caption',source:host.readText('story.txt'),locator:{file:'story.txt',byteStart:0,byteEnd:5}}]}},validate(){return true},roundtrip(host){host.writeBytes('story.txt',host.readBytes('story.txt'));return {}},build(host,input){host.writeText('story.txt',input.translations.caption??host.readText('story.txt'));return {}},assemble(){return {}}})` });
  return { lab, candidate, gameDir };
}

test('reviewer outage preserves cause metadata and can retry the same candidate without declaring it rejected', async t => {
  let available = false;
  const f = await fixture(t, async () => { if (!available) throw Object.assign(new Error('neutral outage'), { code: 'SERVICE_UNAVAILABLE', statusCode: 503, category: 'provider_capacity', retryAfterMs: 1234 }); return { status: 'passed' }; });
  const failed = await f.lab.validateAdapter({ ...f.candidate, gameDir: f.gameDir });
  assert.equal(failed.passed, false);
  assert.equal(failed.error.code, 'DISPLAY_REVIEW_UNAVAILABLE');
  assert.equal(failed.error.category, 'reviewer_unavailable');
  assert.equal(failed.error.statusCode, 503); assert.equal(failed.error.retryAfterMs, 1234);
  assert.equal(failed.reviewFailure.kind, 'reviewer-unavailable'); assert.equal(failed.reviewFailure.candidateId, f.candidate.candidateId);
  assert.deepEqual(failed.reviewFailure.cause, { name: 'Error', message: 'neutral outage', code: 'SERVICE_UNAVAILABLE', statusCode: 503, category: 'provider_capacity', retryAfterMs: 1234 });
  assert.equal(failed.checks.display, 'unavailable'); assert.equal(failed.blockedNeeds, undefined);
  available = true;
  const passed = await f.lab.validateAdapter({ ...f.candidate, gameDir: f.gameDir });
  assert.equal(passed.passed, true, passed.error?.message); assert.equal(passed.candidateId, failed.candidateId);
});

test('actual reviewer rejection and cancellation remain distinct from service outage', async t => {
  const rejected = await fixture(t, async () => ({ status: 'failed', decisions: [] }));
  const negative = await rejected.lab.validateAdapter({ ...rejected.candidate, gameDir: rejected.gameDir });
  assert.equal(negative.error.code, 'ADAPTER_DISPLAY_REVIEW_FAILED');
  assert.equal(negative.reviewFailure.kind, 'candidate-rejected');
  const cancelled = await fixture(t, async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); });
  const paused = await cancelled.lab.validateAdapter({ ...cancelled.candidate, gameDir: cancelled.gameDir });
  assert.equal(paused.error.code, 'ADAPTER_CANCELLED'); assert.equal(paused.reviewFailure.kind, 'cancelled');
});

test('recipe reuse keeps a budget-limited validation pending and a missing independent verifier reports its own requirement', async t => {
  let available = true;
  const f = await fixture(t, async () => {
    if (!available) throw new Error('Reservation failed', { cause: Object.assign(new Error('Window limit reached'), { code: 'JOB_HTTP_CAP_REACHED' }) });
    return { status: 'passed' };
  });
  const validation = await f.lab.validateAdapter({ ...f.candidate, gameDir: f.gameDir });
  await f.lab.submitRecipe({ candidateId: f.candidate.candidateId, validationId: validation.validationId });
  await writeFile(path.join(f.gameDir, 'story.txt'), 'World');
  available = false;
  const work = { gameDir: f.gameDir, workspaceDir: path.join(path.dirname(f.gameDir), 'reuse') };
  const failed = await f.lab.validateAdapter({ ...f.candidate, ...work });
  assert.equal(failed.checks.display, 'pending');
  assert.equal(failed.reviewFailure.code, 'JOB_HTTP_CAP_REACHED');
  await assert.rejects(f.lab.tryRecipes(work), { code: 'JOB_HTTP_CAP_REACHED', retryable: true });
  const unconfigured = await createAdapterLab({ dataDir: path.join(path.dirname(f.gameDir), 'no-verifier') });
  await assert.rejects(unconfigured.reviewDisplayCandidates({ ...work, candidates: [] }), { code: 'DISPLAY_DISPOSITION_REVIEW_REQUIRED' });
});

for (const code of ['JOB_HTTP_CAP_REACHED', 'ADAPTATION_BUDGET_EXHAUSTED']) {
  test(`record_coverage_decisions preserves ${code} and resumes the independent review checkpoint`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pinhao-review-budget-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const gameDir = path.join(root, 'source'), workspaceDir = path.join(root, 'review');
    await mkdir(gameDir);
    const file = 'debug.js', source = 'Developer inspection only.', text = `console.debug("${source}");`;
    await writeFile(path.join(gameDir, file), text);
    const start = text.indexOf('"'), inventory = { dynamicCandidates: [{ file, source,
      target: { render: 'quoted', start, end: start + source.length + 2 } }] };
    const project = { id: 'review-budget', engine: 'Neutral' };
    const assignment = { id: 'script-review', files: [file] };
    const scan = async decisions => scopeAdaptationCoverage(await scanCoverage({ rootDir: gameDir, inventory, units: [],
      projectId: project.id, decisions }), assignment.files);
    const coverage = await scan(), requests = [];
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const { messages } = JSON.parse(Buffer.concat(parts)); requests.push(messages);
      const read = messages.find(row => row.role === 'tool');
      const evidenceId = read && JSON.parse(read.content).evidenceId;
      const call = read ? { name: 'finish_review', arguments: { decisions: [{ ref: '1', status: 'non-display',
        reason: 'The source passes the literal only to the developer console.', evidenceIds: [evidenceId], consumerEvidenceIds: [evidenceId] }] } }
        : { name: 'read_resource', arguments: { file } };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'review', model: 'fixture', object: 'chat.completion', created: 1,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
          { id: `call-${requests.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] } }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const connection = { model: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
    const lab = await createAdapterLab({ dataDir: path.join(root, 'lab'), displayVerifier: createDisplayVerifier({ connectionFor: () => connection }) });
    let allowance = 1, toolOutput;
    const owner = { snapshot: () => ({ projectId: project.id, remainingHttpAttempts: allowance, canReserveHttp: allowance > 0 }),
      reserve(input) {
        assert.equal(input.purpose, 'display-review');
        if (!allowance) throw Object.assign(new Error('Review request allowance reached'), { code });
        allowance--;
        return { windowId: input.windowId, httpAttemptId: input.httpAttemptId };
      }, markSent() {}, settle() {} };
    const run = windowId => runAdaptation({ project, gameDir, workspaceDir, inventory, coverage, lab, assignment,
      statePath: path.join(workspaceDir, 'progress.jsonl'), requestContext: { owner, windowId },
      verifyCoverage: ({ coverageDecisions }) => scan(coverageDecisions),
      generate: async ({ tools }) => {
        const candidate = (await tools.inspect_coverage.execute({})).dynamicCandidates.find(row => row.source === source);
        await tools.read_resource.execute({ file });
        toolOutput = await tools.record_coverage_decisions.execute({ decisions: [{ id: candidate.id, evidenceHash: candidate.evidenceHash,
          disposition: 'non-display', reason: 'The inspected source logs only to the developer console.' }] });
      } });
    const stopped = await run('first');
    assert.equal(toolOutput.error?.code, code, JSON.stringify(toolOutput));
    assert.equal(toolOutput.error.retryable, true);
    assert.equal(stopped.status, 'needs-review');
    assert.equal(stopped.stopReasonCode, code);
    assert.equal(stopped.retryable, true);
    assert.deepEqual(stopped.continuation, { action: code === 'JOB_HTTP_CAP_REACHED' ? 'continue' : 'pause', reasonCode: code });
    assert.equal((await lab.listCoverageDecisions()).length, 0);
    const checkpoints = async () => (await readdir(path.join(workspaceDir, 'display-review'))).filter(name => name.endsWith('.checkpoint.json'));
    assert.equal((await checkpoints()).length, 1);
    assert.equal(requests.length, 1);
    allowance = 1;
    const resumed = await run('second');
    assert.equal(toolOutput.accepted, true, JSON.stringify(toolOutput));
    assert.equal(resumed.status, 'verified');
    assert.equal(resumed.coverage.dynamicCandidates.some(row => row.source === source), false);
    assert.equal((await lab.listCoverageDecisions())[0].independentReview.status, 'non-display');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].some(row => row.role === 'tool'), 'the new window reuses the completed independent source read');
    assert.deepEqual(await checkpoints(), []);
  });
}
