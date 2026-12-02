import path from 'node:path';
import { tool, NoSuchToolError } from 'ai';
import { adaptationBudgetError } from './budget-stop.mjs';
import { technicalToolCharacters, contextMap } from './context-map.mjs';
import { compact } from './conversation.mjs';
import { describeReadSources } from './paths.mjs';
import { stamp, hash, relativeFile } from './task-state.mjs';
import { boundedToolOutput } from './tool-output.mjs';

const nativeIssueView = ({ id, group, ...issue }) => ({ ...issue,
  ...(id !== undefined ? { diagnosticId: id } : {}), ...(group !== undefined ? { scriptIdentity: group } : {}) });
const modelCoverageView = value => value && typeof value === 'object' && !Array.isArray(value) ? { ...value,
  ...(Array.isArray(value.nativeReviewIssues) ? { nativeReviewIssues: value.nativeReviewIssues.map(nativeIssueView) } : {}),
  ...Object.fromEntries(['coverage', 'remainingCoverage'].filter(key => value[key]).map(key => [key, modelCoverageView(value[key])])),
} : value;

export const readTools = new Set(['inspect_context', 'inspect_coverage', 'inspect_units', 'list_files', 'search_files', 'read_resource', 'read_adapter', 'read_evidence', 'read_failure', 'list_recipes', 'search_public', 'read_public', 'read_run', 'wait_run']);
const cachedTools = new Set(['list_files', 'search_files', 'read_resource', 'read_adapter', 'list_recipes', 'search_public', 'read_public']);

const sameErrorThreshold = 3;

// Exploration reads are not code changes, so repeated identical reads never count toward a strategy switch.
const countsTowardStrategy = () => true;
const strategySwitchMessage = detail => `必须换策略：${detail}。请更换解析路径、改用其他工具或先补足证据，不要重复同一改法`;

export function createToolExecution({
  host: { assignment, state, signal, lab, readDir, readRoots },
  native: { nativeReferences },
  control, onProgress, outcome, legacyControl, clean, projectForModel = value => value, evidence, learn, maxAttempts, connection, rememberRead,
}) {
  let mutation = Promise.resolve(), journal = Promise.resolve(), closed = false;
  const pending = new Set(), readers = new Set(), cache = new Map();
  let activeReaders = 0;
  const readQueue = [];
  const acquireRead = async () => {
    if (activeReaders < 3) activeReaders++;
    else await new Promise(resolve => readQueue.push(resolve));
    return () => { const next = readQueue.shift(); if (next) next(); else activeReaders--; };
  };
  const checkpoint = () => {
    // Capture at the commit boundary, not before an older queued notification is persisted.
    journal = journal.then(() => control.checkpoint());
    return journal;
  };
  const event = async (name, details) => {
    if (closed) return;
    state.updatedAt = stamp();
    state.events.push({ at: state.updatedAt, tool: name, ...details });
    if (state.events.length > 100) state.events.splice(0, state.events.length - 100);
    const notificationOnly = name === 'tool_start' || typeof details.ok === 'boolean' || name === 'model_step' && details.phase === 'requesting';
    if (!notificationOnly) await checkpoint();
    await journal;
    if (!closed) await onProgress({ status: state.status, tool: details.operation ?? name, phase: details.phase ?? 'complete', attempts: state.attempts, elapsedMs: details.elapsedMs, ...(details.error ? { error: details.error } : {}) });
  };
  const define = (name, description, inputSchema, execute) => tool({ description, inputSchema, execute: (input, options) => {
    const readOnly = readTools.has(name), barrier = mutation;
    const executeCall = async () => {
      await barrier;
      signal?.throwIfAborted();
      if (closed) return { paused: true, reason: '任务进度已保存' };
      if (outcome.result) return outcome.result.error ? { paused: true, error: projectForModel(outcome.result.error) } : { completed: true, recipeId: outcome.result.recipe?.recipeId };
      if (legacyControl && state.windowStop) return { paused: true, reason: projectForModel(state.windowStop.message) };
      const started = Date.now(), inputHash = hash([name, input]);
      const operation = await control.begin(name, clean(input), options);
      const executionContext = { operation, toolCallId: options?.toolCallId };
      // Workspace processes can change their outputs between any two tool calls.
      const cacheable = cachedTools.has(name) && input.root !== 'work';
      let failureInput = ['validate_adapter', 'submit_recipe'].includes(name) ? assignment?.files : input;
      if (input.candidateId && ['validate_adapter', 'submit_recipe'].includes(name) && typeof lab.inspectAdapter === 'function') {
        try { const candidate = await lab.inspectAdapter({ candidateId: input.candidateId }); failureInput = [candidate.manifest?.container?.file, candidate.manifest?.scope?.files]; } catch {}
      }
      await event('tool_start', { operation: name, phase: 'running', input: clean(compact(input, 500)) });
      // A write must not commit after its recovery journal has already become unwritable.
      if (!readOnly) await checkpoint();
      try {
        let output, cached = false;
        if (options?.toolCallId && ['read_resource', 'list_files', 'search_files'].includes(name) && !['source', 'work'].includes(input.root)) {
          throw Object.assign(new Error('请显式填写root:"source"或root:"work"；本次未读取文件，不会自动猜测来源'), { code: 'MODEL_TOOL_INPUT_INVALID', requested: input, resolved: false,
            corrections: [{ reason: '先核对当前材料与工作目录', call: { tool: 'inspect_context', input: {} } }] });
        }
        if (cacheable && cache.has(inputHash)) {
          output = clean(await cache.get(inputHash));
          cached = true;
        } else {
          const execution = Promise.resolve().then(() => execute(input, executionContext));
          if (cacheable) cache.set(inputHash, execution);
          output = clean(await execution);
          if (output?.error || output?.passed === false) cache.delete(inputHash);
        }
        if (output?.storageFailure) throw Object.assign(new Error(output.error ?? '技术日志无法保存，制作已暂停'), { code: output.errorCode ?? 'LOG_WRITE_FAILED', hostFailure: true, evidence: output });
        signal?.throwIfAborted();
        const returnedBudgetError = adaptationBudgetError(output?.error);
        if (returnedBudgetError) throw returnedBudgetError;
        if (!readOnly) cache.clear();
        const modelOutput = modelCoverageView(output);
        // The evidence view is created after redaction; raw source bytes remain in sourcePage.
        if (modelOutput?.schema === 'pinhao-process-log-page-2' && typeof modelOutput.content === 'string') modelOutput.view = {
          pointer: '/content', offsetUnit: 'utf16', offset: 0, returnedCharacters: modelOutput.content.length, totalCharacters: modelOutput.content.length };
        const receipt = name === 'read_evidence' && input.evidenceId ? { evidenceId: input.evidenceId } : await evidence.save(modelOutput, { tool: name, input: clean(input) });
        if (name === 'run_tool' && input.tool === 'native_review') nativeReferences.observe(modelOutput, receipt);
        state.observations ??= [];
        const inputReceipt = await evidence.save(clean(input), { tool: name, source: 'tool-input' });
        state.observations.push({ tool: name, input: clean(compact(input, 500)), output: clean(compact(modelOutput, 1000)),
          evidenceId: receipt.evidenceId, inputEvidenceId: inputReceipt.evidenceId, evidenceSource: 'tool-output' });
        if (state.observations.length > 12) state.observations.shift();
        const occurrence = await control.finish(operation, clean(input), modelOutput, receipt.evidenceId, 'completed', executionContext.deliveryEvents);
        if (name === 'run_tool' && input.tool === 'native_review' && output?.schema === 'pinhao-native-field-review-v1') {
          const groups = output.groups ?? [], files = [...new Set(groups.map(group => group.file).filter(Boolean))];
          const completePage = output.offset === 0 && output.nextOffset === null && groups.length === output.total && files.length === 1;
          const resource = completePage ? { file: `${files[0]} / 待审组件组`,
            objects: groups.reduce((sum, group) => sum + (group.objectCount ?? 0), 0),
            composition: groups.map(group => ({ name: group.script?.className ?? group.groupId, count: group.objectCount })),
            ...(groups.every(group => group.fieldCount === 0 && group.status === 'no-text') ? { units: 0, prefiltered: true } : {}) } : undefined;
          await learn({ outcome: 'verified', resource, classes: groups.map(group => ({
            name: [group.script?.assembly, group.script?.namespace, group.script?.className].filter(Boolean).join('.') || group.groupId,
            file: group.file, fieldCount: group.fieldCount ?? group.fields?.length, objects: group.objectCount,
            disposition: group.status === 'no-text' ? 'no-text' : group.decision?.disposition,
          })) });
        }
        let directive;
        if (output?.passed === false || output?.error || (output?.exitCode !== undefined && output.exitCode !== 0)) {
          if (legacyControl && countsTowardStrategy(name)) {
            const fingerprint = hash(['read_run', 'wait_run'].includes(name)
              ? ['workspace-command', output.program, output.args, output.codeHash, output.exitCode, output.errorCode]
              : [name, failureInput, output.error, output.checks, output.runtime, output.exitCode, output.stderr, output.remainingCoverage]);
            const repetitions = (state.failures[fingerprint] ?? 0) + 1;
            state.failures[fingerprint] = repetitions;
            if (name === 'validate_adapter' || ['read_run', 'wait_run'].includes(name)) state.repairAttempts++;
            const delta = String(output.error?.message ?? output.error ?? output.stderr ?? (output.checks ? JSON.stringify(compact(output.checks, 600)) : '')).slice(0, 600);
            // A repeated failure asks for a different approach; it never freezes the whole task.
            if (repetitions >= sameErrorThreshold) directive = strategySwitchMessage(`同一错误已连续出现 ${repetitions} 次，上次差异：${delta || '未给出差异'}`);
            else if (state.repairAttempts >= maxAttempts) directive = strategySwitchMessage(`本轮修复已累计 ${state.repairAttempts} 次，上次差异：${delta || '未给出差异'}`);
            if (directive) state.strategyDirective = directive;
            await event(name, { ok: false, fingerprint, repetitions, elapsedMs: Date.now() - started });
          } else await event(name, { ok: false, cached, elapsedMs: Date.now() - started });
        } else await event(name, { ok: true, cached, elapsedMs: Date.now() - started });
        const maxCharacters = technicalToolCharacters(connection, state.backend?.capacity);
        const nativeReview = name === 'run_tool' && ['native_review', 'native_review_decide'].includes(input.tool);
        const visible = projectForModel(nativeReview ? nativeReferences.view(modelOutput) : modelOutput);
        if (visible?.schema === 'pinhao-process-log-page-2' && visible.view) visible.view = {
          ...visible.view, returnedCharacters: visible.content.length, totalCharacters: visible.content.length };
        const projected = name === 'inspect_context' ? contextMap(visible, receipt.evidenceId, maxCharacters) : visible;
        const presented = projected && typeof projected === 'object' && !Array.isArray(projected) ? projected : { value: projected };
        return boundedToolOutput({ ...receipt, receiptId: occurrence.receiptId, ...presented, ...(cached ? { cached: true } : {}), ...(directive ? { mustChangeStrategy: projectForModel(directive) } : {}) }, { input, maxCharacters });
      } catch (error) {
        if (['ENOSPC', 'EDQUOT', 'EROFS', 'LOG_WRITE_FAILED'].includes(error.code)) error.hostFailure = true;
        if (error.hostFailure) {
          const value = clean({ ...(error.evidence ?? {}), error: { code: error.code, message: error.message }, hostFailure: true });
          await control.finish(operation, clean(input), value, (await evidence.save(value)).evidenceId, 'failed');
          throw error;
        }
        if (signal?.aborted || error.name === 'AbortError') {
          const value = { error: { code: 'CANCELLED', message: '工具已取消，未知副作用须恢复核对' } };
          await control.finish(operation, clean(input), value, (await evidence.save(value)).evidenceId, 'cancelled');
          throw error;
        }
        const budgetError = adaptationBudgetError(error);
        if (budgetError) {
          outcome.result = { status: 'needs-review', error: clean({ code: budgetError.code, message: budgetError.message, retryable: true }), coverage: outcome.coverage };
          const value = { paused: true, retryable: true, error: outcome.result.error };
          const receipt = await evidence.save(value, { tool: name, input: clean(input) });
          const occurrence = await control.finish(operation, clean(input), value, receipt.evidenceId, 'failed');
          return { ...value, ...receipt, receiptId: occurrence.receiptId };
        }
        if (error.code === 'ENOENT' && input.root !== 'work' && ['read_resource', 'list_files'].includes(name)) {
          let sources = [];
          try { sources = await describeReadSources(readDir, readRoots); }
          catch { error.resource = { kind: 'root-unavailable', root: 'source' }; }
          const indexes = error.attemptedSourceIndexes ?? (Number.isSafeInteger(input.sourceIndex) ? [input.sourceIndex] : sources.map(row => row.sourceIndex));
          for (const sourceIndex of sources.length ? indexes : []) rememberRead({ kind: 'missing', file: relativeFile(input.file ?? input.relativePath),
            sourceIndex, sourceRootKey: sources[sourceIndex]?.sourceRootKey, sourceCount: sources.length, directory: name === 'list_files' });
        }
        cache.delete(inputHash);
        const message = clean(String(error.message ?? error).slice(0, 4000));
        await learn({ outcome: 'failed', error: { code: error.code, message, nextAction: error.nextAction,
          tool: name === 'run_tool' ? input.tool : name }, toolCalls: [{ tool: name === 'run_tool' ? input.tool : name,
          args: input.args, failed: true, error: { message } }] });
        let repetitions = 0, directive;
        if (legacyControl && countsTowardStrategy(name)) {
          const fingerprint = hash([name, failureInput, error.code ?? '', message]);
          repetitions = (state.failures[fingerprint] ?? 0) + 1;
          state.failures[fingerprint] = repetitions;
          if (name === 'validate_adapter') state.repairAttempts++;
          if (repetitions >= sameErrorThreshold) directive = strategySwitchMessage(`同一工具错误已连续出现 ${repetitions} 次：${message.slice(0, 600)}`);
          else if (state.repairAttempts >= maxAttempts) directive = strategySwitchMessage(`本轮修复已累计 ${state.repairAttempts} 次：${message.slice(0, 600)}`);
          if (directive) state.strategyDirective = directive;
        }
        await event(name, { ok: false, error: message, repetitions, elapsedMs: Date.now() - started });
        const nextAction = error.nextAction ?? (['ENOENT', 'ENOTDIR'].includes(error.code) ? '用 list_files 核对路径；source 为原生资源，work 为本任务工具输出。'
          : ['validate_adapter', 'submit_recipe'].includes(name) ? '读取 validate_adapter 的错误与 checks，修正已保存候选后再次验证。'
          : name === 'write_text_adapter' ? '用 inspect_coverage 当前分页中的候选 id，保留该候选的原始文件与定位。'
          : name === 'write_literal_adapter' ? '只传 text 原文字句，不传源码引号、转义包装或 literal 字段。例如源码 Buy = "Buy"、Sell = "Sell"，分别提交 {text:"Buy",reason:"购买按钮"}、{text:"Sell",reason:"出售按钮"}。occurrence 是同文件相同 text 在真实普通字符串中的0基序号，不计注释，不是 selections 数组下标；唯一匹配时省略。JSON 改用已有 display-id 或精确 pointer 适配器，不走普通脚本文字选择。'
          : name === 'write_embedded_text_adapter' ? 'selections逐项使用file、pointer、text、reason，pointer取自实际受保护命令字段，text只含已追踪到消费者的原始显示正文，不包含命令名、字号或逻辑参数。来源超出任务先request_scope_change。保存后仍须validate_adapter和submit_recipe。'
          : '按本工具的输入协议修正参数，并复用已完成步骤。');
        const corrections = error.corrections ?? (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) ? [{ reason: '核对原视图中的具体位置，不自动换源', call: {
          tool: error.code === 'ENOTDIR' ? 'read_resource' : 'list_files', input: { root: input.root ?? 'source',
            ...(Number.isSafeInteger(input.sourceIndex) ? { sourceIndex: input.sourceIndex } : {}),
            ...(error.code === 'ENOTDIR' ? { file: input.relativePath } : { relativePath: error.code === 'EISDIR' ? input.file : path.posix.dirname(input.file ?? input.relativePath ?? '') === '.' ? '' : path.posix.dirname(input.file ?? input.relativePath ?? ''), recursive: false }) } } }] : []);
        const fullError = clean({ error: { code: error.code ?? 'TOOL_FAILED', message: String(error.message ?? error), ...(error.evidence ? { evidence: error.evidence } : {}), ...(error.resource ? { resource: error.resource } : {}) },
          ...(error.resolved === false ? { requested: error.requested, resolved: false } : {}),
          ...(error.resolvedLocation ? { resolvedLocation: { ...error.resolvedLocation, root: input.root ?? error.resolvedLocation.root } } : {}),
          ...(corrections.length ? { corrections: corrections.map(item => input.root !== 'work' ? item : { ...item, call: { ...item.call,
            input: Object.fromEntries(Object.entries({ ...item.call.input, root: 'work' }).filter(([key]) => key !== 'sourceIndex')) } }) } : {}),
          repetitions, paused: legacyControl && Boolean(state.windowStop), nextAction, ...(directive ? { mustChangeStrategy: directive } : {}) });
        const errorReceipt = await evidence.save(fullError, { tool: name, input: clean(input) });
        const occurrence = await control.finish(operation, clean(input), fullError, errorReceipt.evidenceId, 'failed');
        (state.observations ??= []).push({ tool: name, input: clean(compact(input, 500)), output: clean(compact(fullError, 1000)),
          evidenceId: errorReceipt.evidenceId, inputEvidenceId: operation.inputEvidenceId, evidenceSource: 'tool-output' });
        if (state.observations.length > 12) state.observations.shift();
        return boundedToolOutput(projectForModel({ ...errorReceipt, receiptId: occurrence.receiptId, ...fullError }), { input });
      }
    };
    let work;
    if (readOnly) {
      // Track queued readers too, so a later mutation waits for their evidence.
      work = barrier.then(async () => {
        const release = await acquireRead();
        try { return await executeCall(); } finally { release(); }
      });
      readers.add(work);
    } else {
      const earlierReaders = [...readers];
      work = Promise.allSettled(earlierReaders).then(executeCall);
      mutation = work.catch(() => {});
    }
    pending.add(work);
    void work.finally(() => { pending.delete(work); readers.delete(work); }).catch(() => {});
    return work;
  } });
  const recordModelToolError = async ({ toolName, input, error, toolCallId }) => {
    const sdkName = error?.name ?? /^AI_[A-Za-z]+Error(?=:)/.exec(String(error))?.[0];
    const code = NoSuchToolError.isInstance(error) || sdkName === 'AI_NoSuchToolError' ? 'MODEL_TOOL_NOT_AVAILABLE'
      : sdkName === 'AI_InvalidToolInputError' ? 'MODEL_TOOL_INPUT_INVALID' : 'MODEL_TOOL_ERROR';
    const message = clean(String(error.message ?? error)), nextAction = code === 'MODEL_TOOL_NOT_AVAILABLE'
      ? '逐字使用本轮已发布工具的名称，不构造前缀或组合名。' : '按本轮该工具声明的结构化参数修正调用，保留已完成证据。';
    const locationInput = ['read_resource', 'list_files', 'search_files'].includes(toolName);
    const detail = clean({ error: { code, sdkName, message }, nextAction,
      ...(locationInput ? { requested: input, resolved: false, corrections: [{ reason: '显式选择source或work，不会自动猜测来源', call: { tool: 'inspect_context', input: {} } }] } : {}) });
    const operation = await control.begin(toolName, input ?? {}, { toolCallId });
    const receipt = await evidence.save({ toolName, input, ...detail }, { source: 'model-tool-error' });
    const inputReceipt = await evidence.save(clean(input), { tool: toolName, source: 'tool-input' });
    await control.finish(operation, input ?? {}, detail, receipt.evidenceId, 'failed');
    (state.observations ??= []).push({ tool: toolName, input: clean(compact(input, 500)), output: detail, ...receipt,
      inputEvidenceId: inputReceipt.evidenceId, evidenceSource: 'tool-output' });
    if (state.observations.length > 12) state.observations.shift();
    await learn({ outcome: 'failed', error: { tool: toolName, code, message, nextAction } });
    await event('model_tool_error', { operation: toolName, code, error: message, evidenceId: receipt.evidenceId });
  };
  return { define, event, checkpoint, recordModelToolError,
    close: async () => { closed = true; await Promise.allSettled([...pending]); await control.flush(); await journal; },
    flush: async () => { await Promise.allSettled([...pending]); await control.flush(); await journal; } };
}
