import { validateModelTarget } from './model-network.mjs';
import { normalizeBaseUrl } from './model-presets.mjs';

const cacheControl = () => ({ type: 'ephemeral' });
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const thinkingBlock = ({ type, thinking, signature, data }) => {
  if (type === 'thinking' && typeof thinking === 'string' && typeof signature === 'string' && signature) return { type, thinking, signature };
  if (type === 'redacted_thinking' && typeof data === 'string') return { type, data };
};

export function anthropicHeaders(apiKey, headers) {
  const result = new Headers(headers);
  result.delete('authorization');
  result.delete('x-api-key');
  if (apiKey) result.set('x-api-key', apiKey);
  result.set('anthropic-version', '2023-06-01');
  return result;
}

export function anthropicStreamErrorStatus(type) {
  if (type === 'overloaded_error') return 529;
  if (type === 'rate_limit_error') return 429;
}

function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (Array.isArray(content) ? content : []).flatMap(part => {
    if (part?.type === 'text' && part.text) return [{ type: 'text', text: part.text }];
    if (part?.type !== 'image_url') return [];
    const url = part.image_url?.url;
    if (typeof url !== 'string') return [];
    const base64 = /^data:(image\/[^;]+);base64,(.+)$/s.exec(url);
    return [{ type: 'image', source: base64
      ? { type: 'base64', media_type: base64[1], data: base64[2] }
      : { type: 'url', url } }];
  });
}

function assistantBlocks(message, thinkingByToolCallId) {
  const calls = message.tool_calls ?? [];
  const saved = calls.map(call => thinkingByToolCallId?.get(call.id)).find(Boolean);
  const reasoning = message.thinking ?? message.reasoning_content;
  const supplied = message.anthropic_thinking ?? [
    ...(Array.isArray(message.content) ? message.content : []),
    { type: 'thinking', thinking: reasoning, signature: message.signature },
  ];
  const thinking = (saved ?? supplied).map(thinkingBlock).filter(Boolean);
  const tools = calls.map(call => {
    const args = call.function.arguments;
    const input = typeof args === 'string' ? JSON.parse(args || '{}') : args ?? {};
    if (!isRecord(input)) throw new TypeError('Anthropic tool arguments must be a JSON object');
    return { type: 'tool_use', id: call.id, name: call.function.name, input };
  });
  return [...thinking, ...contentBlocks(message.content), ...tools];
}

const cachedUserPrefixBoundaries = [
  '\n【本次需要修正的问题】\n',
  '\n【本次补充材料】\n',
  '\n【逐句锁名疑点】\n',
  '\n【已读页面收据】\n',
  '\n【累计阅读笔记】\n',
  '\n【参考文字，只读】\n',
  '\n【本批人物用语依据，只读】\n',
  '\n【待处理文字】\n',
];

function splitCachedUserText(text) {
  if (!text.startsWith('【交稿方式】\n')) return [{ type: 'text', text }];
  let cut = -1;
  for (const boundary of cachedUserPrefixBoundaries) {
    const index = text.indexOf(boundary);
    if (index >= 400 && (cut < 0 || index < cut)) cut = index;
  }
  if (cut < 0 || cut >= text.length - 1) return [{ type: 'text', text }];
  return [
    { type: 'text', text: text.slice(0, cut), cache_control: cacheControl() },
    { type: 'text', text: text.slice(cut) },
  ];
}

function formatMessages(messages, thinkingByToolCallId) {
  const turns = [], system = [];
  let cachedUserPrefix = false;
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      system.push(...contentBlocks(message.content).filter(block => block.type === 'text').map(block => block.text));
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = message.role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: typeof message.content === 'string' ? message.content : contentBlocks(message.content) }]
      : role === 'assistant' ? assistantBlocks(message, thinkingByToolCallId)
        : (!cachedUserPrefix && typeof message.content === 'string'
          ? (() => {
            const parts = splitCachedUserText(message.content);
            if (parts.length > 1) cachedUserPrefix = true;
            return parts;
          })()
          : contentBlocks(message.content));
    if (!content.length) continue;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...content);
    else turns.push({ role, content });
  }
  // Claude expects signed reasoning first in assistant turns and tool results first in user turns.
  for (const turn of turns) {
    const leading = turn.role === 'assistant' ? ['thinking', 'redacted_thinking'] : ['tool_result'];
    turn.content = [...turn.content.filter(block => leading.includes(block.type)), ...turn.content.filter(block => !leading.includes(block.type))];
  }
  return { messages: turns, ...(system.length && { system: [{ type: 'text', text: system.join('\n\n'), cache_control: cacheControl() }] }) };
}

function toolChoice(body) {
  const choice = body.tool_choice ?? 'auto';
  if (choice === 'none') return { type: 'none' };
  const parallel = body.parallel_tool_calls === false ? { disable_parallel_tool_use: true } : {};
  if (choice === 'required') return { type: 'any', ...parallel };
  if (choice?.function?.name) return { type: 'tool', name: choice.function.name, ...parallel };
  if (body.tool_choice !== undefined || body.parallel_tool_calls === false) return { type: 'auto', ...parallel };
}

const positiveInteger = value => Number.isFinite(value) && value >= 1 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value)) : undefined;

/** Translate an OpenAI-compatible payload while letting the caller own dispatch and its ledger. */
export function buildAnthropicRequest({ baseUrl, apiKey, body, headers, defaultMaxTokens = 4096, thinkingByToolCallId }) {
  const url = new URL(normalizeBaseUrl(baseUrl));
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/messages`;
  url.hash = '';
  validateModelTarget(url, baseUrl);
  const nativeHeaders = anthropicHeaders(apiKey, headers);
  nativeHeaders.set('content-type', 'application/json');
  nativeHeaders.delete('content-length');
  const { model, stream, temperature, top_p, output_config } = body;
  let { thinking } = body;
  const reasoning = ['enabled', 'adaptive'].includes(thinking?.type);
  let maxTokens = positiveInteger(body.max_tokens) ?? positiveInteger(body.max_completion_tokens) ?? positiveInteger(defaultMaxTokens) ?? 4096;
  const requestedBudget = thinking?.type === 'enabled' ? positiveInteger(thinking.budget_tokens) : undefined;
  if (requestedBudget !== undefined) {
    const budget = Math.min(Number.MAX_SAFE_INTEGER - 1, requestedBudget);
    thinking = { ...thinking, budget_tokens: budget };
    maxTokens = Math.max(maxTokens, budget + 1);
  }
  const tools = body.tools?.map(({ function: tool }) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters ?? { type: 'object', properties: {} } }));
  if (tools?.length) tools.at(-1).cache_control = cacheControl();
  const stop = typeof body.stop === 'string' ? [body.stop] : body.stop;
  return { url, headers: nativeHeaders, body: {
    model, max_tokens: maxTokens, ...formatMessages(body.messages, thinkingByToolCallId),
    ...(typeof stream === 'boolean' && { stream }),
    ...(!reasoning && { temperature, top_p }),
    ...(thinking && { thinking }), ...(output_config && { output_config }),
    ...(tools?.length && { tools, tool_choice: toolChoice(body) }),
    ...(stop?.length && { stop_sequences: stop }),
  } };
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0;
const optionalCount = value => value == null || tokenCount(value);

export function anthropicUsage(usage, { partial = false } = {}) {
  if (!isRecord(usage)) return undefined;
  const { input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output } = usage;
  const counts = [input, write, read, output];
  const hasCost = [usage.cost, usage.totalCost, usage.total_cost].some(Number.isFinite);
  if ((partial || !counts.every(optionalCount)) && !counts.some(tokenCount) && !hasCost) return undefined;
  const prompt = [input, write, read].every(optionalCount) && (!partial || tokenCount(input))
    ? (input ?? 0) + (write ?? 0) + (read ?? 0) : undefined;
  const completion = optionalCount(output) && (!partial || tokenCount(output)) ? output ?? 0 : undefined;
  return { ...usage, input_tokens: optionalCount(input) ? input : undefined, output_tokens: optionalCount(output) ? output : undefined,
    prompt_tokens: tokenCount(prompt) ? prompt : undefined, completion_tokens: completion,
    total_tokens: tokenCount(prompt + completion) ? prompt + completion : undefined,
    prompt_tokens_details: optionalCount(read) && (!partial || tokenCount(read)) ? { cached_tokens: read ?? 0 } : undefined,
    cache_read_input_tokens: optionalCount(read) ? read : undefined, cache_creation_input_tokens: optionalCount(write) ? write : undefined };
}

const finishReasons = new Map([['end_turn', 'stop'], ['stop_sequence', 'stop'], ['max_tokens', 'length'],
  ['model_context_window_exceeded', 'length'], ['tool_use', 'tool_calls'], ['refusal', 'content_filter']]);
const toolCall = (tool, args = '') => ({ id: tool.id, type: 'function', function: { name: tool.name, arguments: args } });
const refusal = stopReason => stopReason === 'refusal' ? { refusal: 'refusal' } : {};
const completionError = detail => ({ message: typeof detail?.message === 'string' ? detail.message : 'Anthropic response failed',
  type: typeof detail?.type === 'string' ? detail.type : undefined });

function rememberThinking(map, toolIds, thinking) {
  if (map && thinking.length) for (const id of toolIds) map.set(id, thinking);
}

function jsonError(detail, message) {
  return { id: message?.id, model: message?.model, object: 'chat.completion', usage: anthropicUsage(message?.usage, { partial: true }),
    error: completionError(detail), choices: [{ index: 0, finish_reason: 'error', message: { role: 'assistant', content: null } }] };
}

function jsonCompletion(message, thinkingByToolCallId) {
  if (message?.error) return jsonError(message.error, message);
  if (!Array.isArray(message?.content) || !message.content.every(isRecord) || typeof message.stop_reason !== 'string' || !message.stop_reason) {
    return jsonError({ message: 'Anthropic JSON response lacks complete message content or a stop reason' }, message);
  }
  const thinking = message.content.map(thinkingBlock).filter(Boolean);
  const tools = message.content.filter(block => block.type === 'tool_use').map(block => toolCall(block, JSON.stringify(block.input ?? {})));
  if (message.stop_reason === 'tool_use') rememberThinking(thinkingByToolCallId, tools.map(call => call.id), thinking);
  const reasoning = message.content.filter(block => block.type === 'thinking').map(block => block.thinking).join('');
  const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('');
  return {
    id: message.id, model: message.model, object: 'chat.completion', usage: anthropicUsage(message.usage),
    choices: [{ index: 0, finish_reason: finishReasons.get(message.stop_reason) ?? message.stop_reason ?? 'unknown', message: {
      role: 'assistant', content: content || null, ...refusal(message.stop_reason),
      ...(reasoning && { reasoning_content: reasoning }),
      ...(thinking.length && { anthropic_thinking: thinking }), ...(tools.length && { tool_calls: tools }),
    } }],
  };
}

function sseCompletion(thinkingByToolCallId) {
  const blocks = new Map(), toolIds = [], signed = [];
  let id, model, usage, stopReason, started = false, stopped = false, eventName, eventData = [];
  const chunk = (delta, finishReason = null, extra) => `data: ${JSON.stringify({ id, model, object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`;
  const end = (emit, error) => {
    stopped = true;
    if (error) emit(chunk({}, 'error', { error }));
    else {
      if (stopReason === 'tool_use') rememberThinking(thinkingByToolCallId, toolIds, signed);
      emit(chunk(refusal(stopReason), finishReasons.get(stopReason) ?? stopReason ?? 'unknown', { usage: anthropicUsage(usage) }));
    }
    emit('data: [DONE]\n\n');
  };
  const updateUsage = fields => {
    if (isRecord(fields)) usage = { ...fields, ...usage, ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null)) };
  };
  const start = (index, block, emit) => {
    const current = { block: { ...block } };
    blocks.set(index, current);
    if (block.type === 'tool_use') {
      current.toolIndex = toolIds.length;
      toolIds.push(block.id);
      emit(chunk({ tool_calls: [{ index: current.toolIndex, ...toolCall(block) }] }));
    } else if (block.type === 'thinking' && block.thinking) emit(chunk({ reasoning_content: block.thinking }));
    else if (block.type === 'text' && block.text) emit(chunk({ content: block.text }));
  };
  const delta = (index, part, emit) => {
    const current = blocks.get(index);
    switch (part.type) {
      case 'text_delta': emit(chunk({ content: part.text })); break;
      case 'thinking_delta':
        if (current) current.block.thinking = (current.block.thinking ?? '') + part.thinking;
        emit(chunk({ reasoning_content: part.thinking }));
        break;
      case 'signature_delta': if (current) current.block.signature = (current.block.signature ?? '') + part.signature; break;
      case 'input_json_delta':
        if (current?.toolIndex !== undefined) {
          current.receivedInput = true;
          emit(chunk({ tool_calls: [{ index: current.toolIndex, function: { arguments: part.partial_json } }] }));
        }
        break;
    }
  };
  const stop = (index, emit) => {
    const current = blocks.get(index);
    if (!current) return;
    blocks.delete(index);
    if (current.toolIndex !== undefined && !current.receivedInput) {
      emit(chunk({ tool_calls: [{ index: current.toolIndex, function: { arguments: JSON.stringify(current.block.input ?? {}) } }] }));
    }
    const thinking = thinkingBlock(current.block);
    if (thinking) { signed.push(thinking); emit(chunk({ anthropic_thinking: [thinking] })); }
  };
  const dispatch = (name, data, emit) => {
    switch (data.type ?? name) {
      case 'ping': emit(': ping\n\n'); break;
      case 'message_start':
        if (started) throw new Error('Repeated message_start');
        started = true;
        ({ id, model } = data.message);
        updateUsage(data.message.usage);
        emit(chunk({ role: 'assistant' }, null, { usage: anthropicUsage(usage, { partial: true }) }));
        break;
      case 'content_block_start': start(data.index, data.content_block, emit); break;
      case 'content_block_delta': delta(data.index, data.delta, emit); break;
      case 'content_block_stop': stop(data.index, emit); break;
      case 'message_delta':
        stopReason = data.delta?.stop_reason ?? stopReason;
        updateUsage(data.usage);
        if (data.usage) emit(chunk({}, null, { usage: anthropicUsage(usage, { partial: true }) }));
        break;
      case 'message_stop':
        if (!started || blocks.size || typeof stopReason !== 'string' || !stopReason) {
          end(emit, { message: 'Anthropic response stream ended without a complete message or stop reason' });
        } else end(emit);
        break;
      case 'error': end(emit, completionError(data.error)); break;
    }
  };
  function line(value, emit) {
    if (stopped) return;
    if (!value) {
      const name = eventName, data = eventData.join('\n');
      eventName = undefined; eventData = [];
      if (data) {
        try { dispatch(name, JSON.parse(data), emit); }
        catch { end(emit, { message: 'Anthropic response stream contains a malformed event' }); }
      }
      return;
    }
    if (value.startsWith(':')) { emit(': ping\n\n'); return; }
    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    const raw = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') eventName = raw;
    if (field === 'data') eventData.push(raw);
  }
  return { line, finish(emit) {
    line('', emit);
    if (!stopped) end(emit, { message: 'Anthropic response stream ended before message_stop' });
  } };
}

/** Keep HTTP rejections and transport metadata available to the shared compatibility path. */
export function adaptAnthropicResponse(response, { thinkingByToolCallId, onChunk } = {}) {
  if (!response.ok || !response.body) return response;
  const headers = new Headers(response.headers), contentType = headers.get('content-type') ?? '';
  const sse = /^text\/event-stream(?:\s*;|$)/i.test(contentType) ? sseCompletion(thinkingByToolCallId) : undefined;
  const json = /^application\/(?:[^;]+\+)?json(?:\s*;|$)/i.test(contentType);
  if (!sse) headers.set('content-type', 'application/json');
  headers.delete('content-length'); headers.delete('content-encoding');
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  let tail = '';
  function receive(text, output, final = false) {
    if (sse || json) tail += text;
    const emit = value => output.enqueue(encoder.encode(value));
    if (sse) {
      // SSE accepts LF, CRLF and CR. Defer a trailing CR until the next byte is available.
      const lines = /\r\n|\n|\r(?!$)/g;
      let start = 0;
      for (const newline of tail.matchAll(lines)) {
        sse.line(tail.slice(start, newline.index), emit);
        start = newline.index + newline[0].length;
      }
      tail = tail.slice(start);
      if (final) { sse.line(tail.replace(/\r$/, ''), emit); sse.finish(emit); }
    } else if (final) {
      let message;
      if (json) try { message = JSON.parse(tail); } catch { /* Keep invalid bytes out of the client error. */ }
      const completion = message !== undefined ? jsonCompletion(message, thinkingByToolCallId)
        : jsonError({ message: json ? 'Anthropic response contains invalid JSON' : 'Anthropic response has an unsupported content type' });
      emit(JSON.stringify(completion));
    }
  }
  const body = response.body.pipeThrough(new TransformStream({
    transform(chunk, output) { onChunk?.(chunk); receive(decoder.decode(chunk, { stream: true }), output); },
    flush(output) { receive(decoder.decode(), output, true); },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
