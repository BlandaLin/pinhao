import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

function pausedTasks(project) {
  const file = project.workspaceDir && path.join(project.workspaceDir, 'pinhao.sqlite');
  if (!file || !existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(`SELECT id AS taskId, json_extract(body,'$.textStop.reason') AS 'textStop.reason',
      json_extract(body,'$.lastFailure.code') AS failureCode, json_extract(body,'$.error') AS error
      FROM tasks WHERE project_id=? AND json_extract(body,'$.status') IN ('paused','failed')
      AND (json_type(body,'$.textStop') IS NOT NULL OR json_type(body,'$.error') IS NOT NULL)`).all(project.id);
  } finally { db.close(); }
}

export async function assertProjectDidNotStop(service, project, message) {
  if (!['paused', 'failed'].includes(project.status)) return;
  const { inFlight, requests } = await service.diagnosticSnapshot({ projectId: project.id });
  const review = project.reviewRound?.progress;
  assert.fail(`${message}: ${JSON.stringify({ status: project.status, stage: project.stage,
    unfinished: review ? review.total - review.reviewed - review.skipped : project.pending,
    inFlight, sent: Object.values(requests.byRole).reduce((sum, role) => sum + role.sent, 0),
    lastError: project.lastError, failures: pausedTasks(project),
  })}`);
}

export async function waitForProjectCompletion(service, projectId,
  { message = 'Project did not complete', timeout = 12_000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const project = await service.getProject({ projectId });
    await assertProjectDidNotStop(service, project, message);
    if (project.status === 'completed') return project;
    await delay(10);
  }
  assert.fail(message);
}
