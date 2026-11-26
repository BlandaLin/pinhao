export const JOB_HTTP_CAP_REACHED = 'JOB_HTTP_CAP_REACHED';
export const ADAPTATION_BUDGET_EXHAUSTED = 'ADAPTATION_BUDGET_EXHAUSTED';

// The model SDK can wrap a reservation failure in a transport error.
export function adaptationBudgetError(error) {
  for (let cause = error, depth = 0; cause && depth < 8; cause = cause.cause, depth++) {
    if ([JOB_HTTP_CAP_REACHED, ADAPTATION_BUDGET_EXHAUSTED].includes(cause.code)) return cause;
  }
}

export function budgetStopResult(error) {
  const { code, message } = error;
  const continueNextWindow = code === JOB_HTTP_CAP_REACHED;
  return { status: 'needs-review', reason: message, stopReason: code, stopReasonCode: code,
    error: { code, message, retryable: true }, retryable: true, continuationNeeded: continueNextWindow,
    continuation: { action: continueNextWindow ? 'continue' : 'pause', reasonCode: code } };
}
