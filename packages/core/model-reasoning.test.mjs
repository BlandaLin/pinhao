import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { applyModelReasoning, modelConnectionIdentityFields, reasoningPreference, rejectsReasoningParam, resolveReasoningProtocol } from './model-reasoning.mjs';
import { inferPresetByBaseUrl, isLocalBaseUrl, MODEL_PROVIDER_PRESETS, resolveConnectionProtocol } from './model-presets.mjs';
import { sdkProvider } from './provider.mjs';
import { createTechnicalTransport } from '../technical/model-transport.mjs';

async function endpoint(t, respond) {
  const requests = [], upstream = fetch;
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw); requests.push(body);
    response.setHeader('content-type', 'application/json');
    if (respond) return respond(response, body, requests.length);
    response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"records":[]}', reasoning_content: 'Neutral retained reasoning.' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.ok(['openrouter.ai', 'api.deepseek.com'].includes(new URL(url).hostname));
    return upstream(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, options);
  });
  return requests;
}

test('default reasoning leaves request bodies and retry identities untouched; unsupported explicit modes fail closed', () => {
  const body = { messages: [{ role: 'user', content: 'Neutral text.' }], reasoning: { effort: 'low' } };
  for (const reasoning of [undefined, 'auto']) {
    const connection = { baseUrl: 'http://127.0.0.1/v1', reasoning };
    assert.equal(applyModelReasoning(body, connection), body);
    assert.deepEqual(reasoningPreference(connection), {});
  }
  for (const baseUrl of ['http://127.0.0.1/v1', 'https://openrouter.ai.example/v1', 'https://example.com/openrouter.ai']) {
    assert.throws(() => applyModelReasoning(body, { baseUrl, reasoning: 'disabled' }), { code: 'MODEL_REASONING_UNSUPPORTED' });
  }
  assert.throws(() => reasoningPreference({ reasoning: 'hide' }), /模型推理请选择/);
});

test('all 19 OpenAI-compatible presets infer their dialect from exact hostnames and local ports', () => {
  const presets = [
    ['deepseek', 'https://api.deepseek.com', 'thinking-object'],
    ['dashscope-cn', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'enable-thinking'],
    ['volcengine-ark', 'https://ark.cn-beijing.volces.com/api/v3', 'thinking-object'],
    ['bigmodel-cn', 'https://open.bigmodel.cn/api/paas/v4', 'thinking-object'],
    ['siliconflow-cn', 'https://api.siliconflow.cn/v1', 'enable-thinking'],
    ['moonshot-cn', 'https://api.moonshot.cn/v1', 'thinking-object'],
    ['minimax-cn', 'https://api.minimaxi.com/v1', 'reasoning-effort'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'openrouter'],
    ['openai', 'https://api.openai.com/v1', 'reasoning-effort'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'reasoning-effort'],
    ['xai', 'https://api.x.ai/v1', 'reasoning-effort'],
    ['dashscope-intl', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'enable-thinking'],
    ['z-ai', 'https://api.z.ai/api/paas/v4', 'thinking-object'],
    ['siliconflow-intl', 'https://api.siliconflow.com/v1', 'enable-thinking'],
    ['moonshot-intl', 'https://api.moonshot.ai/v1', 'thinking-object'],
    ['minimax-intl', 'https://api.minimax.io/v1', 'reasoning-effort'],
    ['ollama', 'http://localhost:11434/v1', 'reasoning-effort'],
    ['lmstudio', 'http://localhost:1234/v1', 'chat-template-kwargs'],
    ['vllm', 'http://localhost:8000/v1', 'chat-template-kwargs'],
  ];
  assert.ok(Object.isFrozen(MODEL_PROVIDER_PRESETS));
  const compatible = MODEL_PROVIDER_PRESETS.filter(preset => preset.protocol === 'openai-compatible');
  assert.equal(compatible.length, presets.length);
  for (const [index, [id, url, reasoningProtocol]] of presets.entries()) {
    const group = index < 7 ? 'china' : index < 16 ? 'global' : 'local';
    const preset = inferPresetByBaseUrl(`${url}/chat/completions`);
    assert.equal(preset, compatible[index]);
    assert.equal(preset.id, id);
    assert.equal(preset.baseUrl, url);
    assert.equal(preset.group, group);
    assert.equal(preset.protocol, 'openai-compatible');
    assert.equal(preset.supportsModelList, true);
    assert.equal(preset.requiresKey, group !== 'local');
    assert.ok(preset.placeholderModel && preset.hostnames.includes(new URL(url).hostname));
    assert.equal(resolveReasoningProtocol({ baseUrl: url, reasoningProtocol: 'auto' }), reasoningProtocol);
  }
  assert.equal(inferPresetByBaseUrl('http://127.19.0.5:11434/v1')?.id, 'ollama');
  assert.equal(inferPresetByBaseUrl('http://[::1]:1234/v1')?.id, 'lmstudio');
  assert.equal(inferPresetByBaseUrl('http://localhost:8001/v1'), undefined);
  assert.equal(inferPresetByBaseUrl('http://localhost.example.com:8000/v1'), undefined);
  assert.equal(inferPresetByBaseUrl('https://api.deepseek.com.evil.test/chat/completions'), undefined);
  assert.equal(inferPresetByBaseUrl('ftp://openrouter.ai'), undefined);
  for (const url of ['http://localhost:8888', 'http://127.200.0.3', 'http://[::1]/gateway']) assert.equal(isLocalBaseUrl(url), true);
  for (const url of ['http://localhost.evil.test', 'http://127.0.0.1.evil.test', 'http://192.168.0.10', 'http://local@localhost', 'bad url']) assert.equal(isLocalBaseUrl(url), false);
});

test('native Anthropic protocol is inferred only on its preset host or selected explicitly', () => {
  const baseUrl = 'https://api.anthropic.com/v1';
  const preset = inferPresetByBaseUrl(`${baseUrl}/messages`);
  assert.deepEqual(preset, { id: 'anthropic', name: 'Anthropic Claude', group: 'global', protocol: 'anthropic',
    baseUrl, hostnames: ['api.anthropic.com'], reasoningProtocol: 'anthropic', requiresKey: true,
    supportsModelList: true, placeholderModel: 'claude-sonnet-4-6' });
  assert.equal(resolveConnectionProtocol({ baseUrl }), 'anthropic');
  assert.equal(resolveConnectionProtocol({ baseUrl: 'https://api.anthropic.com.example.test/v1' }), 'openai-compatible');
  assert.equal(resolveConnectionProtocol({ baseUrl, protocol: 'openai-compatible' }), 'openai-compatible');
  assert.equal(resolveReasoningProtocol({ baseUrl, protocol: 'openai-compatible' }), undefined);
  assert.equal(resolveConnectionProtocol({ baseUrl: 'https://relay.example.test', protocol: 'anthropic' }), 'anthropic');
  assert.deepEqual(modelConnectionIdentityFields({ baseUrl }), [['protocol', 'anthropic']]);
  assert.deepEqual(modelConnectionIdentityFields({ baseUrl: 'https://api.openai.com/v1' }), []);
});

test('native Anthropic reasoning uses adaptive effort and bounds the legacy budget', () => {
  const connection = { baseUrl: 'https://relay.example.test/v1', protocol: 'anthropic' };
  const body = { messages: [], max_tokens: 9001 };
  const apply = (reasoning, fallback, maxTokens) => applyModelReasoning(body, { ...connection, reasoning }, { fallback, maxTokens });
  assert.equal(apply('auto'), body);
  assert.deepEqual(apply('disabled'), { ...body, thinking: { type: 'disabled' } });
  const low = { ...body, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } };
  assert.deepEqual(apply('disabled', 'low'), low);
  assert.deepEqual(apply('minimal'), low);
  assert.deepEqual(apply('enabled'), { ...body, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  for (const [maxTokens, budget] of [[undefined, 4096], [2001, 1024], [5001, 2500]]) {
    assert.deepEqual(apply('enabled', 'legacy-enabled', maxTokens), { ...body, thinking: { type: 'enabled', budget_tokens: budget } });
  }
  assert.equal(applyModelReasoning({}, { ...connection, reasoning: 'enabled' }, { fallback: 'legacy-enabled' }).thinking.budget_tokens, 2048);
  for (const reasoning of ['disabled', 'minimal', 'enabled']) assert.equal(apply(reasoning, 'omit'), body);
});

test('the five dialects use explicit per-connection mappings, including low and omit', () => {
  const body = { model: 'unit-test', chat_template_kwargs: { language: 'en' } };
  const cases = [
    ['openrouter', { reasoning: { enabled: false } }, { reasoning: { effort: 'minimal' } }, { reasoning: { enabled: true } }, { reasoning: { effort: 'low' } }],
    ['thinking-object', { thinking: { type: 'disabled' } }, { thinking: { type: 'enabled' }, reasoning_effort: 'low' }, { thinking: { type: 'enabled' } }, { thinking: { type: 'enabled' }, reasoning_effort: 'low' }],
    ['enable-thinking', { enable_thinking: false }, { enable_thinking: true, thinking_budget: 1024 }, { enable_thinking: true }, { enable_thinking: true, thinking_budget: 1024 }],
    ['reasoning-effort', { reasoning_effort: 'none' }, { reasoning_effort: 'minimal' }, { reasoning_effort: 'medium' }, { reasoning_effort: 'low' }],
    ['chat-template-kwargs', { chat_template_kwargs: { language: 'en', enable_thinking: false } }, { chat_template_kwargs: { language: 'en', enable_thinking: false } }, { chat_template_kwargs: { language: 'en', enable_thinking: true } }, {}],
  ];
  for (const [reasoningProtocol, disabled, minimal, enabled, low] of cases) {
    const connection = { baseUrl: 'https://custom.example.test/proxy', reasoningProtocol };
    assert.equal(resolveReasoningProtocol(connection), reasoningProtocol);
    assert.deepEqual(reasoningPreference(connection), { reasoningProtocol });
    assert.equal(applyModelReasoning(body, connection), body);
    for (const [reasoning, expected] of Object.entries({ disabled, minimal, enabled })) {
      assert.deepEqual(applyModelReasoning(body, { ...connection, reasoning }), { ...body, ...expected });
      assert.equal(applyModelReasoning(body, { ...connection, reasoning }, { fallback: 'omit' }), body);
    }
    assert.deepEqual(applyModelReasoning(body, { ...connection, reasoning: 'disabled' }, { fallback: 'low' }), { ...body, ...low });
  }
  assert.deepEqual(applyModelReasoning(body, { baseUrl: 'https://api.deepseek.com', reasoning: 'enabled', reasoningProtocol: 'enable-thinking' }),
    { ...body, enable_thinking: true });
  assert.throws(() => reasoningPreference({ reasoningProtocol: 'other' }), /推理接口格式无效/);
  assert.equal(resolveReasoningProtocol({ baseUrl: 'https://custom.example.test' }), undefined);
  assert.deepEqual(modelConnectionIdentityFields({ reasoning: 'auto', reasoningProtocol: 'auto' }), []);
  assert.deepEqual(modelConnectionIdentityFields({ reasoning: 'enabled' }), ['enabled']);
  assert.deepEqual(modelConnectionIdentityFields({ reasoningProtocol: 'openrouter', protocol: 'openai-compatible' }),
    [['reasoningProtocol', 'openrouter'], ['protocol', 'openai-compatible']]);
});

test('MiniMax always splits returned thinking and mandatory reasoning presets start disabled at low', () => {
  const body = { model: 'unit-test' };
  for (const baseUrl of ['https://api.minimaxi.com/v1', 'https://api.minimax.io/v1']) {
    assert.deepEqual(applyModelReasoning(body, { baseUrl }), { ...body, reasoning_split: true });
    assert.deepEqual(applyModelReasoning(body, { baseUrl, reasoning: 'disabled' }), { ...body, reasoning_split: true, reasoning_effort: 'low' });
    assert.deepEqual(applyModelReasoning(body, { baseUrl, reasoning: 'disabled' }, { fallback: 'omit' }), { ...body, reasoning_split: true });
    const explicitSplit = { ...body, reasoning_split: false };
    assert.equal(applyModelReasoning(explicitSplit, { baseUrl }), explicitSplit);
  }
  const baseUrl = 'https://api.x.ai/v1';
  assert.equal(applyModelReasoning(body, { baseUrl }), body);
  assert.deepEqual(applyModelReasoning(body, { baseUrl, reasoning: 'disabled' }), { ...body, reasoning_effort: 'low' });
  assert.equal(applyModelReasoning(body, { baseUrl, reasoning: 'disabled' }, { fallback: 'omit' }), body);
});

test('reasoning rejections require a parameter or enumerated value diagnosis', () => {
  for (const message of [
    'Unknown parameter: `reasoning_effort`', 'Unsupported field "thinking".', 'Unexpected keyword argument: enable_thinking',
    'Unknown reasoning_effort', "Unsupported value 'none' for reasoning_effort",
    'Invalid value for parameter "reasoning": "none".', 'reasoning.effort must be one of low, medium, high.',
    'The model cannot disable thinking.', 'The "chat_template_kwargs" field is not permitted.', 'Unknown parameter: thinking_budget',
    'Unsupported value: "none".', 'Invalid parameter value: "disabled".', '"minimal" is not supported for this model.',
    'adaptive thinking is not supported on this model', 'thinking cannot be disabled for this model',
    '"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.',
    'To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}.',
    'output_config: Extra inputs are not permitted', 'budget_tokens must be greater than or equal to 1024',
    "output_config.effort 'low' is not supported on this model.",
    JSON.stringify({ error: { param: 'reasoning_effort', code: 'unsupported_value', message: 'Use a valid option.' } }),
    JSON.stringify({ detail: [{ loc: ['body', 'chat_template_kwargs', 'enable_thinking'], msg: 'Extra inputs are not permitted', type: 'extra_forbidden' }] }),
    JSON.stringify({ error: { message: 'Provider returned error', metadata: { raw: '{"error":{"message":"Unknown parameter: reasoning"}}' } } }),
  ]) assert.equal(rejectsReasoningParam(message), true, message);

  for (const message of [
    'The reasoning setting is unsupported by this model.', 'Unsupported reasoning model ID.', 'Unknown parameter: max_tokens',
    'Invalid value for temperature: "none".', "Unsupported value 'none' for temperature", 'The "disabled" account is invalid.', 'Invalid API key for reasoning_effort.',
    'Rate limit exceeded for a reasoning request.', 'Context length exceeded for reasoning effort.',
    'prompt is too long: 250000 tokens > 200000 maximum for adaptive thinking',
    'Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
    '`thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.',
    'Unknown parameter: reasoning_content', 'The assistant message must have reasoning_content when thinking is enabled.',
    JSON.stringify({ error: { param: 'reasoning_effort', code: 'context_length_exceeded', message: 'Invalid value for reasoning_effort.' } }),
    JSON.stringify({ error: { param: 'reasoning', code: 'rate_limit_exceeded', message: 'Unsupported value: "none".' } }),
    JSON.stringify({ error: { type: 'rate_limit_error', message: 'Unsupported field: output_config.' } }),
    JSON.stringify({ error: { type: 'authentication_error', message: 'Invalid thinking.type.adaptive.' } }),
    JSON.stringify({ error: { type: 'authentication_error', metadata: { raw: 'Unknown parameter: reasoning' } } }),
    JSON.stringify({ detail: [{ loc: ['body', 'max_tokens'], msg: 'Extra inputs are not permitted', input: { reasoning_effort: 'minimal' } }] }),
    JSON.stringify({ error: { param: { toString: null }, message: { toString: null } } }),
  ]) assert.equal(rejectsReasoningParam(message), false, message);
});

for (const [baseUrl, field] of [['https://openrouter.ai/api/v1', 'reasoning'], ['https://api.deepseek.com/v1', 'thinking']]) {
  test(`${field} preference reaches actual text SDK and technical HTTP bodies without hiding reasoning or removing tools`, async t => {
    const requests = await endpoint(t);
    const messages = [{ role: 'assistant', content: 'Keep history.', reasoning_content: 'Keep prior reasoning.' }, { role: 'user', content: 'Continue.' }];
    const tools = [{ type: 'function', function: { name: 'inspect', parameters: { type: 'object', properties: {} } } }];
    for (const reasoning of ['auto', 'enabled', 'disabled']) {
      const connection = { baseUrl, model: 'neutral-model', reasoning };
      const result = await sdkProvider({ connection, system: 'Return JSON.', prompt: 'Return {"records":[]}.' });
      assert.deepEqual(result.records, []);
      assert.ok(result.reasoningCharacters > 0, 'Returned reasoning is not hidden even when disabling is requested');
      const transport = createTechnicalTransport({ connection });
      const response = await transport.fetch(`${baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: connection.model, messages, tools }) });
      await response.text(); await transport.flush();
      for (const body of requests.slice(-2)) {
        assert.deepEqual(body[field], reasoning === 'auto' ? undefined : field === 'reasoning' ? { enabled: reasoning === 'enabled' } : { type: reasoning });
        assert.equal(body[field === 'reasoning' ? 'thinking' : 'reasoning'], undefined);
      }
      assert.deepEqual(requests.at(-1).messages, messages);
      assert.deepEqual(requests.at(-1).tools, tools);
    }
    assert.equal(requests.length, 6);
  });
}

test('a rejected reasoning setting is not silently dropped for a second paid request', async t => {
  const requests = await endpoint(t, response => {
    response.statusCode = 400;
    response.end(JSON.stringify({ error: { message: 'The reasoning setting is unsupported by this model.' } }));
  });
  const connection = { baseUrl: 'https://openrouter.ai/api/v1', model: 'neutral-model', reasoning: 'disabled' };
  await assert.rejects(sdkProvider({ connection, system: 'Return JSON.', prompt: 'Return {"records":[]}.' }));
  assert.equal(requests.length, 1);
  const transport = createTechnicalTransport({ connection });
  const response = await transport.fetch(`${connection.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [] }) });
  await response.text(); await transport.flush();
  assert.equal(response.status, 400);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(body => body.reasoning.enabled === false));
});

test('stream compatibility fallback preserves the explicit reasoning choice in both transports', async t => {
  const requests = await endpoint(t, (response, body) => {
    if (body.stream) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { message: 'stream is not supported; use stream=false' } }));
    } else response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"records":[]}' }, finish_reason: 'stop' }] }));
  });
  const connection = { baseUrl: 'https://openrouter.ai/api/v1', model: 'neutral-model', reasoning: 'enabled' };
  await sdkProvider({ connection, system: 'Return JSON.', prompt: 'Return {"records":[]}.' });
  const transport = createTechnicalTransport({ connection });
  const response = await transport.fetch(`${connection.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [], stream: true }) });
  await response.text(); await transport.flush();
  assert.deepEqual(requests.map(body => body.stream), [true, false, true, false]);
  assert.ok(requests.every(body => body.reasoning.enabled === true));
});

test('an output-ceiling rejection does not remove the selected reasoning mode', async t => {
  const requests = await endpoint(t, (response, body) => {
    if (body.max_tokens !== undefined) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: { message: 'Unknown parameter: max_tokens' } }));
    } else response.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{"records":[]}' }, finish_reason: 'stop' }] }));
  });
  const connection = { baseUrl: 'https://api.deepseek.com/v1', model: 'neutral-model', reasoning: 'disabled' };
  await sdkProvider({ connection, system: 'Return JSON.', prompt: 'Return {"records":[]}.' });
  assert.equal(requests.length, 2);
  const transport = createTechnicalTransport({ connection });
  const response = await transport.fetch(`${connection.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [] }) });
  await response.text(); await transport.flush();
  assert.equal(requests.length, 3, 'The technical channel reuses the shared output-ceiling diagnosis');
  assert.ok(requests.every(body => body.thinking.type === 'disabled'));
  assert.equal(requests.at(-1).max_tokens, undefined);
});
