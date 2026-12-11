import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequestArtifact } from '../core/request-artifacts.mjs';
import { rejectsStream, fieldRejected, markFieldRejected, modelCompatibilityKey, modelConnectionKey, sharedCooldown, acquireModelRequestSlot, nextReasoningFallback } from '../core/provider.mjs';
import { providerCapacityFailure } from '../core/request-recovery.mjs';
import { recordUsage } from '../core/usage.mjs';
import { applyModelReasoning, reasoningPreference, rejectsReasoningParam } from '../core/model-reasoning.mjs';
import { resolveConnectionProtocol } from '../core/model-presets.mjs';
import { fetchModel, validateModelTarget } from '../core/model-network.mjs';
import { adaptAnthropicResponse, anthropicStreamErrorStatus, buildAnthropicRequest } from '../core/anthropic-adapter.mjs';

const stamp = () => new Date().toISOString();
const isJson = response => /^application\/(?:[^;]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '');

// Other technical channels retain their existing fuse. DSH supplies its effective model capacity.
const OUTPUT_TOKEN_LIMIT = 65536;
const MIN_LEGACY_THINKING_BUDGET = 1024;
const BACKOFF_STATUS = [429, 500, 502, 503, 504];
const confirmedOutputLimits = new Map();
const confirmedReasoningFallbacks = new Map();
const outputTiers = [32768, 16384, 8192, 4096, 2048, 1024];
const unsupportedCeiling = /\b(?:unsupported|unknown|unrecognized|unexpected)\s+(?:(?:request|keyword)\s+)?(?:(?:parameter|field|argument)(?:\s+supplied)?\s*[:=]?\s*)?['"]?max_tokens\b|\bmax_tokens\b['"]?(?:\s+(?:field|parameter))?\s+(?:is\s+)?(?:unsupported|not (?:supported|allowed|permitted))\b|\bdoes not support\s+['"]?max_tokens\b/i;

function providerError(raw) {
  try { const parsed = JSON.parse(raw); return parsed?.error ?? parsed; } catch { return raw; }
}

function withoutStreaming(body) {
  const { stream_options, ...rest } = body;
  return { ...rest, stream: false };
}

function lowerOutputLimit(error, field, current) {
  if (!Number.isSafeInteger(current) || current < 2) return;
  const message = typeof error === 'string' ? error : String(error?.message ?? '');
  if (error?.param ? error.param !== field : !message.toLowerCase().includes(field)) return;
  // Prompt + completion overflows belong to SDK compaction, never to the model capability cache.
  if (/context[_ -](?:length|window|limit|size)|(?:input|prompt)[_ -](?:length|too[_ -]long)|上下文|输入.{0,8}(?:太长|过长)/i.test(message + ' ' + (error?.code ?? ''))) return;
  const bound = message.match(/\bmax_tokens\s*:\s*\d[\d,]*\s*>\s*(\d[\d,]*),\s*which is the maximum allowed number of output tokens\b/i)
    ?? message.match(/(?:at most|up to|limited to|less than or equal to|(?:cannot|must not) be (?:greater|higher|more) than|<=|≤)\s*(\d[\d,]*)/i)
    ?? message.match(/\bmaximum(?: allowed)?(?: (?:output|completion) tokens| value)?(?: is| of)?\s*[:=]?\s*(\d[\d,]*)/i)
    ?? message.match(/(?:最大(?:允许)?(?:输出)?(?:值|长度|数量)?|上限)\s*(?:为|是)?\s*[:：]?\s*(\d[\d,]*)/)
    ?? message.match(/(?:\[\s*\d+\s*,|\bbetween\s+\d+\s+and)\s*(\d[\d,]*)/i);
  if (bound) {
    const limit = Number(bound[1].replaceAll(',', ''));
    return Number.isSafeInteger(limit) && limit > 1 && limit < current ? limit : undefined;
  }
  if (/\b(?:too (?:large|high)|exceeds?|exceeded|above (?:the )?maximum|upper limit|greater than (?:the )?(?:allowed|maximum)|over (?:the )?(?:maximum|limit)|too many (?:output|completion) tokens)\b|(?:超出|超过).{0,20}(?:上限|限制|最大)|(?:值|输出).{0,4}过大/i.test(message)) {
    return outputTiers.find(limit => limit < current);
  }
}

// Preserve the original bytes when the caller already supplies a supported request.
function withOutputCeiling(input, body, host, connection, defaultOutputTokens, anthropic) {
  if (!Array.isArray(body?.messages)) return { input, body };
  const reasoned = anthropic ? body : applyModelReasoning(body, connection);
  const next = { ...reasoned };
  let ceiling = false;
  if (anthropic) {
    next.max_tokens = next.max_tokens ?? next.max_completion_tokens ?? defaultOutputTokens;
    delete next.max_completion_tokens;
  } else if (next.max_tokens === undefined && next.max_completion_tokens === undefined && !fieldRejected(host, 'ceiling')) {
    next.max_tokens = defaultOutputTokens; ceiling = true;
  }
  const field = next.max_tokens != null ? 'max_tokens' : 'max_completion_tokens';
  const limit = confirmedOutputLimits.get(host);
  if (Number.isSafeInteger(next[field]) && next[field] > limit) next[field] = limit;
  const changed = reasoned !== body || next[field] !== body[field];
  return { input: changed ? { ...input, body: JSON.stringify(next) } : input, body: next, ceiling, field };
}

async function abortable(operation, signal) {
  signal.throwIfAborted();
  let aborted;
  try {
    // A fetch implementation can abort synchronously before returning its rejected
    // promise. Install both consumers before creating the fetch/read operation.
    return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }), new Promise((_, reject) => {
      aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', aborted); }
}

/** Capture HTTP evidence without charging local persistence time to the network deadline. */
// Observed technical requests need ~130s of silence-tolerant waiting; a 120s idle window killed them
// just before they answered. The idle window is the deadlock guard, the total caps one stream.
export function createTechnicalTransport({ directory, contentDirectory, connection, requestContext, projectForModel, secrets = [], diagnostics = false, signal: signalForCall, fetchImpl = fetchModel,
  role = 'technical', model, onWait, onSendIntent, onModelPresented, defaultOutputTokens = OUTPUT_TOKEN_LIMIT, requestTimeoutMs = 300000, requestTotalTimeoutMs = 900000,
  maxResponseBytes = 32 * 1024 * 1024, artifactFactory = createRequestArtifact } = {}) {
  for (const value of [requestTimeoutMs, requestTotalTimeoutMs]) if (!Number.isSafeInteger(value) || value < 1) throw new Error('技术模型请求超时需要有效的毫秒数');
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) throw new Error('Invalid response byte bound');
  const nonStreamingEndpoints = new Set();
  const pending = new Set(), records = [], responseCompletions = new WeakMap();
  const protocol = resolveConnectionProtocol(connection), anthropic = protocol === 'anthropic';
  const reasoning = anthropic ? reasoningPreference(connection).reasoning : undefined;
  const apiKey = anthropic ? connection?.apiKey ?? secrets[0] : secrets[0];
  const thinkingByToolCallId = anthropic ? new Map() : undefined;
  let lastFailure, persistenceError;
  const send = async (url, input, key, retryOf, nativeRequest) => {
    if (persistenceError) throw persistenceError;
    if (nativeRequest) url = validateModelTarget(nativeRequest.url, connection.baseUrl);
    const preparationStartedAt = stamp(), completion = Promise.withResolvers();
    pending.add(completion.promise);
    let material = input.body, artifact, reader, idleTimer, totalTimer, releaseSlot, settled = false, captureError, headersReceived = false;
    let receivedBytes = 0, tail = '', finishReason, streaming = false, statusCode, wireUsage, upstreamFailure, firstToolAt;
    const httpAttemptId = `technical-${randomUUID()}`, responseCompletion = { complete: false };
    let context, reservation, fetchStarted = false;
    const decoder = new TextDecoder(), controller = new AbortController(), writes = new Set(), toolCalls = new Map();
    const callerSignal = typeof signalForCall === 'function' ? signalForCall() : signalForCall;
    const signal = AbortSignal.any([controller.signal, input.signal, callerSignal].filter(Boolean));
    try { if (typeof material === 'string') material = JSON.parse(material); } catch {}
    const sentBody = nativeRequest?.body ?? material;
    const observe = event => {
      // Timestamp at the event, before queued disk writes or unrelated progress callbacks.
      const write = artifact?.observe({ at: stamp(), ...event });
      if (write) { writes.add(write); write.then(() => writes.delete(write), error => { captureError ??= error; writes.delete(write); }); }
    };
    const cleanup = () => { clearTimeout(idleTimer); clearTimeout(totalTimer); signal.removeEventListener('abort', onAbort); };
    const complete = async error => {
      if (settled) return completion.promise;
      settled = true; cleanup();
      // Billing is recorded once per send, in the shared shape every channel uses. A failed attempt
      // already paid for its prompt, so its usage is kept too.
      if (wireUsage) recordUsage({ role, model: material?.model ?? model, usage: wireUsage, outcome: error ? 'failed' : 'succeeded' });
      let reference;
      try {
        if (toolCalls.size) observe({ type: 'tool-calls', at: firstToolAt, calls: [...toolCalls.values()] });
        await Promise.allSettled([...writes]);
        const metadata = { statusCode, finishReason, receivedBytes, fetchStarted, ...(wireUsage ? { usage: wireUsage } : {}) };
        const failure = error ?? captureError;
        if (artifact) {
          reference = failure ? await artifact.fail({ name: failure.name, message: failure.message, code: failure.code, category: failure.category, phase: failure.phase, ...metadata }) : await artifact.finish(metadata);
          records.push(reference);
        }
      } catch (error) { persistenceError ??= error; }
      finally {
        try {
          if (reservation) context.owner.settle(httpAttemptId, { fetchStarted,
            outcome: error || captureError || statusCode >= 400 ? 'failed' : 'succeeded',
            usage: wireUsage, statusCode, finishReason, artifact: reference?.id, error: error ?? captureError });
        } catch (error) { persistenceError ??= error; }
        releaseSlot?.(); pending.delete(completion.promise); completion.resolve();
      }
    };
    const onAbort = () => {
      const error = controller.signal.reason ?? upstreamFailure ?? signal.reason;
      if (controller.signal.aborted) lastFailure = error;
      reader?.cancel(signal.reason).catch(() => {});
      void complete(error);
    };
    const expire = phase => {
      const error = Object.assign(new Error(phase === 'total' ? '技术模型单次请求达到总时限，已保存进度' : '技术模型响应等待超时，已保存进度'),
        { code: 'TECHNICAL_REQUEST_TIMEOUT', phase, requestTimeoutMs, requestTotalTimeoutMs });
      controller.abort(error);
    };
    const refreshIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire(headersReceived ? 'body-idle' : 'headers'), requestTimeoutMs);
      idleTimer.unref?.();
    };
    const observeBytes = length => {
      if (!length) return;
      if (!receivedBytes) observe({ type: 'body-start' });
      receivedBytes += length;
      if (receivedBytes > maxResponseBytes) {
        const error = Object.assign(new Error('技术模型响应超过本机接收大小限制，已停止接收'), { code: 'RESPONSE_SIZE_LIMIT' });
        controller.abort(error);
        throw error;
      }
      refreshIdle();
    };
    const observeFinish = (choice, response) => {
      finishReason = choice?.finish_reason ?? finishReason;
      if (upstreamFailure) return;
      if (choice?.finish_reason === 'content_filter' || choice?.delta?.refusal || choice?.message?.refusal) {
        upstreamFailure = Object.assign(new Error('技术模型明确拒绝了本轮请求，已保存进度'),
          { code: 'MODEL_REFUSAL', category: 'model_refusal', statusCode });
        lastFailure = upstreamFailure;
        return;
      }
      if (choice?.finish_reason !== 'error') return;
      const detail = response.error ?? choice.error;
      const errorStatus = anthropic ? anthropicStreamErrorStatus(detail?.type) : undefined;
      upstreamFailure = Object.assign(new Error(`技术模型接口返回错误，未完成本次响应，已保存进度${detail?.message ? `：${detail.message}` : ''}`),
        { code: 'MODEL_UPSTREAM_ERROR', finishReason: 'error', statusCode: errorStatus ?? statusCode, ...(detail ? { providerError: detail } : {}) });
      if (errorStatus) sharedCooldown.defer(key, upstreamFailure);
      lastFailure = upstreamFailure;
      observe({ type: 'upstream-error', error: { code: upstreamFailure.code, message: upstreamFailure.message, finishReason: 'error', ...(detail ? { providerError: detail } : {}) } });
    };
    const consumeToolCalls = calls => {
      for (const [position, part] of (calls ?? []).entries()) {
        firstToolAt ??= stamp();
        const index = part.index ?? position;
        const call = toolCalls.get(index) ?? { index, function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        if (part.type) call.type = part.type;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
        toolCalls.set(index, call);
      }
    };
    const consumeLine = line => {
      if (line.trim() === 'data: [DONE]') { responseCompletion.complete = true; return; }
      if (!line.startsWith('data:')) return;
      try {
        const event = JSON.parse(line.slice(5)), choice = event.choices?.[0];
        if (event.usage) wireUsage = event.usage;
        if (choice?.delta?.content) observe({ type: 'text-delta', text: choice.delta.content });
        if (choice?.delta?.reasoning_content) observe({ type: 'reasoning-delta', text: choice.delta.reasoning_content });
        consumeToolCalls(choice?.delta?.tool_calls);
        observeFinish(choice, event);
      } catch { /* The SDK reports malformed response data. */ }
    };
    const capture = (text, final = false) => {
      // Billing and finish reason are read even without an artifact directory: usage accounting must
      // not depend on whether request evidence was persisted for this call.
      if (text) observe({ type: 'raw-chunk', index: 1, text });
      tail += text;
      if (streaming) {
        let end;
        while ((end = tail.indexOf('\n')) >= 0) { consumeLine(tail.slice(0, end)); tail = tail.slice(end + 1); }
        if (final && tail) consumeLine(tail);
      } else if (final) {
        try {
          const completion = JSON.parse(tail), choice = completion.choices?.[0];
          if (completion.usage) wireUsage = completion.usage;
          if (choice?.message?.content) observe({ type: 'text-delta', text: choice.message.content });
          if (choice?.message?.reasoning_content) observe({ type: 'reasoning-delta', text: choice.message.reasoning_content });
          consumeToolCalls(choice?.message?.tool_calls);
          observeFinish(choice, completion);
        } catch { /* The SDK reports malformed response data. */ }
      }
    };
    try {
      signal.throwIfAborted();
      let waited = false;
      releaseSlot = await acquireModelRequestSlot({ key, signal, onWait: notice => { waited = true; return onWait?.({ phase: 'waiting-provider', ...notice }); } });
      if (waited) await onWait?.({ phase: 'requesting', retryAfterMs: 0 });
      context = typeof requestContext === 'function' ? requestContext() : requestContext;
      if (context?.owner) {
        const identity = context.owner.snapshot();
        if (context.projectId !== undefined && context.projectId !== identity.projectId
            || context.adaptationRequestId !== undefined && context.adaptationRequestId !== identity.adaptationRequestId) throw new Error('Technical HTTP budget owner does not match the host request');
        reservation = context.owner.reserve({ ...context, httpAttemptId, retryOf: retryOf ?? context.retryOf,
          artifactDirectory: directory ? path.join(directory, httpAttemptId) : undefined });
      }
      artifact = directory ? await artifactFactory({ directory, contentDirectory, requestId: httpAttemptId, requestContext: reservation,
        request: { preparationStartedAt, url: String(url), body: sentBody }, secrets, diagnostics }) : null;
      await onSendIntent?.(httpAttemptId);
      signal.throwIfAborted();
      observe({ type: 'prepared' });
      signal.addEventListener('abort', onAbort, { once: true });
      lastFailure = undefined;
      observe({ type: 'send', index: 1, url: String(url), body: sentBody });
      refreshIdle();
      totalTimer = setTimeout(() => expire('total'), requestTotalTimeoutMs); totalTimer.unref?.();
      if (reservation) context.owner.markSent(httpAttemptId);
      let response = await abortable(async () => {
        const options = { ...input, signal, redirect: 'manual' };
        if (nativeRequest) { options.method = 'POST'; options.headers = nativeRequest.headers; options.body = JSON.stringify(sentBody); }
        fetchStarted = true;
        const sent = nativeRequest ? fetchImpl(url, options, { requestId: httpAttemptId, sendIndex: 1,
          onPreWriteFailure: proof => observe({ type: 'send-not-written', index: 1, proof }) }) : fetchImpl(url, options);
        const presented = onModelPresented?.({ modelRequestId: httpAttemptId, messages: material?.messages ?? [] });
        return (await Promise.all([sent, presented]))[0];
      }, signal);
      statusCode = response.status;
      headersReceived = true; refreshIdle();
      observe({ type: 'headers', statusCode: response.status,
        requestId: response.headers.get('x-request-id') ?? (nativeRequest ? response.headers.get('request-id') : undefined) });
      let nativeBodyObserved = false;
      if (nativeRequest) response = adaptAnthropicResponse(response, { thinkingByToolCallId,
        onChunk: chunk => { nativeBodyObserved = true; observeBytes(chunk.byteLength); } });
      streaming = response.headers.get('content-type')?.includes('text/event-stream');
      if (!response.body) { responseCompletion.complete = true; observe({ type: 'body-end', receivedBytes }); await complete(); return { response, httpAttemptId, responseCompletion }; }
      reader = response.body.getReader();
      const body = new ReadableStream({
        async pull(output) {
          try {
            const { value, done } = await abortable(() => reader.read(), signal);
            if (done) {
              capture(decoder.decode(), true); responseCompletion.complete = true; observe({ type: 'body-end', receivedBytes });
              await complete(upstreamFailure);
              if (upstreamFailure) output.error(upstreamFailure); else output.close();
              return;
            }
            if (!nativeBodyObserved) observeBytes(value.byteLength);
            capture(decoder.decode(value, { stream: true }));
            output.enqueue(value);
          } catch (error) { await complete(error); output.error(error); }
        },
        cancel(reason) { const error = upstreamFailure ?? (reason instanceof Error ? reason : new Error('技术模型请求已取消')); controller.abort(error); return reader.cancel(reason).catch(() => {}); },
      });
      response = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      return { response, httpAttemptId, responseCompletion };
    } catch (error) { await complete(error); throw error; }
  };
  const request = async (url, input = {}) => {
    validateModelTarget(url, connection?.baseUrl);
    let material;
    if (projectForModel) {
      // Every retry and protocol adapter below starts with the same model-visible material.
      material = projectForModel(JSON.parse(input.body));
      input = { ...input, body: JSON.stringify(material) };
    } else { try { material = JSON.parse(input.body); } catch {} }
    const host = modelCompatibilityKey({ url, protocol: connection ? protocol : undefined,
      ...(anthropic && { baseUrl: connection.baseUrl }), model: material?.model ?? connection?.model ?? model });
    const key = modelConnectionKey({ url, model: material?.model ?? model, apiKey });
    // The same backoff the translation channel obeys: a technical or recollection request waits
    // behind a 429 that any channel on this connection already recorded.
    const prepared = withOutputCeiling(input, material, host, connection, defaultOutputTokens, anthropic);
    const allowsLegacy = body => reasoning === 'enabled' && body?.max_tokens >= MIN_LEGACY_THINKING_BUDGET + 1;
    const reasoningKey = body => JSON.stringify([host, reasoning, allowsLegacy(body)]);
    let reasoningFallback = anthropic ? confirmedReasoningFallbacks.get(reasoningKey(prepared.body)) : undefined;
    const dispatch = (sdkInput, body, retryOf) => {
      const nativeRequest = anthropic ? buildAnthropicRequest({ baseUrl: connection.baseUrl, apiKey, headers: sdkInput.headers,
        body: applyModelReasoning(body, connection, { fallback: reasoningFallback }), defaultMaxTokens: defaultOutputTokens,
        thinkingByToolCallId }) : undefined;
      return send(url, sdkInput, key, retryOf, nativeRequest);
    };
    let body = prepared.body, firstInput = prepared.input;
    if (body?.stream && nonStreamingEndpoints.has(host)) {
      body = withoutStreaming(body);
      firstInput = { ...firstInput, body: JSON.stringify(body) };
    }
    let sent = await dispatch(firstInput, body), response = sent.response;
    let negotiated, reductions = 0, streamRejected = false;
    while ([400, 422].includes(response.status)) {
      const raw = await response.clone().text();
      const error = providerError(raw);
      const upstream = error?.metadata?.raw ? providerError(error.metadata.raw) : error;
      const field = prepared.field;
      const lower = response.status === 400 && field && reductions < outputTiers.length ? lowerOutputLimit(upstream, field, body[field]) : undefined;
      const message = typeof upstream === 'string' ? upstream : String(upstream?.message ?? '');
      if (lower !== undefined) {
        negotiated = lower; reductions++;
        body = { ...body, [field]: lower };
        if (reasoningFallback === 'legacy-enabled' && !allowsLegacy(body)) reasoningFallback = 'omit';
      } else if (prepared.ceiling && body.max_tokens !== undefined && unsupportedCeiling.test(message)) {
        markFieldRejected(host, 'ceiling');
        body = { ...body }; delete body.max_tokens; negotiated = undefined;
      } else if (body?.stream && rejectsStream(raw)) {
        body = withoutStreaming(body);
        streamRejected = true;
      } else if (anthropic && reasoning && rejectsReasoningParam(raw)) {
        const fallback = nextReasoningFallback(reasoning, reasoningFallback, protocol, { allowLegacy: allowsLegacy(body) });
        if (!fallback || fallback === reasoningFallback) break;
        reasoningFallback = fallback;
      } else break;
      sent = await dispatch({ ...input, body: JSON.stringify(body) }, body, sent.httpAttemptId); response = sent.response;
    }
    if (response.ok && negotiated !== undefined) confirmedOutputLimits.set(host, Math.min(confirmedOutputLimits.get(host) ?? Infinity, negotiated));
    if (response.ok && reasoningFallback) confirmedReasoningFallbacks.set(reasoningKey(body), reasoningFallback);
    if (response.status === 402) {
      const failure = providerCapacityFailure({ statusCode: response.status, responseHeaders: response.headers, body: await response.clone().text() });
      if (failure) { lastFailure = failure; sharedCooldown.defer(key, failure); }
    }
    if (BACKOFF_STATUS.includes(response.status) || (anthropic && response.status === 529)) sharedCooldown.defer(key, { responseHeaders: new Headers(response.headers) });
    // A compatible server may return its successful JSON completion despite stream:true.
    // Reuse that response rather than issuing the model request a second time.
    if (material?.stream && response.ok && isJson(response)) {
      const completion = await response.json();
      const chunk = { ...completion, object: 'chat.completion.chunk', choices: completion.choices?.map(({ message, ...choice }) => {
        const delta = message ?? {};
        if (anthropic && delta.tool_calls) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
        return { ...choice, delta, finish_reason: choice.finish_reason ?? 'unknown' };
      }) };
      const headers = new Headers(response.headers);
      headers.set('content-type', 'text/event-stream'); headers.delete('content-length'); headers.delete('content-encoding');
      response = new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: response.status, headers });
      if (streamRejected && completion.choices?.[0]?.message) nonStreamingEndpoints.add(host);
    }
    responseCompletions.set(response, sent.responseCompletion);
    return response;
  };
  return { fetch: request, responseComplete: response => responseCompletions.get(response)?.complete === true,
    failure: () => lastFailure, flush: async () => { await Promise.all([...pending]); if (persistenceError) throw persistenceError; return [...records]; } };
}
