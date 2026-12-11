import type { DesktopApi, ProjectDetail, TechnicalBlockedNeed, TextBudgetCapField, TextRequestBudget } from '../../../packages/contracts/index';

const textBudgetCapFields: TextBudgetCapField[] = ['maxActualSends', 'maxEvidenceContinuations', 'maxTokens', 'maxCost'];

export function textBudgetOverrides(configured?: TextRequestBudget, saved?: TextRequestBudget): {
  allowTextBudgetIncrease?: TextBudgetCapField[];
  allowTextBudgetClear?: TextBudgetCapField[];
} {
  if (!saved) return {};
  const allowTextBudgetIncrease: TextBudgetCapField[] = [];
  const allowTextBudgetClear: TextBudgetCapField[] = [];
  for (const key of textBudgetCapFields) {
    const previous = saved[key];
    if (previous === undefined) continue;
    const next = configured?.[key];
    if (next === undefined) allowTextBudgetClear.push(key);
    else if (next > previous) allowTextBudgetIncrease.push(key);
  }
  return {
    ...(allowTextBudgetIncrease.length ? { allowTextBudgetIncrease } : {}),
    ...(allowTextBudgetClear.length ? { allowTextBudgetClear } : {}),
  };
}

export function canCheckOmissions(project: ProjectDetail) {
  return Boolean(project.engine === "Unity" && project.canContinueAvailableText &&
    project.extractedTotal !== undefined && !project.adaptationAvailable);
}

export function technicalNeeds(project: ProjectDetail) {
  const adaptation = project.adaptation;
  const rows: { jobId?: string; resource?: string; candidateId?: string; validationId?: string; need: TechnicalBlockedNeed }[] = [];
  for (const job of adaptation?.jobs ?? []) for (const need of job.blockedNeeds ?? []) {
    if (!need.satisfiedBy) rows.push({ jobId: job.id, resource: job.resource ?? job.files?.join('、'), candidateId: job.candidateId,
      validationId: job.validationId, need });
  }
  const represented = new Set(rows.map(row => row.need.requirementRef));
  for (const need of adaptation?.blockedNeeds ?? []) if (!need.satisfiedBy && !represented.has(need.requirementRef)) {
    rows.push({ candidateId: adaptation?.candidateId, validationId: adaptation?.validationId, need });
    represented.add(need.requirementRef);
  }
  return rows;
}

export function primaryProjectAction(project: ProjectDetail): 'start' | 'retry-adaptation' | 'settings' | 'blocked' {
  if (!project.adaptationPending) return 'start';
  const adaptation = project.adaptation;
  if (adaptation?.retryContextChanged || !(adaptation?.blocked || adaptation?.retryable === false && !adaptation.continuationNeeded)) return 'retry-adaptation';
  const code = adaptation.stopReasonCode ?? adaptation.stopReason ?? '';
  if (technicalNeeds(project).length || code === 'HOST_VERIFICATION_BLOCKED') return 'blocked';
  return /^(?:MODEL_CAPACITY_REQUIRED|MODEL_CONFIG_INVALID|AUTHENTICATION_FAILED|MODEL_NOT_FOUND|HTTP_40[1345])$/.test(code) ? 'settings' : 'blocked';
}

export function textResumeOptions(project: Pick<ProjectDetail, 'textRequestBudget' | 'awaitingTextRequests'>, configured?: TextRequestBudget): {
  allowTextBudgetIncrease?: TextBudgetCapField[];
  allowTextBudgetClear?: TextBudgetCapField[];
  acknowledgeAwaitingRequestIds?: string[];
} {
  return {
    ...textBudgetOverrides(configured, project.textRequestBudget),
    ...(project.awaitingTextRequests?.length ? { acknowledgeAwaitingRequestIds: project.awaitingTextRequests } : {}),
  };
}

/** Explicit extraction never takes the separate "continue existing text" route. */
export function requestProjectWork(
  api: Pick<DesktopApi, 'retryAdaptation' | 'startProject'>,
  project: ProjectDetail,
  textRequestBudget?: TextRequestBudget,
) {
  return project.adaptationPending
    ? api.retryAdaptation({ projectId: project.id })
    : api.startProject({ projectId: project.id, ...textResumeOptions(project, textRequestBudget) });
}
