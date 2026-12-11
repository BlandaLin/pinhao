import path from 'node:path';
import { tool } from 'ai';
import { isPrivateGamePath } from '../../core/private-paths.mjs';
import { nativeFailureArtifacts } from './native-failure.mjs';
import { nativeReviewReferenceRecovery, nativeReviewReferenceSchema, nativeDisplayReferenceSchema,
  createNativeReviewReferences } from './native-review-references.mjs';
import { describeReadSources, relativeFile as checkedResourceFile, checkedPath } from './paths.mjs';
import { godotPackIssue, diagnosticMembers } from './resource-tools.mjs';
import { coverageSummary, hash, remainingWork } from './task-state.mjs';
import { schema, string } from './tool-schemas.mjs';
import { prepareTrustedToolArgs, rejectedToolArguments } from './trusted-tool-args.mjs';
import { resourceRoute } from '../resource-routing.mjs';

const nativeGroupPattern = '^native-review-v1:[a-f0-9]{16}:[a-f0-9]{24}$';
const nativeReviewRecovery = nativeReviewReferenceRecovery;
const nativeProtocolError = (problem, cause, issues) => Object.assign(new Error(problem),
  { code: 'NATIVE_REVIEW_PROTOCOL', nextAction: nativeReviewRecovery,
    ...(cause || issues?.length ? { evidence: { ...(cause ? { cause: { code: cause.code, message: String(cause.message ?? cause) } } : {}), ...(issues?.length ? { issues } : {}) } } : {}) });
const typedArgumentError = (name, input, cause) => {
  const issues = [], seen = new Map();
  if (name === 'native_review_decide') {
    if (!Array.isArray(input?.decisions) || !input.decisions.length) issues.push({ path: 'decisions', problem: '需要非空对象数组，不要JSON编码' });
    else input.decisions.forEach((item, index) => {
      if (typeof item?.groupRef === 'string') {
        if (seen.has(item.groupRef)) issues.push({ path: `decisions[${index}].groupRef`, groupRef: item.groupRef,
          firstIndex: seen.get(item.groupRef), problem: '同一groupRef只能有一条决定；将该组全部已确认显示字段放进同一条display决定的fields，其余原值保留并在reason说明' });
        else seen.set(item.groupRef, index);
      }
      if (item?.disposition === 'non-display' && item.fields?.length) issues.push({ path: `decisions[${index}].fields`,
        problem: 'non-display决定不能包含显示fields；若该组含显示字段，改为一条display决定并仅列实际显示字段' });
    });
  }
  const detail = issues.length ? issues.map(issue => `${issue.path}：${issue.problem}${issue.groupRef ? `（${issue.groupRef}，首次在decisions[${issue.firstIndex}]）` : ''}`).join('；')
    : 'file只填资源相对路径，groupRef只填实际查看得到的短引用，decisions保持对象数组';
  return Object.assign(new Error(`${name} 的结构化参数未通过校验：${detail}。`),
    { code: 'TOOL_ARGS_REJECTED', nextAction: name === 'native_review' ? `${nativeReviewRecovery} file不包含调用语法，offset/limit使用整数。`
      : `${issues.length ? `${detail}。` : ''}调用 native_review_decide({decisions:[{groupRef,disposition,fields?,reason}]})，每组一条决定，decisions不要JSON编码；显示决定填写实际字段path，非显示决定省略fields。`,
      ...(issues.length || cause ? { evidence: { ...(issues.length ? { issues } : {}), ...(cause ? { cause: { code: cause.code, message: String(cause.message ?? cause) } } : {}) } } : {}) });
};

export function createNativeCatalog({ manual, assignment, recheck, trustedToolNames, trustedToolCatalog, state, getLab }) {
  const trustedInScope = name => {
    if (name === 'native_review' || name === 'native_review_decide') return manual === 'unity';
    return name !== 'native_accept' || (!assignment && !recheck);
  };
  const names = trustedToolNames ?? trustedToolCatalog?.map(item => item.name);
  const registry = { names: names ? new Set(names.filter(trustedInScope)) : null };
  const typedNames = new Set(['native_review', 'native_review_decide'].filter(name => registry.names?.has(name)));
  const genericNames = registry.names === null ? null : [...registry.names].filter(name => !typedNames.has(name));
  const trustedToolNameSchema = { ...string, ...(genericNames !== null ? { enum: genericNames } : {}) };
  const typedInputs = new WeakMap();
  const nativeReferences = createNativeReviewReferences(state);
  const typedHint = name => name === 'native_review' ? 'native_review({file?,groupRef?,offset?,limit?})'
    : 'native_review_decide({decisions:[{groupRef,disposition,fields?,reason}]})';
  let catalog = trustedToolCatalog?.filter(item => trustedInScope(item.name));
  const getCatalog = async () => {
    const lab = getLab();
    return catalog ??= typeof lab.listTools === 'function'
      ? (await lab.listTools()).filter(item => trustedInScope(item.name)) : [...registry.names ?? []].map(name => ({ name }));
  };
  return { registry, trustedInScope, typedNames, genericNames, trustedToolNameSchema, typedInputs, nativeReferences, typedHint, getCatalog };
}

export function trustedTool({
  define,
  host: { project, state, signal, lab, gameDir, readDir, readRoots, workspaceDir },
  candidates: { assigned, inScope },
  native: { registry, trustedInScope, typedNames, trustedToolNameSchema, typedInputs, typedHint, getCatalog },
  outcome, clean, progress, verifyCoverage,
}) {
  return {
    run_tool: define('run_tool', '归档目录和定向解包可用 sourceIndex 读取选定的原版来源。运行主程序登记的可信解析器、检查器或解包工具，返回摘要或分页；tool逐字使用已登记名称，不添加额外引号。参数类型和批容量由各工具协议校验；分页参数先校正，参数被拒时返回可用参数名。', schema({ tool: trustedToolNameSchema, args: { type: 'array', items: { type: 'string' } }, sourceIndex: { type: 'integer', minimum: 0 } }, ['tool', 'args']), async input => {
      if (assigned && input.tool === 'native_accept') throw new Error('整项目原生结果由协调任务验收，本资源任务继续使用精确文件范围');
      if (registry.names === null && typeof lab.listTools === 'function') registry.names = new Set((await getCatalog()).map(tool => tool.name));
      if (!trustedInScope(input.tool) || (registry.names !== null && !registry.names.has(input.tool))) {
        const available = [...registry.names ?? []].filter(name => !typedNames.has(name)).join('、') || '无';
        throw Object.assign(new Error(`未登记的工具名称 ${JSON.stringify(input.tool)}。可用工具名称：${available}。tool必须逐字使用登记名称，不添加额外引号。`),
          { code: 'TOOL_NOT_REGISTERED', nextAction: `从可用工具名称中选择：${available}。` });
      }
      if (typedNames.has(input.tool) && !typedInputs.has(input)) throw Object.assign(
        new Error(`${input.tool} 通过同名结构化工具直接调用，run_tool不再转发此能力。调用格式：${typedHint(input.tool)}。`),
        { code: 'DIRECT_NATIVE_TOOL_REQUIRED', nextAction: `直接调用 ${typedHint(input.tool)}，不要传argv或JSON字符串。` });
      if (!Array.isArray(input.args ?? [])) throw new Error('run_tool 需要 args 数组；位置参数与 --flag 取值都以字符串逐项给出');
      const typed = typedInputs.get(input);
      let output, prepared;
      try {
        if (typed) {
          if (typed.referenceError) throw typed.referenceError;
          if (input.tool === 'native_review_decide' && (!Array.isArray(typed.decisions) || !typed.decisions.length)) throw typedArgumentError(input.tool, typed);
          const canonical = typed.canonical;
          const groups = input.tool === 'native_review' ? (canonical.groupId === undefined ? [] : [canonical.groupId]) : canonical.decisions.map(item => item?.groupId);
          const invalidGroup = groups.findIndex(group => typeof group !== 'string' || !new RegExp(nativeGroupPattern).test(group));
          if (invalidGroup !== -1) {
            throw nativeProtocolError('本地原生组快照无效，请重新查看实际资源');
          }
          if (input.tool === 'native_review_decide' && canonical.decisions.some(item => !/^[a-f0-9]{64}$/.test(item?.evidenceHash ?? ''))) throw nativeProtocolError('本地原生组快照缺少资源证据摘要，请重新查看实际资源');
        }
        prepared = prepareTrustedToolArgs(input.tool, input.args ?? []);
        let toolRoot = gameDir;
        if (input.sourceIndex !== undefined) {
          if (!['native_archive_index', 'native_unpack'].includes(input.tool)) throw new Error('只有归档目录和指定成员解包可直接选择原版来源');
          const source = (await describeReadSources(readDir, readRoots))[input.sourceIndex];
          const file = checkedResourceFile(prepared.args[0]);
          if (!Number.isSafeInteger(input.sourceIndex) || !source || isPrivateGamePath(file)) throw new Error('归档需要选择清单中的有效游戏来源和非私人文件');
          if (input.tool === 'native_unpack') {
            const selection = prepared.args.indexOf('--files');
            const members = selection < 0 ? null : JSON.parse(prepared.args[selection + 1]);
            if (!Array.isArray(members) || !members.length || members.some(member => isPrivateGamePath(checkedResourceFile(member)))) throw new Error('请从所选归档目录中明确选择非私人资源成员');
          }
          await checkedPath(source.directory, file);
          toolRoot = source.directory;
        }
        output = await lab.runTool({ ...input, args: prepared.args, gameDir: toolRoot, workDir: workspaceDir, signal });
        if (input.sourceIndex !== undefined && ['native_archive_index', 'native_unpack'].includes(input.tool)) {
          const sourceIndex = input.sourceIndex, file = prepared.args[0];
          const issues = output.format === 'pck' && inScope(file) ? (outcome.coverage?.extractionIssues ?? []).filter(
            issue => godotPackIssue(issue) && issue.file === file) : [];
          const named = issues.some(issue => Array.isArray(issue.members) && issue.members.length);
          const original = project.gameDir && path.resolve(project.gameDir, project.resourceRoot ?? '.');
          const targets = new Set(original && !path.relative(original, toolRoot) ? issues.flatMap(diagnosticMembers) : []);
          if (input.tool === 'native_archive_index') {
            const member = output.members?.find(row => row.materializable && !isPrivateGamePath(row.path) && (named
              ? targets.has(row.path) && (!output.filter || !targets.has(output.filter) || row.path === output.filter)
              : ['text', 'script'].includes(resourceRoute(row.path))));
            output = { ...output, sourceIndex };
            if (member) {
              output.unpackCall = { tool: 'run_tool', input: { tool: 'native_unpack', sourceIndex,
                args: [file, output.format, '--files', JSON.stringify([member.path])] } };
            } else if (targets.has(output.filter) && Number.isSafeInteger(output.nextOffset)
                && !output.members.some(row => row.path === output.filter)) {
              output.nextCall = { tool: 'run_tool', input: { tool: 'native_archive_index', sourceIndex,
                args: [file, output.format, '--contains', output.filter, '--offset', String(output.nextOffset), '--limit', String(output.limit)] } };
            }
          } else if (output.memberRoot && output.members?.length === 1 && targets.has(output.members[0].path)) {
            const name = output.members[0].path;
            output = { ...output, readCall: { tool: 'read_resource', input: {
              root: 'work', file: `${output.memberRoot}/${name}`, ...(['text', 'script'].includes(resourceRoute(name)) ? {} : { encoding: 'base64' }) } } };
          }
        }
        if (output?.nativeFailure?.attemptId) {
          state.nativeFailures ??= {};
          state.nativeFailures[output.nativeFailure.attemptId] = output.nativeFailure;
          output = { ...output, nativeFailure: { attemptId: output.nativeFailure.attemptId,
            artifacts: nativeFailureArtifacts(output.nativeFailure).map(item => ({ id: item.id, available: true })) } };
        }
      } catch (error) {
        if (error.nativeFailure?.attemptId) {
          state.nativeFailures ??= {};
          state.nativeFailures[error.nativeFailure.attemptId] = error.nativeFailure;
          error.evidence = { ...error.evidence, nativeAttempt: { attemptId: error.nativeFailure.attemptId,
            artifacts: nativeFailureArtifacts(error.nativeFailure).map(item => ({ id: item.id, available: true })) } };
        }
        if (typed && ['NATIVE_REVIEW_GROUP_MISSING', 'NATIVE_REVIEW_STALE'].includes(error.code)) throw nativeProtocolError('原生组不存在或资源证据已更新，请重新读取', error);
        if (typed && error.code === 'TOOL_ARGS_REJECTED') throw error.evidence?.issues ? error : typedArgumentError(input.tool, typed, error);
        if (!/请使用已注册的可信工具及参数/.test(String(error.message ?? ''))) throw error;
        // Keep the rejected call: 41 parallel jobs each guessed the same bad argument because
        // nothing carried the lesson across job boundaries. The pool distils these into facts.
        state.rejectedCalls = [...(state.rejectedCalls ?? []), clean({ tool: input.tool, args: input.args ?? [],
          failed: true, error: { message: String(error.message ?? '') } })].slice(-8);
        throw typed ? typedArgumentError(input.tool, typed, error) : rejectedToolArguments(input.tool, input.args ?? [], error);
      }
      if (output?.nativeResultId) progress(`native-extract:${output.nativeResultId}`);
      if (output?.nativeReviewReceiptId) {
        if (!verifyCoverage || typeof lab.resolveNativeReview !== 'function') throw new Error('原生字段接入需要主机覆盖检查');
        const receipt = await lab.resolveNativeReview({ receiptId: output.nativeReviewReceiptId, gameDir, workDir: workspaceDir, signal });
        if (!receipt.files?.length || receipt.files.some(file => !inScope(file))) throw new Error('原生字段决定需要保持在本资源任务范围内');
        outcome.coverage = await verifyCoverage({ nativeReviews: [receipt], units: outcome.accepted.flatMap(item => item.units), coverageDecisions: state.coverageDecisions });
        if (!outcome.coverage || typeof outcome.coverage.needsAdaptation !== 'boolean') throw new Error('主机覆盖检查需要返回明确的资源处理状态');
        state.remainingCoverage = clean(coverageSummary(outcome.coverage));
        progress(`native-review:${hash([receipt.decisions, remainingWork(outcome.coverage)])}`);
        if (!outcome.coverage.needsAdaptation) {
          outcome.result = { status: 'verified', kind: 'native-review', extractions: outcome.accepted, units: outcome.accepted.flatMap(item => item.units), coverage: outcome.coverage };
          state.status = 'verified';
        }
        return { ...output, ...(prepared.adjusted.length ? { argsAdjusted: prepared.adjusted } : {}), taskComplete: !outcome.coverage.needsAdaptation, remainingCoverage: state.remainingCoverage };
      }
      if (output?.acceptedNativeResultId) {
        if (assigned || typeof lab.resolveNativeResult !== 'function') throw new Error('原生提取需要主机协调任务接入');
        const resolved = await lab.resolveNativeResult({ resultId: output.acceptedNativeResultId, gameDir, workDir: workspaceDir, signal });
        if (!Array.isArray(resolved?.extraction?.units) || !resolved.probe) throw new Error('原生提取结果需要完整的主机验证记录');
        outcome.result = { status: 'verified', kind: 'native', nativeExtraction: resolved.extraction, nativeProbe: resolved.probe, units: [] };
        state.status = 'verified'; progress(`native-accept:${output.acceptedNativeResultId}`);
      }
      return prepared.adjusted.length ? { ...output, argsAdjusted: prepared.adjusted } : output;
    }),
  };
}

export function addNativeReviewTools({
  host: { assignment },
  native: { registry, genericNames, typedInputs, nativeReferences },
  tools,
}) {
  // Typed native calls delegate once to the existing host path; a second mutation barrier would deadlock.
  const executeTrustedTool = tools.run_tool.execute;
  const invokeTyped = (name, parameters, options) => {
    let canonical, referenceError;
    try {
      if (name === 'native_review_decide' && (!Array.isArray(parameters.decisions) || !parameters.decisions.length)) throw typedArgumentError(name, parameters);
      canonical = name === 'native_review' ? nativeReferences.read(parameters) : { decisions: nativeReferences.decisions(parameters.decisions) };
    }
    catch (error) { referenceError = error; }
    const args = referenceError ? [] : name === 'native_review_decide' ? [JSON.stringify(canonical.decisions)] : Object.entries({ '--file': canonical.file, '--group': canonical.groupId,
      '--offset': canonical.offset, '--limit': canonical.limit }).filter(([, value]) => value !== undefined).flatMap(([key, value]) => [key, String(value)]);
    const input = { tool: name, args };
    typedInputs.set(input, { ...parameters, canonical, referenceError });
    return executeTrustedTool(input, options);
  };
  if (registry.names?.has('native_review')) tools.native_review = tool({
    description: '分页检查Unity原生组件组（nativeReviewIssues），不是RGSS/Godot脚本或JSON字段簇工具。首次省略groupRef；单资源任务可用{}，主机补全file，显式file仍可读关联资源。返回groups[].groupRef和真实字段证据；主机保管实际组编号与观察快照。',
    inputSchema: schema({ file: { ...string, description: '只填资源相对路径；省略时使用单文件assignment，显式传入可读取其他关联资源。' }, groupRef: nativeReviewReferenceSchema,
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 12 } }, []),
    execute: (input, options) => {
      const parameters = { ...input, file: input.file ?? (input.groupRef === undefined && assignment?.files?.length === 1 ? assignment.files[0] : undefined) };
      return invokeTyped('native_review', parameters, options);
    },
  });
  if (registry.names?.has('native_review_decide')) tools.native_review_decide = tool({
    description: '直接提交已观察原生组的决定。decisions为结构化数组，每个groupRef只提交一条决定，全部显示字段合并在同一fields中；non-display省略fields。主机绑定该引用原先观察的资源快照，不以新哈希代替旧证据，沿用原生校验、回写验证和覆盖接入。',
    inputSchema: schema({ decisions: { type: 'array', minItems: 1, maxItems: 50, description: '每个groupRef只能出现一次；display列该组全部已确认显示字段，其他字段保留原值，在reason说明。', items: { type: 'object', additionalProperties: false,
      properties: { groupRef: nativeReviewReferenceSchema,
        disposition: { type: 'string', enum: ['display', 'non-display'] }, reason: { type: 'string', minLength: 1, maxLength: 4000 },
        fields: { type: 'array', maxItems: 256, items: { type: 'object', additionalProperties: false,
          properties: { path: { type: 'array', minItems: 1, maxItems: 64, items: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'integer', minimum: 0 }] } },
            kind: { type: 'string', enum: ['display_text', 'ui_text', 'localized_string', 'dialogue', 'speaker_name', 'description', 'message', 'paragraph', 'menu'] },
            displaySites: { type: 'array', minItems: 1, maxItems: 128, uniqueItems: true,
              items: nativeDisplayReferenceSchema, description: '选择同一groupRef和字段path用途链中displayOnly:true的siteRef（如s1），覆盖全部相关显示分支；主机回填真实消费点，mixed-use保留原字段。' } }, required: ['path'] } } },
      required: ['groupRef', 'disposition', 'reason'] } } }),
    execute: (parameters, options) => invokeTyped('native_review_decide', parameters, options),
  });
  if (genericNames?.length === 0) delete tools.run_tool;
}
