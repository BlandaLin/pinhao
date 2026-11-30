import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './store.mjs';
import { bindReviewPage, savedReviewIds } from './review-round.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pinhao-text-progress-scale-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return directory;
}

const unit = id => ({ id, source: `Neutral scene ${id}.`, translation: `Translated scene ${id}.`, notes: '',
  status: 'translated', revision: 0, sourceHash: `hash-${id}` });

const autoSceneTask = (id, fields = {}) => ({ id, fingerprint: id, projectId: 'project', logicalStepId: id,
  reviewRoundId: 'round', reviewStage: 'scene', role: 'proofreading', kind: 'review-scene', status: 'running', textBudgetVersion: 1, ...fields });
const sceneSend = (task, requestId, targetUnitIds) => ({ requestId, taskId: task.id, logicalStepId: task.logicalStepId,
  stage: task.reviewStage, role: task.role, targetUnitIds, index: 1 });
const settleSceneSend = (store, requestId) => store.observeTextRequest('project', { requestId, transportRequests: 1,
  artifactFinalized: true, transportCompleted: true, status: 'received' });

for (const total of [10, 711, 50_000]) {
  test(`automatic admission commits every page in a ${total}-unit frozen scene`, { timeout: 90_000 }, async t => {
    const store = createStore(await fixture(t));
    try {
      const units = Array.from({ length: total }, (_, index) => unit(`line-${index}`));
      const parent = autoSceneTask('parent', { unitIds: units.map(row => row.id) });
      store.put('projects', { id: 'project', textRound: { id: parent.reviewRoundId, phase: 'scene' },
        runConfig: { textRequestBudget: { autoVersion: 1 } } });
      const pages = [];
      store.transaction(() => {
        store.putTask('project', parent);
        units.forEach((row, position) => store.putUnit('project', row, position));
        for (let offset = 0; offset < total; offset += 16) {
          const unitsOnPage = units.slice(offset, offset + 16);
          const input = unitsOnPage.map(({ id, sourceHash, revision }) => ({ id, sourceHash, revision }));
          const task = autoSceneTask(`page-${offset}`, { parentLogicalStepId: parent.logicalStepId, textBudgetVersion: undefined,
            reviewScopeId: `scene-${offset}`, reviewScopeVersion: 'frozen', unitIds: input.map(row => row.id), input });
          store.putTask('project', task);
          pages.push({ task, unitsOnPage, requestId: `send-${offset}` });
        }
      });
      const remaining = new Set(parent.unitIds), admissionTimes = [];
      let strictProgress = 0, noProgress = 0;
      const started = performance.now();
      for (const { task, unitsOnPage, requestId } of pages) {
        const { input, unitIds } = task;
        const admissionStarted = performance.now();
        const admission = store.reserveTextSend('project', sceneSend(task, requestId, unitIds));
        admissionTimes.push(performance.now() - admissionStarted);
        assert.deepEqual(admission, { ok: true });
        const received = { ...task, candidateRecords: unitsOnPage.map(row => ({ id: row.id, translation: row.translation, requestId })),
          candidateReadBindings: { [requestId]: { targets: input, evidence: [] } } };
        const receipt = bindReviewPage(received, unitsOnPage, requestId, { reviewedIds: unitIds });
        const saved = store.transaction(() => {
          settleSceneSend(store, requestId);
          return store.putReviewPage('project', received, receipt);
        });
        const before = remaining.size;
        for (const id of savedReviewIds(saved, new Set(unitIds))) assert.ok(remaining.delete(id));
        if (remaining.size < before) strictProgress++;
        else noProgress++;
      }
      const executionMs = performance.now() - started, sample = Math.min(100, admissionTimes.length);
      const average = times => (times.reduce((sum, ms) => sum + ms, 0) / times.length).toFixed(3);
      const admissionMs = admissionTimes.reduce((sum, ms) => sum + ms, 0);
      const { httpAttempts: sent, uncertainDispatchAttempts, unresolvedRequests } = store.textRequestUsage('project').total;
      assert.deepEqual([...remaining], []);
      assert.equal(sent, Math.ceil(total / 16));
      assert.deepEqual([strictProgress, noProgress, uncertainDispatchAttempts, unresolvedRequests], [sent, 0, 0, 0]);
      t.diagnostic(`${total} units: sends=${sent}, strictProgress=${strictProgress}, noProgress=${noProgress}, remaining=[], `
        + `admissionMs=${admissionMs.toFixed(1)}, executionMs=${executionMs.toFixed(1)}, `
        + `first${sample}AdmissionMeanMs=${average(admissionTimes.slice(0, sample))}, last${sample}AdmissionMeanMs=${average(admissionTimes.slice(-sample))}`);
    } finally { store.close(); }
  });
}
