import { candidateFile, stamp, coverageSummary, hash, extractionRepairSatisfied } from './task-state.mjs';
import { schema, string } from './tool-schemas.mjs';
import { unitFileMatches } from './unit-location.mjs';
import { normalizeScopeRequest } from './work-items.mjs';
import { EXPRESSION_DISPOSITIONS, coverageSourceReadProof, resourceReadProof, expressionReadProof,
  COVERAGE_DECISION_VERSION, displayCandidateIdentity } from '../coverage-decisions.mjs';
import { reviewResourcePath } from '../review-diagnostics.mjs';

const coverageResourceKinds = ['extracted', 'display-text-candidate', 'script-resource', 'image-candidate', 'technical-metadata', 'unclassified', 'resource-file'];

export function coverageTools({
  define,
  host: { assignment, state, signal, lab, readDir, workspaceDir },
  candidates: { inScope, displayCandidates, expressionCandidates, scopedUnknownClusters, scopedNativeIssues },
  resources: { extractionIssuePage },
  outcome, embeddedEnabled, currentUnits, verifyCoverage, clean, progress, recheck, failure, settleDelivery,
}) {
  return {
    inspect_coverage: define('inspect_coverage', '分页查看原生提取问题 extractionIssues（文件、原因、可用的归档目录入口）、资源覆盖记录、unknownClusters未知字段簇、动态文字和显示表达式。kind仅筛选records的kind或reviewKind，省略则查看全部；resource-file查看可提交资源级决定的真实编号。带reviewKind:resource-file的资源、字段簇及表达式的id/evidenceHash可用于record_coverage_decisions，文件名和工具证据编号不能代替。', schema({ offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 }, kind: { ...string, enum: coverageResourceKinds, description: '仅筛选records：extracted/display-text-candidate/script-resource/image-candidate/technical-metadata/unclassified为资源kind；resource-file为reviewKind。省略则返回全部资源记录，其余候选数组独立分页。' } }, []), async ({ offset = 0, limit = 50, kind }) => {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('覆盖分页参数无效');
      if (kind !== undefined && !coverageResourceKinds.includes(kind)) throw Object.assign(new Error(`inspect_coverage.kind 无效：${String(kind)}。可用值：${coverageResourceKinds.join('、')}；省略kind查看全部。`),
        { code: 'COVERAGE_KIND', nextAction: '用 {kind:"resource-file"} 获取可分类资源的真实id/evidenceHash；或省略kind查看全部，不使用records作为kind。', evidence: { allowedKinds: coverageResourceKinds } });
      const records = (outcome.coverage?.resources ?? []).filter(item => inScope(candidateFile(item)) && (!kind || item.kind === kind || item.reviewKind === kind));
      const dynamicCandidates = displayCandidates();
      const expressions = expressionCandidates();
      const nativeReviewIssues = scopedNativeIssues(), unknownClusters = scopedUnknownClusters();
      const issues = await extractionIssuePage(offset, limit);
      const nextOffset = offset + limit < Math.max(records.length, dynamicCandidates.length, nativeReviewIssues.length, issues.extractionIssueTotal, expressions.length, unknownClusters.length) ? offset + limit : null;
      return { total: records.length, records: records.slice(offset, offset + limit), dynamicTotal: dynamicCandidates.length, dynamicCandidates: dynamicCandidates.slice(offset, offset + limit),
        ...issues,
        nativeReviewTotal: nativeReviewIssues.length, nativeReviewIssues: nativeReviewIssues.slice(offset, offset + limit),
        expressionTotal: expressions.length, expressionCandidates: expressions.slice(offset, offset + limit),
        unknownTotal: unknownClusters.length, unknownClusters: unknownClusters.slice(offset, offset + limit),
        offset, nextOffset, nextPage: nextOffset === null ? null : { tool: 'inspect_coverage', input: { offset: nextOffset, limit, ...(kind ? { kind } : {}) } },
        assignment, sourceRoot: 'source', guidance: '候选 id 和定位保持成组；read_resource 可按 file/line/sourceIndex 查看上下文，已有文字用 inspect_units 核对。record_coverage_decisions使用本页资源reviewKind:resource-file、unknownClusters、expressionCandidates或dynamicCandidates的id/evidenceHash。display-*精确候选只可提交有消费者依据的non-display，主机另做独立负面复核；表达式non-linguistic同样需独立复核，正文在别处不能据此结案。资源级non-display须完整读取并证明非玩家显示用途，且nonDisplayAllowed为true；boundReferenceAllowed时，完整通读并确认本资源显示文字均有定位后可用bound-reference，主机绑定当前定位集合，不传unitIds。接入少量文字不等于完成；display仍需精确提取。' + (embeddedEnabled ? '受保护命令的显示正文用write_embedded_text_adapter，整条命令仍禁止直接翻译。' : '') };
    }),
    record_coverage_decisions: define('record_coverage_decisions', '先用read_resource读取实际来源；摘要不算读取。资源结案须完整读取同一sourceIndex，可分页：nonDisplayAllowed时证明非玩家显示用途可non-display；boundReferenceAllowed时通读并证明显示内容均由当前已接受定位覆盖可bound-reference，不传unitIds，主机绑定本机定位集合。只接入少量文字不能视为全文件完成，强子任务不能被覆盖；display仍需适配。字段簇用display/non-display；表达式bound-reference仍须unitIds。必须说明消费者依据，不确定时保留。', schema({ decisions: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', additionalProperties: false, required: ['id', 'evidenceHash', 'disposition', 'reason'], properties: { id: string, evidenceHash: string, disposition: { type: 'string', enum: ['display', 'non-display', ...EXPRESSION_DISPOSITIONS] }, unitIds: { type: 'array', minItems: 1, maxItems: 2000, uniqueItems: true, items: string }, reason: { type: 'string', minLength: 1, maxLength: 4000 } } } } }), async ({ decisions }, execution) => {
      const invalidInput = (field, message) => Object.assign(new Error(`${field} ${message}`), { code: 'COVERAGE_DECISION_INPUT',
        nextAction: `只修正${field}后重试；每项使用id、evidenceHash、disposition、reason。id/evidenceHash逐字取自inspect_coverage，不新增文件调查来代替参数修正。` });
      if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 200) throw invalidInput('decisions', '需要1至200项的结构化数组，不能编码成字符串');
      // Loose-file disposition receipts cannot prove the use of a member inside an archive.
      const exact = displayCandidates().filter(item => !item.container);
      const available = new Map([...(outcome.coverage?.unknownClusters ?? []).filter(item => inScope(item.file)), ...expressionCandidates(), ...exact,
        ...(outcome.coverage?.resources ?? []).filter(item => item.reviewKind === 'resource-file' && inScope(item.file))].map(item => [item.id, item]));
      const updated = new Map(state.coverageDecisions.map(item => [item.id, item]));
      const independentCandidates = [];
      if (!outcome.coverage?.sourceContextHash) throw new Error('资源分类需要当前资源上下文，请重新扫描后继续');
      for (const [index, decision] of decisions.entries()) {
        const field = `decisions[${index}]`;
        if (!decision || typeof decision !== 'object' || Array.isArray(decision)) throw invalidInput(field, '需要包含id、evidenceHash、disposition、reason的对象');
        for (const name of ['id', 'evidenceHash', 'disposition', 'reason']) {
          if (!Object.hasOwn(decision, name)) throw invalidInput(`${field}.${name}`, '缺失；请使用这个准确字段名');
          if (typeof decision[name] !== 'string') throw invalidInput(`${field}.${name}`, '需要字符串，不能使用其他类型');
          if (!decision[name].trim()) throw invalidInput(`${field}.${name}`, '不能为空或只有空白');
        }
        if (decision.reason.length > 4000) throw invalidInput(`${field}.reason`, '不能超过4000字符');
        const cluster = available.get(decision.id);
        if (!cluster && (String(decision.id).startsWith('native-review-') || !available.size && outcome.coverage?.nativeReviewIssues?.length)) {
          throw Object.assign(new Error('覆盖决定需要 unknownClusters 的当前字段簇编号；原生组件组通过 native_review_decide 提交，使用 native_review 返回的 groupRef。evidenceId 用于读取工具工件。'),
            { code: 'NATIVE_REVIEW_PROTOCOL', nextAction: '优先直接调用 native_review 查看本资源 groups，再调用 native_review_decide({decisions:[决定对象]})；使用该组groupRef，decisions保持结构化数组，不编码成字符串。' });
        }
        if (!cluster) throw Object.assign(new Error(`${field}.id 未知或不在本任务中：${decision.id}`), { code: 'COVERAGE_DECISION_ID',
          nextAction: '调用inspect_coverage获取本任务当前资源、字段簇或表达式的id；文件名、作业id和evidenceId都不能代替。' });
        if (cluster.evidenceHash !== decision.evidenceHash) throw Object.assign(new Error(`${field}.evidenceHash 与当前id不匹配或证据已过期`), { code: 'COVERAGE_DECISION_STALE',
          nextAction: '用inspect_coverage取得该id当前evidenceHash；源内容已变时重新读取相关来源，不能沿用旧哈希。' });
        const expression = cluster.kind === 'script_display_expression_candidate';
        const resource = cluster.reviewKind === 'resource-file';
        const precise = exact.some(item => item.id === cluster.id);
        const dispositions = expression ? EXPRESSION_DISPOSITIONS : precise ? ['non-display'] : resource ? ['display', 'non-display', 'bound-reference'] : ['display', 'non-display'];
        if (!dispositions.includes(decision.disposition)) throw invalidInput(`${field}.disposition`, `当前候选仅接受${dispositions.join('、')}`);
        if (!coverageSourceReadProof({ reads: state.investigationReads }, cluster.file)) throw new Error(`请先用read_resource读取实际来源文件 ${cluster.file} 的非空内容；候选摘要或其他文件的读取不能代替`);
        if (precise && !coverageSourceReadProof({ reads: state.investigationReads }, cluster.file, cluster.sourceIndex)) throw new Error('请先用read_resource读取精确候选所在sourceIndex的实际来源；同名的其他来源不能代替');
        if (resource && (!resourceReadProof({ ...decision, reads: state.investigationReads }, cluster)
            || decision.disposition === 'non-display' && !cluster.nonDisplayAllowed
            || decision.disposition === 'bound-reference' && !cluster.boundReferenceAllowed)) throw new Error('资源结案需要完整读取相同sourceIndex的全部字节；non-display不能覆盖已提取文字，bound-reference需要本资源已接受定位，二者均不能覆盖精确候选或原生失败');
        if (expression && !expressionReadProof({ reads: state.investigationReads }, cluster)) throw new Error('请先用read_resource读取表达式所在sourceIndex和完整字节范围，再提交来源决定');
        if (!resource && decision.disposition === 'bound-reference') {
          const knownIds = new Set(currentUnits().map(unit => unit.legacyId ?? unit.id));
          if (!Array.isArray(decision.unitIds) || !decision.unitIds.length || decision.unitIds.some(id => !knownIds.has(id))) throw new Error('显示引用需要inspect_units返回的已有稳定unitIds；未提取来源必须继续适配');
        } else if (decision.unitIds !== undefined) throw new Error('只有表达式bound-reference决定使用unitIds；资源决定由主机绑定当前本机定位集合，不搬运长ID清单');
        if (precise || expression && decision.disposition === 'non-linguistic') {
          if (typeof lab.reviewDisplayCandidates !== 'function') throw Object.assign(new Error('当前实验室未登记精确候选的独立用途复核，不能依据作者说明关闭'), { code: 'DISPLAY_DISPOSITION_REVIEW_REQUIRED' });
          independentCandidates.push({ ...cluster, id: decision.id });
        }
        updated.set(decision.id, { ...decision, version: COVERAGE_DECISION_VERSION, sourceContextHash: outcome.coverage.sourceContextHash,
          ...(precise ? { kind: 'display-candidate', sourceHash: cluster.sourceHash, sourceIndex: cluster.sourceIndex } : expression ? { kind: 'display-expression', sourceHash: cluster.sourceHash, sourceIndex: cluster.sourceIndex } : resource ? { kind: 'resource-file', sourceHash: cluster.sourceHash, sourceIndex: cluster.sourceIndex, bytes: cluster.bytes,
            ...(decision.disposition === 'bound-reference' ? { bindingHash: cluster.bindingHash, bindingCount: cluster.bindingCount } : {}) } : {}),
          reads: structuredClone(state.investigationReads), file: cluster.file, field: cluster.field, decidedAt: stamp(), decidedBy: 'technical-agent' });
      }
      if (independentCandidates.length) {
        const proofs = await lab.reviewDisplayCandidates({ candidates: independentCandidates, gameDir: readDir, workspaceDir, signal });
        for (const candidate of independentCandidates) {
          const proof = proofs.find(item => item.id === candidate.id);
          if (!proof) throw new Error('独立用途结论未覆盖本批全部候选，不能保存部分作者判断');
          updated.set(candidate.id, { ...updated.get(candidate.id), independentReview: proof });
        }
      }
      const proposed = [...updated.values()];
      if (typeof verifyCoverage !== 'function') throw new Error('覆盖决定需要登记主机资源重扫能力');
      const checked = await verifyCoverage({ units: outcome.accepted.flatMap(item => item.units), coverageDecisions: proposed });
      if (!checked || typeof checked.needsAdaptation !== 'boolean') throw new Error('资源重扫需要返回明确覆盖状态');
      const verified = checked.coverageDecisions ?? [];
      if (decisions.some(decision => !verified.some(item => item.id === decision.id && item.evidenceHash === decision.evidenceHash))) throw new Error('资源调查证据已有变化，请重新读取相关文件后提交分类');
      if (typeof lab.saveCoverageDecisions === 'function') await lab.saveCoverageDecisions({ decisions: verified.filter(item => decisions.some(decision => decision.id === item.id)) });
      state.coverageDecisions = verified;
      outcome.coverage = checked; state.remainingCoverage = clean(coverageSummary(outcome.coverage));
      progress(`coverage-decisions:${hash(decisions)}`);
      const delivery = await settleDelivery(execution, { decisions }, { accepted: true,
        taskComplete: !outcome.coverage.needsAdaptation && !recheck && extractionRepairSatisfied(failure, state, outcome.accepted),
        decisions: state.coverageDecisions, remainingCoverage: state.remainingCoverage });
      if (delivery.taskComplete) {
        outcome.result = { status: 'verified', kind: 'coverage-review', extractions: outcome.accepted, units: outcome.accepted.flatMap(item => item.units), coverage: outcome.coverage, coverageDecisions: state.coverageDecisions };
        if (state.partialRecipeId) {
          state.recipeId = state.partialRecipeId;
          delete state.partialRecipeId;
        }
        state.status = 'verified';
      }
      return delivery;
    }),
    inspect_units: define('inspect_units', '分页查看已有文字、稳定 ID 和准确定位，继续补充尚未覆盖的字段。', schema({ file: string, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, []), async ({ file, offset = 0, limit = 50 }) => {
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('文字定位分页参数无效');
      const entries = currentUnits().filter(unit => {
        const carrier = unit.context?.carrier ?? candidateFile(unit);
        return file ? unitFileMatches(unit, file) : inScope(carrier);
      });
      return { total: entries.length, offset, nextOffset: offset + limit < entries.length ? offset + limit : null, units: entries.slice(offset, offset + limit).map(unit => ({ id: unit.legacyId ?? unit.id, source: unit.rawSource ?? unit.source, kind: unit.kind, context: unit.context, locator: unit.locator ?? unit.context?.adaptationLocator })) };
    }),
  };
}

export function scopeChangeTool({
  define,
  host: { project, assignment, state, signal },
  candidates: { assigned, inScope },
  outcome, requestScopeChange,
}) {
  return {
    request_scope_change: define('request_scope_change', '普通联合写入申请只需 requestedWriteFiles、evidenceIds 和 reason。覆盖候选或表达式 id 放在 evidenceIds。仅关联 manage_work_items 已登记项时才填 affectedItemIds，其他情况省略。readDependencyFiles 用于只读导航。', schema({ files: { type: 'array', items: string, maxItems: 20000 },
      requestedWriteFiles: { type: 'array', items: string, maxItems: 20000 }, readDependencyFiles: { type: 'array', items: string, maxItems: 20000 },
      affectedItemIds: { type: 'array', items: string, maxItems: 20000 }, evidenceIds: { type: 'array', items: string, maxItems: 20000 }, reason: string }, ['reason']), async input => {
      const hasScopedFile = file => typeof file === 'string' && file.length > 0 && inScope(file);
      const scopedCoverageIds = input.affectedItemIds?.length ? new Set([
        ...(outcome.coverage?.dynamicCandidates ?? []).filter(item => hasScopedFile(candidateFile(item))).map(displayCandidateIdentity),
        ...(outcome.coverage?.classifiedCandidates ?? []).filter(item => item.kind === 'script_display_expression_candidate' && hasScopedFile(item.file)).map(item => item.id),
        ...[...(outcome.coverage?.resources ?? []), ...(outcome.coverage?.unknownClusters ?? []), ...(outcome.coverage?.nativeReviewIssues ?? [])]
          .filter(item => hasScopedFile(candidateFile(item))).map(item => item.id),
        ...[...(outcome.coverage?.reviewItems ?? []), ...(outcome.coverage?.extractionIssues ?? [])]
          .filter(item => hasScopedFile(reviewResourcePath(item))).map(item => item.id),
      ].filter(Boolean)) : undefined;
      const request = normalizeScopeRequest(input, { assignment: assignment ?? { id: project.id, files: input.requestedWriteFiles ?? input.files ?? [] },
        items: state.workItems, scopedCoverageIds });
      const dependencyCalls = request.readDependencyFiles.map(file => ({ tool: 'read_resource', input: { root: 'source', file, offset: 0, length: 65536 } }));
      if (!assigned || !request.effectiveAssignmentChange) return { accepted: true, status: 'already-authorized', ...request, dependencyCalls };
      state.scopeRequests ??= [];
      if (!state.scopeRequests.some(previous => previous.requestId === request.requestId)) state.scopeRequests.push({ ...request, requestedAt: stamp() });
      state.scopeRequest = { ...request, requestedAt: state.scopeRequests.find(previous => previous.requestId === request.requestId).requestedAt };
      state.coordinationPending = true;
      if (typeof requestScopeChange === 'function') return { ...await requestScopeChange({ ...state.scopeRequest, assignment, signal }), dependencyCalls };
      return { accepted: false, status: 'coordination-required', request: state.scopeRequest, dependencyCalls, nextAction: '已保存关联资源申请，协调器继续处理。' };
    }),
  };
}
