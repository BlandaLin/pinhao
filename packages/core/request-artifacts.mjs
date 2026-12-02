import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile, appendFile, rename, unlink, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isObservedModelPreWriteFailure } from './model-network.mjs';
import { mergeUsage, summarizeRequestArtifacts, textRequestFromArtifact, textSendNotWrittenProof, textSendProvenNotWritten } from './usage.mjs';

const privateField = /^(?:authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret)$/i;
const contentHash = value => createHash('sha256').update(value).digest('hex');
const contentSchema = 'pinhao-request-content-1';
export const textRequestBindingHash = request => contentHash(JSON.stringify(request));

function requestContentStore(directory) {
  const root = path.resolve(directory);
  const fileFor = digest => {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('请求内容引用无效');
    return path.join(root, `${digest}.json`);
  };
  const read = async digest => {
    const file = fileFor(digest), info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('请求内容引用必须指向本工程的普通内容文件');
    const text = await readFile(file, 'utf8');
    if (contentHash(text) !== digest) throw new Error('请求内容已改变，不能还原原始输入');
    return JSON.parse(text);
  };
  return {
    read,
    async save(value) {
      const text = JSON.stringify(value), digest = contentHash(text), target = fileFor(digest);
      try { await read(digest); return digest; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      await mkdir(root, { recursive: true });
      const temporary = path.join(root, `${digest}.${randomUUID()}.pending`);
      try {
        await writeFile(temporary, text, { flag: 'wx' });
        // Writers for one digest publish identical complete bytes; no hard-link filesystem is required.
        try { await rename(temporary, target); }
        catch (error) {
          if (!['EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw error;
          // Windows may refuse replacing the concurrent winner. Accept only its complete verified bytes.
          try { await read(digest); } catch { throw error; }
        }
        await read(digest);
      } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      return digest;
    },
  };
}

async function storeRequestMaterial(value, store) {
  if (!value?.body || typeof value.body !== 'object' || Array.isArray(value.body)) return value;
  const body = { ...value.body }, references = {};
  if (Array.isArray(body.messages)) {
    references.messages = [];
    for (const message of body.messages) references.messages.push(await store.save(message));
    delete body.messages;
  }
  if (Array.isArray(body.tools)) { references.tools = await store.save(body.tools); delete body.tools; }
  return Object.keys(references).length ? { ...value, body, requestContent: { schema: contentSchema, bodyKeys: Object.keys(value.body), ...references } } : value;
}

/** The caller supplies the trusted project content directory; a manifest never selects a read path. */
export async function resolveRequestMaterial(value, { contentDirectory } = {}) {
  if (value?.requestContent === undefined) return value;
  const { schema, bodyKeys, messages, tools, ...extra } = value.requestContent ?? {};
  if (!contentDirectory || schema !== contentSchema || Object.keys(extra).length || !value.body || typeof value.body !== 'object'
      || Array.isArray(value.body) || !Array.isArray(bodyKeys) || bodyKeys.some(key => typeof key !== 'string') || new Set(bodyKeys).size !== bodyKeys.length
      || messages === undefined && tools === undefined || messages !== undefined && !Array.isArray(messages)
      || messages !== undefined && Object.hasOwn(value.body, 'messages') || tools !== undefined && Object.hasOwn(value.body, 'tools')) throw new Error('请求内容清单无效或缺少工程内容目录');
  const store = requestContentStore(contentDirectory), { requestContent, ...result } = value;
  result.body = { ...result.body };
  if (messages !== undefined) { result.body.messages = []; for (const digest of messages) result.body.messages.push(await store.read(digest)); }
  if (tools !== undefined) { result.body.tools = await store.read(tools); if (!Array.isArray(result.body.tools)) throw new Error('请求工具定义内容无效'); }
  if (bodyKeys.length !== Object.keys(result.body).length || bodyKeys.some(key => !Object.hasOwn(result.body, key))) throw new Error('请求内容字段顺序清单不完整');
  result.body = Object.fromEntries(bodyKeys.map(key => [key, result.body[key]]));
  return result;
}

export async function readRequestArtifact({ directory, contentDirectory = path.join(path.dirname(directory), '.request-content') }) {
  return resolveRequestMaterial(JSON.parse(await readFile(path.join(directory, 'request.json'), 'utf8')), { contentDirectory });
}

/** Read one caller-bound unfinished attempt, never infer a normal stop after a crash. */
export async function readUnfinishedTextArtifact({ directory, expectedRequestHash, includeRequest = false, allowInterruptedResult = false, maxBytes = 32 * 1024 * 1024 }) {
  if (!/^[a-f0-9]{64}$/.test(expectedRequestHash ?? '')) return;
  const read = async name => {
    const file = path.join(directory, name), info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes) throw new Error('Unsafe request capture');
    return readFile(file);
  };
  try {
    const root = await lstat(directory);
    if (!root.isDirectory() || root.isSymbolicLink()) return;
    let interruptedResult;
    try {
      await lstat(path.join(directory, 'result.json'));
      if (!allowInterruptedResult) return;
      interruptedResult = JSON.parse(await read('result.json'));
      if (interruptedResult.status !== 'failed' || interruptedResult.id !== path.basename(directory)) return;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const requestText = await read('request.json'), capture = JSON.parse(await read('capture.json'));
    if (capture.schema !== 'pinhao-text-capture-1' || capture.exact !== true || capture.requestDigest !== contentHash(requestText)
        || !Number.isSafeInteger(capture.bytes) || capture.bytes < 1 || capture.bytes > maxBytes) return;
    if (capture.bindingHash !== expectedRequestHash) return;
    const body = await read('final.txt');
    if (body.length < capture.bytes) return;
    const prefix = body.subarray(0, capture.bytes);
    if (contentHash(prefix) !== capture.digest) return;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(prefix);
    const complete = body.length === capture.bytes && typeof capture.parsedFinishReason === 'string' && capture.parsedFinishReason.length > 0;
    if (interruptedResult && !complete) return;
    let index = capture.parsedIndex;
    if (includeRequest && complete && index === undefined) {
      // Before captures recorded the index, the parser journal recorded the number of actual sends.
      const events = await read('events.jsonl');
      const line = events.toString('utf8').split('\n').findLast(record => record.startsWith('{"type":"parsed",'));
      const parsed = line && JSON.parse(line);
      if (parsed?.finishReason === capture.parsedFinishReason) index = parsed.index ?? parsed.transportRequests;
    }
    return { text, finishReason: complete ? capture.parsedFinishReason : 'interrupted', exact: true, tailMayBeMissing: !complete,
      ...(includeRequest ? { request: JSON.parse(requestText), index: Number.isSafeInteger(index) && index > 0 ? index : undefined } : {}) };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code) || error instanceof SyntaxError || error instanceof TypeError) return;
    throw error;
  }
}

export function textReplayContext(wire, voiceBinding, evidence, semanticReceipts) {
  const context = { voiceBinding, evidence, semanticReceipts };
  if (!wire) return context;
  const { readingNotes, evidenceHistory, evidenceResults, ...material } = wire.payload;
  const { version, state, targetIds, review, voiceEntries } = wire;
  const { units, lockedNameChecks, preparation } = material;
  // Story entrypoints advertise how to query a scope. Their hidden versions also change
  // for unread rows. Actual query answers have their own independently checked receipts.
  let sentMaterial = material;
  if (Array.isArray(material.story?.scopes)) {
    const { version, scopes, ...story } = material.story;
    sentMaterial = { ...material, story: { ...story, scopes: scopes.map(({ version, ...scope }) => scope) } };
  }
  return { ...context, materialHash: textRequestBindingHash(material),
    ...(sentMaterial !== material && { sentMaterialHash: textRequestBindingHash(sentMaterial) }),
    wire: { version, state, targetIds, review, voiceEntries, payload: { units: units.map(({ id, source }) => ({ id, source })), lockedNameChecks, preparation } } };
}

const hasRenderedEvidence = prompt => /^【(?:本次补充材料|已读页面收据)】$/m.test(prompt);
const withoutReadingNotes = prompt => prompt.replace(/^【累计阅读笔记】\n(?:(?!\n\n【)[\s\S])*\n\n(?=【(?:参考文字，只读|本批人物用语依据，只读|待处理文字)】)/m, '');
const withoutRenderedEvidence = prompt => prompt.replace(/^【(?:本次补充材料|已读页面收据)】\n\[[^\r\n]*\]\n\n/gm, '');

/** A new prompt is only used to verify the task. Decode with the original aliases and read receipts. */
export async function recoverTextRequest({ last, requestsDirectory, current, dependenciesFresh, evidenceFresh }) {
  if (!['receiving', 'cancelled'].includes(last?.status) || last.replayConsumed || !/^[\w-]+$/.test(last.id ?? '')
      || last.artifact?.directory !== path.join(requestsDirectory, last.id)) return;
  const capture = await readUnfinishedTextArtifact({ directory: last.artifact.directory, expectedRequestHash: last.recoveryBindingHash,
    includeRequest: true, allowInterruptedResult: last.status === 'cancelled' });
  if (!capture) return;
  const { schema, capturedAt, ...original } = capture.request;
  if (schema !== 'pinhao-request-artifact-1' || textRequestBindingHash(original) !== last.recoveryBindingHash) return;
  const { recoveryBinding: sent } = original, { recoveryBinding: next } = current;
  if (!sent || ['projectId', 'taskId', 'logicalStepId', 'stage', 'role', 'evidenceContinuation'].some(key => original[key] !== current[key])
      || ['projectId', 'taskId', 'role', 'system', 'promptVersion', 'targetLanguage', 'dependencyHash', 'reviewScopeVersion'].some(key => sent[key] !== next[key])
      || !Array.isArray(sent.targets) || textRequestBindingHash(sent.targets) !== textRequestBindingHash(next.targets) || !dependenciesFresh()) return;
  let context = sent.replayContext;
  if (!context) {
    // Old bindings have aliases but no decoder snapshot. Only rendered reading sections may differ.
    if (textRequestBindingHash(sent.wire ?? null) !== textRequestBindingHash(next.wire ?? null)) return;
    const sentEvidence = hasRenderedEvidence(original.prompt);
    const nextMaterial = sentEvidence ? current.prompt : withoutRenderedEvidence(current.prompt);
    if (sent.prompt !== next.prompt && withoutReadingNotes(original.prompt) !== withoutReadingNotes(nextMaterial)) return;
    context = sentEvidence ? next.replayContext : { ...next.replayContext, evidence: [] };
  } else if (context.sentMaterialHash ? context.sentMaterialHash !== next.replayContext.sentMaterialHash
    : context.materialHash !== next.replayContext.materialHash) {
    return;
  }
  if (capture.tailMayBeMissing && sent.prompt !== next.prompt) return;
  if (original.evidenceContinuation && textRequestBindingHash(context.evidence) !== textRequestBindingHash(next.replayContext.evidence)) return;
  if (!context.evidence.every(evidenceFresh)) return;
  return { text: capture.text, finishReason: capture.finishReason, complete: !capture.tailMayBeMissing, index: capture.index, ...context };
}

/** A complete capture supplies a terminal receipt only for its positively identified HTTP send. */
export function textReplaySettlement(replay, entry) {
  if (!replay?.complete || !entry) return {};
  const occupied = Object.entries(entry.sends ?? {}).filter(([index, send]) =>
    (send.dispatched || send.headers || send.intent && !send.cancelledBeforeSend) && !textSendProvenNotWritten(entry, index));
  const index = replay.index ?? (occupied.length === 1 ? Number(occupied[0][0]) : undefined);
  const send = entry.sends?.[index];
  return (send?.dispatched || send?.headers) && !textSendProvenNotWritten(entry, index)
    ? { index, sendTerminal: 'response', resolvedSendIndex: index } : {};
}

async function loadRequestEvidence(directory, { roles } = {}) {
  const artifacts = [], warnings = [];
  let excludedRequests = 0, unassignedRequests = 0;
  const selectedRoles = roles === undefined ? undefined : new Set(roles);
  const knownRoles = new Set(['translation', 'proofreading', 'technical', 'glossary', 'recollection', 'image', 'images', 'image-ocr']);
  const evidenceObject = text => {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求证据需要对象记录');
    return value;
  };
  const read = async file => {
    try { return await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
  };
  const visit = async root => {
    const requestText = await read(path.join(root, 'request.json'));
    if (requestText !== undefined) {
      const artifact = { id: path.relative(directory, root).replaceAll(path.sep, '/'), events: [] };
      for (const name of ['request', 'result']) {
        const text = name === 'request' ? requestText : await read(path.join(root, `${name}.json`));
        if (text === undefined) continue;
        try { artifact[name] = evidenceObject(text); }
        catch { warnings.push({ id: artifact.id, code: 'UNREADABLE_REQUEST_EVIDENCE', file: `${name}.json` }); }
      }
      for (const line of (await read(path.join(root, 'events.jsonl')) ?? '').split(/\r?\n/).filter(line => line.trim())) {
        try { artifact.events.push(evidenceObject(line)); }
        catch { warnings.push({ id: artifact.id, code: 'UNREADABLE_REQUEST_EVIDENCE', file: 'events.jsonl' }); }
      }
      if (selectedRoles) {
        const namespace = artifact.id.split('/')[0];
        const role = artifact.request?.role ?? artifact.request?.requestContext?.purpose ?? artifact.result?.requestContext?.purpose
          ?? (['images', 'recollection'].includes(namespace) ? namespace : undefined);
        if (!knownRoles.has(role)) {
          unassignedRequests++;
          warnings.push({ id: artifact.id, code: 'UNASSIGNED_REQUEST_ROLE' }); return;
        }
        if (!selectedRoles.has(role)) { excludedRequests++; return; }
      }
      artifacts.push(artifact); return;
    }
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) if (entry.isDirectory() && !['.request-content', 'request-content'].includes(entry.name)) await visit(path.join(root, entry.name));
  };
  const info = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (info?.isSymbolicLink() || info && !info.isDirectory()) {
    throw Object.assign(new Error('用量证据入口需要本工程普通目录'), { code: 'REQUEST_EVIDENCE_DIRECTORY_INVALID' });
  }
  if (info) await visit(path.resolve(directory));
  return { artifacts, excludedRequests, unassignedRequests, warnings, evidenceComplete: !warnings.length };
}

/** An on-demand projection for channels without a project text ledger. */
export async function loadRequestUsageSummary(directory, options) {
  const { artifacts, ...quality } = await loadRequestEvidence(directory, options);
  return { ...summarizeRequestArtifacts(artifacts), ...quality };
}

export async function loadTextRequestEvidence(directory) {
  return loadRequestEvidence(directory, { roles: ['translation', 'proofreading'] }).catch(error => {
    if (!['EACCES', 'EPERM', 'EIO', 'ENOTDIR', 'REQUEST_EVIDENCE_DIRECTORY_INVALID'].includes(error.code)) throw error;
    return { artifacts: [], excludedRequests: 0, unassignedRequests: 0, warnings: [{ code: 'REQUEST_EVIDENCE_DIRECTORY_UNAVAILABLE' }] };
  });
}

/** Read only evidence from this project's text request directories for an idempotent backfill. */
export async function loadTextRequestLedger(directory, { projectId }) {
  const { artifacts, ...quality } = await loadTextRequestEvidence(directory);
  const entries = [];
  for (const artifact of artifacts) {
    const entry = textRequestFromArtifact(artifact, projectId);
    if (entry.projectId === projectId) entries.push(entry);
    else quality.warnings.push({ id: artifact.id, code: 'REQUEST_PROJECT_MISMATCH' });
  }
  return { entries, ...quality, evidenceComplete: !quality.warnings.length };
}
export function redactRequestMaterial(value, secrets = []) {
  const redact = text => {
    let result = text;
    for (const secret of secrets.filter(item => typeof item === 'string' && item).sort((a, b) => b.length - a.length)) result = result.split(secret).join('[REDACTED]');
    result = result.replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]').replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
    result = result.replace(/("(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');
    return result.replace(/https?:\/\/[^\s"'<>\\]+/gi, candidate => {
      try {
        const url = new URL(candidate);
        let changed = false;
        if (url.username || url.password) { url.username = ''; url.password = ''; changed = true; }
        for (const key of [...url.searchParams.keys()]) if (privateField.test(key) || /(?:token|key|credential|signature)/i.test(key)) { url.searchParams.set(key, '[REDACTED]'); changed = true; }
        return changed ? url.toString() : candidate;
      } catch { return candidate; }
    });
  };
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(item => redactRequestMaterial(item, secrets));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, privateField.test(key) ? '[REDACTED]' : redactRequestMaterial(item, secrets)]));
}

function textSink(file, secrets, captured) {
  let tail = '';
  return async (text = '', final = false) => {
    tail += text;
    // Keep the last token until complete so split keys and credential URLs are redacted together.
    let boundary = final ? tail.length : Math.max(tail.lastIndexOf('\n'), tail.lastIndexOf(' '), tail.lastIndexOf('\t')) + 1;
    if (!final && /\bBearer\s+$/i.test(tail.slice(0, boundary))) boundary = tail.slice(0, boundary).search(/\bBearer\s+$/i);
    if (boundary) {
      const original = tail.slice(0, boundary), clean = redactRequestMaterial(original, secrets);
      if (clean !== original) await captured?.({ redacted: true });
      await appendFile(file, clean, 'utf8');
      await captured?.({ text: clean });
      tail = tail.slice(boundary);
    }
    if (final) await captured?.({ flush: true });
  };
}

function responseSummary(value, secrets, observedFailure) {
  const summary = {};
  if (typeof value?.fetchStarted === 'boolean') summary.fetchStarted = value.fetchStarted;
  for (const key of ['statusCode', 'finishReason', 'receivedBytes', 'requestId', 'transportRequests', 'textCharacters', 'reasoningCharacters', 'costCurrency']) {
    if (typeof value?.[key] === 'number') summary[key] = value[key];
    else if (typeof value?.[key] === 'string') summary[key] = redactRequestMaterial(value[key], secrets).slice(0, 1024);
  }
  for (const key of ['records', 'evidenceRequests', 'decisions', 'equivalences']) if (Array.isArray(value?.[key])) summary[key] = value[key].length;
  const usage = mergeUsage(value?.rawUsage, value?.usage, { fallbackRaw: observedFailure?.rawUsage, fallbackUsage: observedFailure?.usage });
  if (usage) summary.usage = usage;
  return summary;
}

function eventSummary(value, secrets) {
  const summary = responseSummary(value, secrets);
  for (const key of ['index', 'phase', 'code', 'category', 'retryAfterMs', 'until', 'terminal', 'responseModel']) {
    if (typeof value?.[key] === 'number') summary[key] = value[key];
    else if (typeof value?.[key] === 'string') summary[key] = redactRequestMaterial(value[key], secrets).slice(0, 1024);
  }
  if (value.responseModel === null) summary.responseModel = null;
  if (value.referenceCurrency === null || /^[A-Z]{3}$/.test(value.referenceCurrency ?? '')) summary.referenceCurrency = value.referenceCurrency;
  if (value.error) summary.error = errorSummary(value.error, secrets);
  if (value.dispatched === true) summary.dispatched = true;
  if (value.simulated === true) summary.simulated = true;
  for (const key of ['evidenceRounds', 'evidenceQueries', 'localPages', 'pageHits']) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) summary[key] = value[key];
  }
  if (value.reservation) {
    const { tokens, cost, currency } = value.reservation;
    if (Number.isFinite(tokens) && tokens >= 0) summary.reservedTokens = tokens;
    if (Number.isFinite(cost) && cost >= 0) summary.reservedCost = cost;
    if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) summary.reservedCurrency = currency;
  }
  return summary;
}

function errorSummary(error, secrets) {
  return Object.fromEntries(['name', 'code', 'message', 'category', 'phase', 'statusCode', 'finishReason'].flatMap(key => {
    const value = key === 'category' && error?.name === 'AbortError' ? error.category ?? 'cancelled' : error?.[key];
    return typeof value === 'string' ? [[key, redactRequestMaterial(value, secrets).slice(0, key === 'message' ? 4096 : 256)]] : typeof value === 'number' ? [[key, value]] : [];
  }));
}

/** Private request evidence lives beside the project, never in its exchange or product output. */
export async function createRequestArtifact({ directory, contentDirectory = path.join(directory, '.request-content'), requestId, request, requestContext, onLedger, secrets = [], diagnostics = false, clock = () => new Date().toISOString() }) {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(requestId)) throw new Error('请求工件需要有效 ID');
  await mkdir(directory, { recursive: true });
  const root = path.join(directory, requestId);
  await mkdir(root, { recursive: false });
  const clean = value => redactRequestMaterial(value, secrets);
  const correlation = requestContext ? Object.fromEntries(['projectId', 'adaptationRequestId', 'jobId', 'windowId', 'purpose', 'httpAttemptId', 'retryOf', 'taskId', 'logicalStepId', 'stage']
    .filter(key => typeof requestContext[key] === 'string').map(key => [key, requestContext[key]])) : undefined;
  const contentStore = requestContentStore(contentDirectory);
  const json = async (file, value) => {
    const target = path.join(root, file), temporary = `${target}.tmp`;
    await writeFile(temporary, `${JSON.stringify(clean(value), null, 2)}\n`, 'utf8'); await rename(temporary, target);
  };
  await json('request.json', await storeRequestMaterial(clean({ schema: 'pinhao-request-artifact-1', capturedAt: clock(), ...request, ...(correlation ? { requestContext: correlation } : {}) }), contentStore));
  const requestDigest = contentHash(await readFile(path.join(root, 'request.json'), 'utf8'));
  const captureHash = createHash('sha256');
  const bindingHash = textRequestBindingHash(request);
  let captureBytes = 0, captureExact = true, publishedBytes = 0, publishedAt = 0, parsedFinishReason, parsedIndex;
  const captured = async ({ text, redacted, flush }) => {
    if (redacted) captureExact = false;
    if (text !== undefined) { captureHash.update(text); captureBytes += Buffer.byteLength(text); }
    if (!redacted && !flush && captureBytes - publishedBytes < 65536 && Date.now() - publishedAt < 250) return;
    await json('capture.json', { schema: 'pinhao-text-capture-1', requestDigest, bindingHash, bytes: captureBytes,
      digest: captureHash.copy().digest('hex'), exact: captureExact, parsedFinishReason, parsedIndex });
    if (!files.includes('capture.json')) files.push('capture.json');
    publishedBytes = captureBytes; publishedAt = Date.now();
  };
  await writeFile(path.join(root, 'events.jsonl'), '', 'utf8');
  const sinks = new Map(), times = {}, files = ['request.json', 'events.jsonl'], counts = { textCharacters: 0, reasoningCharacters: 0 };
  let queue = Promise.resolve(), closed = false, finalBodyCaptured = false, finalBodyStatus = 'not-captured', toolCalls = 0, observedFailure;
  const serial = action => { const next = queue.then(action); queue = next.catch(() => {}); return next; };
  const sink = file => {
    if (!sinks.has(file)) { sinks.set(file, textSink(path.join(root, file), secrets, file === 'final.txt' ? captured : undefined)); files.push(file); }
    return sinks.get(file);
  };
  const reference = () => ({ schema: 'pinhao-request-artifact-1', id: requestId, ...(correlation ? { requestContext: correlation } : {}), directory: root, contentDirectory: path.resolve(contentDirectory), files: [...files], diagnostics, finalBodyCaptured, finalBodyStatus, toolCalls, ...times, ...counts });
  const observe = event => serial(async () => {
    if (closed) throw new Error('请求工件已结束');
    const at = event.at ?? clock(), { type, text, ...details } = event;
    const notWritten = type === 'send-not-written' && isObservedModelPreWriteFailure(event.proof)
      ? textSendNotWrittenProof(event.proof, requestId, event.index) : undefined;
    if (type === 'send-not-written' && !notWritten) return;
    if (type === 'raw-chunk') {
      if (diagnostics) await sink(`transport-${event.index ?? 1}.txt`)(String(text ?? ''));
    }
    else if (type === 'text-delta' || type === 'reasoning-delta') {
      const final = type === 'text-delta';
      const body = String(text ?? '');
      if (body.length && (final || diagnostics)) await sink(final ? 'final.txt' : 'reasoning.txt')(body);
      counts[final ? 'textCharacters' : 'reasoningCharacters'] += body.length;
      if (final && body.length) { finalBodyCaptured = true; finalBodyStatus = 'partial'; }
      if (body.length) times.firstOutputAt ??= at;
    } else if (type === 'tool-calls') {
      if (!Array.isArray(event.calls) || !event.calls.length) return;
      await json('tool-calls.json', event.calls);
      toolCalls = event.calls.length;
      if (!times.firstOutputAt || at < times.firstOutputAt) times.firstOutputAt = at;
      if (!files.includes('tool-calls.json')) files.push('tool-calls.json');
    } else {
      if (type === 'failure') observedFailure = { usage: details.usage, rawUsage: details.rawUsage };
      const timeKeys = { queued: 'queuedAt', cooldown: 'cooldownAt', prepared: 'preparedAt', send: 'sentAt', headers: 'responseAt', 'body-start': 'firstBodyAt', 'body-end': 'bodyEndedAt', parsed: 'parsedAt', accepted: 'acceptedAt' };
      if (timeKeys[type]) times[timeKeys[type]] ??= at;
      const summary = eventSummary(details, secrets);
      if (type === 'parsed' && finalBodyCaptured && typeof summary.finishReason === 'string') {
        // Seal the last buffered text token before asserting local recovery has a complete response.
        parsedFinishReason = summary.finishReason;
        parsedIndex = summary.index ?? (summary.transportRequests > 0 ? summary.transportRequests : undefined);
        await sinks.get('final.txt')('', true);
      }
      const record = clean({ type, at, ...summary, ...(diagnostics ? details : {}) });
      if (notWritten) record.proof = notWritten;
      await appendFile(path.join(root, 'events.jsonl'), `${JSON.stringify(diagnostics ? await storeRequestMaterial(record, contentStore) : record)}\n`, 'utf8');
      const index = summary.index ?? 1;
      if (type === 'queued') await onLedger?.({});
      if (type === 'send') await onLedger?.({ index, intent: true, dispatched: summary.dispatched,
        ...(summary.simulated ? { sendTerminal: 'response' } : {}) });
      if (type === 'headers') await onLedger?.({ index, headers: true, sendStatusCode: summary.statusCode });
      if (type === 'send-terminal') await onLedger?.({ index, dispatched: true, sendTerminal: summary.terminal ?? 'response',
        sendUsage: summary.usage, sendCostCurrency: summary.costCurrency });
      if (type === 'send-cancelled-before-dispatch') await onLedger?.({ index, cancelledBeforeSend: true });
      if (notWritten) await onLedger?.({ index, dispatched: true, notWritten });
      if (type === 'parsed' || type === 'failure') {
        const { usage, transportRequests, fetchStarted, statusCode, costCurrency } = summary;
        await onLedger?.({ usage, transportRequests, fetchStarted, statusCode, costCurrency, artifactFinalized: false,
          ...(type === 'failure' ? { status: 'failed', errorCategory: summary.category }
            : { transportCompleted: true, parsedSendIndex: summary.index ?? transportRequests }) });
      }
      if (type === 'evidence-processed') await onLedger?.(summary);
      if (type === 'locally-resolved') await onLedger?.({ locallyResolved: true, resolvedSendIndex: summary.index });
    }
  });
  const complete = (status, value, responseMetadata = {}) => serial(async () => {
    if (closed) return reference();
    for (const flush of sinks.values()) await flush('', true);
    closed = true; times.finishedAt = clock();
    const error = status === 'failed' ? errorSummary(value, secrets) : undefined;
    if (finalBodyCaptured) {
      const interrupted = !times.bodyEndedAt || ['transport', 'timeout', 'cancelled'].includes(value?.category);
      finalBodyStatus = status === 'received' || !interrupted ? 'complete' : 'partial';
    }
    files.push('result.json');
    const summary = responseSummary({ ...value, ...responseMetadata }, secrets, status === 'failed' ? observedFailure : undefined);
    await json('result.json', { status, ...(error ? { error } : {}), summary, ...reference() });
    const { usage, transportRequests, fetchStarted, statusCode, costCurrency, evidenceRequests } = summary;
    await onLedger?.({ status, usage, transportRequests, fetchStarted, costCurrency, artifactFinalized: true, statusCode: statusCode ?? error?.statusCode,
      errorCategory: error?.category, evidenceQueries: evidenceRequests });
    return reference();
  });
  return { observe, reference, finish: value => complete('received', value), fail: (error, responseMetadata) => complete('failed', error, responseMetadata) };
}
