import path from 'node:path';
import { observationIndex } from './conversation.mjs';
import { createEvidenceStore } from './evidence.mjs';
import { nativeFailureArtifacts, readNativeArtifact, inspectNativeArtifact } from './native-failure.mjs';
import { checkedPath } from './paths.mjs';
import { candidateFile, failureSummary } from './task-state.mjs';
import { schema, string, object, findingFields } from './tool-schemas.mjs';
import { trustedToolArgs } from './trusted-tool-args.mjs';
import { workItemPath } from './work-items.mjs';
import { engineOperationsReference, engineOperations } from '../engine-operations.mjs';

export function inspectionTools({
  define, projectForModel,
  host: { project, assignment, state, lab, gameDir, readDir, workspaceDir },
  candidates: { inScope, displayCandidates, expressionCandidates, scopedUnknownClusters, scopedNativeIssues },
  native: { typedNames, nativeReferences, typedHint, getCatalog },
  resources: { archiveContext, extractionIssuePage, sourceView },
  readableNamespaces, evidence, control, failure, recheck, sharedEvidence, inventory, outcome,
  embeddedEnabled,
}) {
  return {
    read_evidence: define('read_evidence', '读取已保存证据，或action:search按tool/file/runId/itemId及原文字面量找回调用回执。read默认按evidenceId、pointer、游标读取；select可把对象或对象数组裁剪为指定字段；检索不增加新材料进展。', schema({
      action: { type: 'string', enum: ['read', 'search'] }, namespaceId: string, evidenceId: string, occurrenceId: string, receiptId: string, pointer: string, tool: string, file: string, runId: string, itemId: string, query: string,
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 40 }, length: { type: 'integer', minimum: 1, maximum: 2000 },
      select: { type: 'array', minItems: 1, maxItems: 20, uniqueItems: true, items: { type: 'string', minLength: 1 } } }, []),
    async input => {
      const namespaces = readableNamespaces();
      const relatedNamespaces = Object.entries(namespaces).map(([namespaceId, item]) => ({ namespaceId, jobId: item.jobId, referenceOnly: true }));
      let store = evidence;
      if (input.namespaceId && namespaces[input.namespaceId]) store = createEvidenceStore(namespaces[input.namespaceId].workspaceDir);
      else if (input.namespaceId && input.namespaceId !== (await evidence.readReceipts({ limit: 1 })).namespaceId) throw new Error('证据namespace不属于当前任务或已转交来源');
      if (input.action === 'search') return { ...await store.search(input), relatedNamespaces };
      try { return await store.read(input, projectForModel); }
      catch (error) {
        if (input.namespaceId || error.code !== 'ENOENT') throw error;
        for (const item of Object.values(namespaces)) {
          try { return await createEvidenceStore(item.workspaceDir).read(input, projectForModel); } catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
        }
        throw error;
      }
    }),
    manage_work_items: define('manage_work_items', '持久保存未交付发现，list/get找回；record示例：{action:"record",finding:{file:"story.json",locator:{pointer:"/text"},claim:"显示正文"}}。也可平铺发现字段。sourceEvidenceRefs/consumerEvidenceRefs填写读取回执。状态由主机核实。import_artifact读取work中的发现工件及expectedHash。', schema({
      action: { type: 'string', enum: ['list', 'get', 'record', 'import_artifact'] }, itemId: string,
      finding: { ...object, properties: findingFields }, ...findingFields, expectedHash: string,
      status: string, cursor: string, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['action']), async input => {
      if (input.action === 'record') {
        const { action, finding = {}, itemId, cursor, limit, expectedHash, ...fields } = input;
        if (fields.file && finding.file && workItemPath(fields.file) !== workItemPath(finding.file)) throw new Error('file 与 finding.file 必须指向同一来源');
        if (!finding.file && !finding.resource?.path && !fields.file) throw new Error('record 需要填写 finding.file 或 file 指定项目内的来源文件');
        return control.recordFinding({ ...fields, ...finding });
      }
      if (input.action === 'import_artifact') return control.importFindings(input.file, input.expectedHash);
      if (input.action === 'get') return { item: state.workItems[input.itemId] ?? null };
      return control.projection({ status: input.status, cursor: input.cursor, limit: input.limit });
    }),
    read_failure: define('read_failure', '查看完整返修包与工件编号；指定 artifactId 可列出工件文件，指定相对 file 可读取失败输出片段。', schema({ artifactId: string, file: string, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 2000 }, length: { type: 'integer', minimum: 1, maximum: 262144 }, encoding: { type: 'string', enum: ['utf8', 'base64'] } }, []), async ({ artifactId, file, offset = 0, limit = 2000, length = 65536, encoding = 'utf8' }) => {
      if (artifactId) {
        const artifact = [failure, ...Object.values(state.nativeFailures ?? {})].flatMap(nativeFailureArtifacts).find(item => item.id === artifactId);
        if (!artifact || typeof artifact.path !== 'string') throw new Error('请选择本次返修包列出的工件编号');
        if (artifact.kind === 'native-attempt') return { artifactId, ...await (file
          ? readNativeArtifact(artifact, { file, offset, length, encoding }) : inspectNativeArtifact(artifact, { offset, limit })) };
        const root = await checkedPath(artifact.path, '', { directory: true });
        if (file) return { artifactId, ...await lab.readResource({ gameDir: root, file, offset, length, encoding }) };
        return { artifactId, ...await lab.inspectFiles({ gameDir: root, limit }) };
      }
      const publicFailure = JSON.parse(JSON.stringify(failure ?? null, (key, value) => {
        if (key === 'artifacts' && Array.isArray(value)) return value.map(item => ({ id: item.id, available: true }));
        if (typeof value === 'string' && /(?:Dir|Path|Root)$|^path$/i.test(key) && (path.isAbsolute(value) || path.win32.isAbsolute(value))) return undefined;
        return value;
      }));
      return { failure: publicFailure, nativeAttempts: Object.values(state.nativeFailures ?? {}).map(item => ({
        code: item.code, message: item.message, diagnostic: item.diagnostic, attemptId: item.attemptId,
        artifacts: nativeFailureArtifacts(item).map(artifact => ({ id: artifact.id, available: true })),
      })) };
    }),
    inspect_context: define('inspect_context', '查看本资源任务、执行根目录、失败证据、已读资料和可调用工具；当前引擎手册已完整提供，guideSection仅用于补读，不必先索取其他引擎章节。', schema({ guideSection: string }, []), async ({ guideSection }) => ({ project: { name: project.name, engine: project.engine }, assignment,
      ...recheck,
      ...await archiveContext(),
      executionContext: { sourceDir: path.resolve(gameDir), workDir: path.resolve(workspaceDir),
        sourceFiles: path.resolve(readDir) === path.resolve(gameDir) ? 'complete-input' : 'on-demand-copy',
        environment: { PINHAO_SOURCE_DIR: path.resolve(gameDir), PINHAO_WORK_DIR: path.resolve(workspaceDir) } },
      inputView: await sourceView(),
      sharedWork: sharedEvidence().map(({ workspaceDir: _privatePath, ...item }) => ({ ...item,
        readCall: { tool: 'read_evidence', input: { action: 'search', namespaceId: item.namespaceId } },
        nextAction: '复用已保存来源与消费者回执；accepted只作导航，不授予当前任务写入权。新位置仍须验证及接受。' })),
      operationGuide: engineOperationsReference(engineOperations(project.engine, await getCatalog()), guideSection),
      verificationCapabilities: await lab.describeVerificationCapabilities?.(),
      ...(typedNames.has('native_review') && scopedNativeIssues().length ? { entrypoints: { nativeReview: { tool: 'native_review', input: assignment?.files?.length === 1 ? { file: assignment.files[0] } : {}, nextAction: '使用返回groups[].groupRef；首次读取不填groupRef，快照由主机绑定。' } } } : {}),
      inventory: { unitCount: inventory.unitCount, kinds: inventory.kinds, capabilities: inventory.capabilities }, coverage: outcome.coverage ? { summary: outcome.coverage.summary, triggers: outcome.coverage.triggers, truncated: outcome.coverage.truncated, issues: outcome.coverage.issues?.slice(0, 40), ...await extractionIssuePage(0, 40), nativeReviewIssues: scopedNativeIssues().slice(0, 40), resources: outcome.coverage.resources?.filter(item => item.kind === 'display-text-candidate' && inScope(candidateFile(item))).slice(0, 40), dynamicCandidates: displayCandidates().slice(0, 40), unknownTotal: scopedUnknownClusters().length, unknownClusters: scopedUnknownClusters().slice(0, 40), candidateInterfaces: { display: 'ZIP table-cell → write_table_adapter.selections[{candidateId,reason}]; other display IDs → write_text_adapter.candidateIds', classification: 'unknownClusters[].id → record_coverage_decisions', ...(embeddedEnabled ? { embedded: 'expressionCandidates[].embedded → write_embedded_text_adapter selections(file,pointer,text,reason) → validate_adapter → submit_recipe; only consumer-proven display text, never the whole command or logic parameters' } : {}) }, readMore: { tool: 'inspect_coverage', offset: 0, limit: 50 }, expressionCandidates: expressionCandidates().slice(0, 40), displaySites: outcome.coverage.displaySites } : null, failure: failureSummary(failure), progress: { status: state.status, candidateId: state.candidateId, validationId: state.validationId, attempts: state.attempts, repairAttempts: state.repairAttempts, executionWindow: state.executionWindow, stopReason: state.stopReason, events: state.events.slice(-20), observations: observationIndex(state.observations, nativeReferences) }, tools: { trusted: (await getCatalog()).map(tool => ({ ...tool,
        ...(typedNames.has(tool.name) ? { interface: 'direct', argsHint: typedHint(tool.name), argContract: '直接调用同名结构化工具，不通过run_tool' }
          : trustedToolArgs[tool.name] ? { argContract: trustedToolArgs[tool.name].hint } : {}) })) }, runtimeAcceptance: 'separate-from-structure' })),
  };
}
