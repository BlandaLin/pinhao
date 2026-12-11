import { createEvidenceStore } from './evidence.mjs';
import { hash } from './task-state.mjs';
import { boundedToolOutput, restoreToolCheckpoint } from './tool-output.mjs';
import { engineOperationsReference } from '../engine-operations.mjs';

export function compact(value, length = 1600, depth = 0) {
  if (typeof value === 'string') return value.length > length ? `${value.slice(0, length)}\n[片段已截取，可按原参数继续读取]` : value;
  if (depth > 5) return '[嵌套记录已省略]';
  if (Array.isArray(value)) return value.slice(0, 12).map(item => compact(item, length, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 35).map(([key, item]) => [key, compact(item, length, depth + 1)]));
  return value;
}

function compactToolOutput(output) {
  return boundedToolOutput(output);
}

export const inputIndex = input => Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => [key,
  typeof value === 'string' && value.length > 160 ? { preview: value.slice(0, 160), characters: value.length, truncated: true }
    : Array.isArray(value) ? { items: value.length }
      : value && typeof value === 'object' ? { fields: Object.keys(value) } : value]));

export function observationIndex(observations = [], references) {
  return observations.map(({ tool, input, output, evidenceId, inputEvidenceId, evidenceSource }) => {
    let indexedInput = inputIndex(input);
    if (tool === 'run_tool' && ['native_review', 'native_review_decide'].includes(input?.tool)) {
      tool = input.tool;
      if (tool === 'native_review') {
        const flags = new Map();
        for (let index = 0; index + 1 < (input.args?.length ?? 0); index += 2) flags.set(input.args[index], input.args[index + 1]);
        const parameters = Object.fromEntries([['file', '--file'], ['groupId', '--group'], ['offset', '--offset'], ['limit', '--limit']]
          .filter(([, flag]) => flags.has(flag)).map(([key, flag]) => [key, ['offset', 'limit'].includes(key) ? Number(flags.get(flag)) : flags.get(flag)]));
        indexedInput = inputIndex(references ? references.historicalInput(tool, parameters) : parameters);
      } else indexedInput = { decisions: { items: output?.decisions, source: 'inputEvidenceId' } };
    }
    return {
      tool, input: indexedInput, evidenceId, inputEvidenceId, evidenceSource,
      ...Object.fromEntries(['status', 'passed', 'exitCode', 'taskComplete', 'total', 'offset', 'nextOffset', 'hasMore', 'addedUnits',
        'candidateId', 'validationId', 'nativeReviewReceiptId'].filter(key => output?.[key] !== undefined && (output[key] === null || typeof output[key] !== 'object')).map(key => [key, output[key]])),
      ...(output?.error ? { error: { code: output.error.code, message: String(output.error.message ?? output.error).slice(0, 400),
        ...(String(output.error.message ?? output.error).length > 400 ? { truncated: true } : {}) } } : {}),
    };
  });
}

export function modelContextMessage(message) {
  if (message.role !== 'tool' || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(part => {
    const value = part.output?.value;
    if (part.toolName !== 'inspect_context' || !value) return part;
    const projected = { ...value }, guide = value.operationGuide;
    if (guide?.sections?.some(section => section.text) || guide?.section?.text) projected.operationGuide = { ...engineOperationsReference(guide),
      ...(guide.section ? { section: { id: guide.section.id, title: guide.section.title, source: 'system-instructions' } } : {}) };
    if (value.executionContext?.environment) {
      const environment = { ...value.executionContext.environment };
      if (environment.PINHAO_SOURCE_DIR === value.executionContext.sourceDir) delete environment.PINHAO_SOURCE_DIR;
      if (environment.PINHAO_WORK_DIR === value.executionContext.workDir) delete environment.PINHAO_WORK_DIR;
      projected.executionContext = { ...value.executionContext, environment };
      if (!Object.keys(environment).length) delete projected.executionContext.environment;
    }
    return { ...part, output: { ...part.output, value: projected } };
  }) };
}

export function nativeReferenceMessages(messages, references) {
  const names = new Map();
  return messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    return modelContextMessage({ ...message, content: message.content.map(part => {
      if (part.type === 'tool-call') {
        let name = part.toolName, input = part.input;
        if (name === 'run_tool' && ['native_review', 'native_review_decide'].includes(input?.tool)) {
          name = input.tool;
          if (name === 'native_review_decide') { try { input = { decisions: JSON.parse(input.args[0]) }; } catch { return part; } }
          else {
            const flags = new Map(); for (let i = 0; i + 1 < (input.args?.length ?? 0); i += 2) flags.set(input.args[i], input.args[i + 1]);
            input = Object.fromEntries([['file', '--file'], ['groupId', '--group'], ['offset', '--offset'], ['limit', '--limit']]
              .filter(([, flag]) => flags.has(flag)).map(([key, flag]) => [key, ['offset', 'limit'].includes(key) ? Number(flags.get(flag)) : flags.get(flag)]));
          }
        }
        names.set(part.toolCallId, name);
        return ['native_review', 'native_review_decide'].includes(name) ? { ...part, toolName: name, input: references.historicalInput(name, input) } : part;
      }
      if (part.type !== 'tool-result') return part;
      const name = names.get(part.toolCallId) ?? part.toolName;
      if (!['native_review', 'native_review_decide'].includes(name)) return part;
      const wrapped = part.output?.type === 'json', value = wrapped ? part.output.value : part.output;
      return { ...part, toolName: name, output: wrapped ? { ...part.output, value: references.view(value) } : references.view(value) };
    }) });
  });
}

export async function restoreObservationEvidence(state, workspaceDir) {
  const evidence = createEvidenceStore(workspaceDir), calls = new Map(), receipts = new Map();
  state.conversation = await restoreToolCheckpoint(state.conversation, evidence);
  for (const group of state.conversation ?? []) for (const message of group) for (const part of Array.isArray(message.content) ? message.content : []) {
    if (part.type === 'tool-call') {
      let name = part.toolName, input = part.input;
      if (name === 'native_review_decide') { name = 'run_tool'; input = { tool: 'native_review_decide', args: [JSON.stringify(input.decisions)] }; }
      else if (name === 'native_review') { name = 'run_tool'; input = { tool: 'native_review', args: Object.entries({ '--file': input.file, '--group': input.groupId,
        '--offset': input.offset, '--limit': input.limit }).filter(([, value]) => value !== undefined).flatMap(([key, value]) => [key, String(value)]) }; }
      calls.set(part.toolCallId, { key: hash([name, compact(input, 500)]), input });
    } else if (part.type === 'tool-result') {
      const call = calls.get(part.toolCallId), output = part.output?.value ?? part.output;
      if (call && output?.evidenceId) receipts.set(call.key, { input: call.input, evidenceId: output.evidenceId });
    }
  }
  for (const observation of state.observations ?? []) {
    const receipt = receipts.get(hash([observation.tool, observation.input]));
    if (!observation.evidenceId) {
      observation.evidenceId = receipt?.evidenceId ?? (await evidence.save(observation.output, { tool: observation.tool, source: 'archived-observation' })).evidenceId;
      observation.evidenceSource = receipt ? 'tool-output' : 'archived-observation';
    }
    observation.inputEvidenceId ??= (await evidence.save(receipt?.input ?? observation.input, { tool: observation.tool,
      source: receipt ? 'tool-input' : 'archived-observation' })).evidenceId;
  }
}

export function rememberStep(state, messages, clean) {
  if (!Array.isArray(messages) || !messages.length) return;
  const group = clean(messages.filter(message => ['assistant', 'tool'].includes(message.role)).map(({ role, content }) => {
    if (typeof content === 'string') return { role, content: compact(content, 30000) };
    const retained = ['text', 'tool-call', 'tool-result'];
    // The SDK serializes these parts as reasoning_content when replaying the tool call.
    if (role === 'assistant' && content?.some(part => part.type === 'tool-call')) retained.push('reasoning');
    return { role, content: content?.filter(part => retained.includes(part.type)).map(part => {
      if (part.type === 'tool-result') return { ...part, output: compactToolOutput(part.output) };
      if (part.type === 'text') return { type: 'text', text: compact(part.text, 30000) };
      return part;
    }) };
  }));
  if (!group.length || JSON.stringify(group).length > 200000) return;
  state.conversation ??= [];
  state.conversation.push(group);
  while (state.conversation.length > 24 || JSON.stringify(state.conversation).length > 200000) state.conversation.shift();
}
