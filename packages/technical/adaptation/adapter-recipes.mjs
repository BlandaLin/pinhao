import { readFile, readdir, open } from 'node:fs/promises';
import path from 'node:path';
import { adaptationBudgetError } from './budget-stop.mjs';
import { checkedPath, ensureRoot, independentRoot, readJson } from './paths.mjs';
import { DISPLAY_DISPOSITION_PROTOCOL, hasCoverageDecisionProof } from '../coverage-decisions.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { normalizedEngine } from '../engine-operations.mjs';
import { hash, timestamp, bindingName, appendRecord } from './adapter-records.mjs';
import { unitsFromValidation } from './adapter-units.mjs';
import { verifyDisplay, validationRejection } from './adapter-validation.mjs';

function reusableCoverageDecision(decision) {
  const pick = (value, fields) => Object.fromEntries(fields.filter(field => value[field] !== undefined).map(field => [field, value[field]]));
  return {
    ...pick(decision, ['version', 'id', 'evidenceHash', 'sourceContextHash', 'file', 'field', 'kind', 'sourceHash', 'sourceIndex', 'bytes', 'bindingHash', 'bindingCount', 'unitIds', 'disposition', 'reason', 'independentReview', 'decidedAt', 'decidedBy']),
    reads: decision.reads.map(receipt => pick(receipt, ['kind', 'file', 'relativePath', 'offset', 'length', 'requestLength', 'limit', 'encoding', 'directory', 'hash', 'sourceCount', 'sourceIndex', 'sourceRootKey', 'sourceRootKeys', 'recursive', 'allowFile', 'route'])),
  };
}

export function createAdapterRecipes({
  displayVerifier, root, executionContext, storageRoot, fileFor, readCandidate, fingerprintsMatch,
  displayInput, proofMatches, lab,
}) {
  async function bindExtraction(recipe, candidate, validation, gameDir, workspaceDir, signal) {
    gameDir = validation.gameDir;
    await fingerprintsMatch(gameDir, validation.resourceHashes, signal);
    workspaceDir = await independentRoot(gameDir, workspaceDir);
    const units = unitsFromValidation(validation);
    const binding = { format: 'pinhao-adapter-binding', version: 1, recipeId: recipe.recipeId, candidateId: candidate.candidateId, codeHash: candidate.codeHash, gameDir: path.resolve(gameDir), ...(validation.sourceView ? { sourceView: validation.sourceView } : {}), ...(validation.representationContracts ? { representationContracts: validation.representationContracts } : {}), ...(validation.verificationPlan ? { verificationPlan: validation.verificationPlan } : {}), resourceHashes: validation.resourceHashes, units, validationId: validation.validationId, runtime: validation.runtime };
    binding.recordNamespace = { root:storageRoot(), ...(executionContext.getStore()?.projectId ? {projectId:executionContext.getStore().projectId} : {}) };
    await appendRecord(path.join(workspaceDir, bindingName), binding);
    const manifestFile = path.join(workspaceDir, 'manifest.json');
    const currentManifest = { engine: candidate.manifest.engine, units: Object.fromEntries(binding.units.map(unit => [unit.id, { ...unit.locator, controls: unit.controls, tokens: unit.tokens }])) };
    try {
      const previous = JSON.parse(await readFile(manifestFile, 'utf8'));
      if (hash(previous) !== hash(currentManifest)) throw new Error('工作台已绑定其他提取版本，请为新版本使用独立工作目录');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const handle = await open(manifestFile, 'wx');
      try { await handle.writeFile(JSON.stringify(currentManifest)); await handle.sync(); } finally { await handle.close(); }
    }
    return { ...validation.extraction, units, binding, workspaceDir, engine: candidate.manifest.engine, sourceFingerprint: hash({ resources: binding.resourceHashes, archive: binding.sourceView?.archiveHash }), validation: { ...validation.checks, runtime: validation.runtime } };
  }

  return {
    async submitRecipe({ candidateId, validationId, metadata = {} }) {
      const candidate = await readCandidate(candidateId);
      const validation = await readJson(fileFor('validations', validationId));
      if (validation.candidateId !== candidateId || validation.codeHash !== candidate.codeHash) throw formatFailure('ADAPTER_PROOF_MISMATCH', '配方晋升需要属于本候选的验证记录', { field: 'validationId' });
      if (!validation.passed || ['stableIds', 'roundtrip', 'sample', 'structure'].some(key => validation.checks[key] !== 'passed')) throw validationRejection(validation, '配方晋升需要主机记录的原样往返和改文小样通过结果');
      if (!await proofMatches(validation, candidate, validation.gameDir)) throw new Error('适配依赖或验证协议已变化，请重新验证配方');
      const recipeId = `recipe-${hash({ candidateId, scope: candidate.manifest.scope }).slice(0, 40)}`;
      const record = { recipeId, candidateId, codeHash: candidate.codeHash, manifest: candidate.manifest, validationId, structuralStatus: 'passed', runtime: validation.runtime, createdAt: timestamp(), toolVersions: { sandbox: 'quickjs-emscripten@0.31.0', protocol: 1 }, metadata: { summary: typeof metadata.summary === 'string' ? metadata.summary.slice(0, 3000) : '', testCases: Array.isArray(metadata.testCases) ? metadata.testCases.filter(item => typeof item === 'string').slice(0, 50) : [] } };
      await appendRecord(fileFor('recipe-candidates', candidateId, true), candidate);
      await appendRecord(fileFor('recipes', recipeId, true), record);
      return record;
    },
    async listRecipes({ engine, files } = {}) {
      const records = [];
      for (const file of (await readdir(path.join(root, 'recipes'))).filter(file => file.endsWith('.json')).sort()) {
        const record = await readJson(path.join(root, 'recipes', file));
        if ((!engine || normalizedEngine(record.manifest.engine) === normalizedEngine(engine)) && (!files || (record.manifest.container ? files.includes(record.manifest.container.file) : record.manifest.scope.files.every(file => files.includes(file))))) records.push(record);
      }
      return records;
    },
    async reviewDisplayCandidates({ candidates, gameDir, workspaceDir, signal }) {
      if (!displayVerifier || typeof displayVerifier.decisionsFresh !== 'function') throw Object.assign(new Error('精确显示候选的非显示结案需要独立用途复核器'), { code: 'DISPLAY_DISPOSITION_REVIEW_REQUIRED' });
      if (!Array.isArray(candidates) || !candidates.length || candidates.some(item => !item.id || !/^[a-f0-9]{64}$/.test(item.evidenceHash ?? ''))) throw new Error('用途结案需要本机当前精确候选与来源摘要');
      candidates = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
      const identity = candidates.map(item => [item.id, item.evidenceHash]);
      const candidate = { candidateId: `disposition-${hash(identity).slice(0, 40)}`, codeHash: hash(identity),
        manifest: { scope: { files: [...new Set(candidates.map(item => item.file))] } } };
      const input = { ...displayInput(candidate, gameDir, signal, workspaceDir), units: candidates.map(item => ({ id: item.id,
        source: item.source, rawSource: item.source, sourceIndex: item.sourceIndex ?? 0,
        locator: item.locator ?? { file: item.file, target: item.target }, context: { ...item.context, file: item.file } })) };
      const review = await verifyDisplay(displayVerifier, input, { candidateId: candidate.candidateId });
      if (!await displayVerifier.decisionsFresh(review, input)) throw Object.assign(new Error('独立用途复核尚未形成完整且新鲜的结论'), { code: 'DISPLAY_DISPOSITION_PENDING', evidence: { decisions: review?.decisions } });
      const proofs = candidates.map(item => {
        const verdict = review.decisions.find(row => row.id === item.id);
        if (verdict?.status !== 'non-display') throw Object.assign(new Error(`候选 ${item.id} 未被独立确认为非显示，继续追踪正文来源，不可关闭`), { code: 'DISPLAY_DISPOSITION_REJECTED', evidence: { id: item.id, status: verdict?.status, reason: verdict?.reason } });
        return { protocol: DISPLAY_DISPOSITION_PROTOCOL, id: item.id, evidenceHash: item.evidenceHash,
          status: verdict.status, reason: verdict.reason, reviewProtocol: review.protocol, dependencies: review.dependencies };
      });
      return proofs;
    },
    async listCoverageDecisions() {
      const records = [];
      const directory = await ensureRoot(path.join(root, 'coverage-recipes'));
      for (const file of (await readdir(directory)).filter(file => /^coverage-[a-f0-9]{40}\.json$/.test(file)).sort()) {
        const record = await readJson(path.join(directory, file));
        if (hasCoverageDecisionProof(record) && `coverage-${hash(record).slice(0, 40)}.json` === file) records.push(record);
      }
      return records.sort((a, b) => (Date.parse(a.decidedAt) || 0) - (Date.parse(b.decidedAt) || 0));
    },
    async saveCoverageDecisions({ decisions }) {
      for (const decision of decisions) {
        if (!hasCoverageDecisionProof(decision)) throw new Error('资源分类需要完整调查证据');
        await appendRecord(fileFor('coverage', `coverage-${hash(decision).slice(0, 40)}`), decision);
        const reusable = reusableCoverageDecision(decision);
        await appendRecord(fileFor('coverage-recipes', `coverage-${hash(reusable).slice(0, 40)}`, true), reusable);
      }
      return { saved: decisions.length };
    },
    async extractRecipe({ recipeId, gameDir, workspaceDir, signal }) {
      const recipe = await readJson(fileFor('recipes', recipeId, true));
      const candidate = await readCandidate(recipe.candidateId);
      // A reusable scope still receives the same real validation on every new resource baseline.
      const validation = await lab.validateAdapter({ candidateId: candidate.candidateId, gameDir, workspaceDir, signal });
      if (!validation.passed) throw validationRejection(validation, '配方在当前游戏中验证未通过');
      return bindExtraction(recipe, candidate, validation, gameDir, workspaceDir, signal);
    },
    async tryRecipes({ gameDir, workspaceDir, engine, files, preferredRecipeIds = [], skipRecipeIds = [], evaluateCoverage, signal }) {
      const preferred = new Map(preferredRecipeIds.filter(Boolean).map((id, index) => [id, index]));
      const skipped = new Set(skipRecipeIds);
      const recipes = (await lab.listRecipes({ engine, files })).filter(recipe => !skipped.has(recipe.recipeId)).sort((a, b) => (preferred.get(a.recipeId) ?? Infinity) - (preferred.get(b.recipeId) ?? Infinity));
      let best;
      for (const recipe of recipes) {
        signal?.throwIfAborted();
        let evaluatingCoverage = false;
        try {
          for (const file of recipe.manifest.container ? [recipe.manifest.container.file] : recipe.manifest.scope.files) await checkedPath(gameDir, file);
          const candidate = await readCandidate(recipe.candidateId);
          const validation = await lab.validateAdapter({ candidateId: candidate.candidateId, gameDir, workspaceDir, signal });
          if (adaptationBudgetError(validation.error)) throw Object.assign(new Error(validation.error.message), validation.error);
          if (!validation.passed) continue;
          const preview = { ...validation.extraction, engine: candidate.manifest.engine, sourceFingerprint: hash(validation.resourceHashes), recipeId: recipe.recipeId,
            binding: { recipeId: recipe.recipeId, candidateId: candidate.candidateId, validationId: validation.validationId },
            validation: { ...validation.checks, runtime: validation.runtime } };
          evaluatingCoverage = true;
          const coverage = evaluateCoverage ? await evaluateCoverage(preview) : undefined;
          if (evaluateCoverage && (!coverage || typeof coverage.needsAdaptation !== 'boolean')) throw new Error('主机覆盖检查需要返回明确的资源处理状态');
          const remaining = coverage ? (coverage.summary?.unresolvedCandidates ?? coverage.dynamicCandidates?.length ?? 0)
            + (coverage.resources?.filter(item => item.kind === 'display-text-candidate').length ?? 0)
            + (coverage.extractionIssues?.length ?? 0) + (coverage.structuralRecoveryWarnings ?? 0) : 0;
          const rank = [coverage?.needsAdaptation ? 1 : 0, remaining, -preview.units.length, preferred.get(recipe.recipeId) ?? Infinity];
          if (!best || rank.some((value, index) => value < best.rank[index] && rank.slice(0, index).every((earlier, n) => earlier === best.rank[n]))) best = { recipe, candidate, validation, coverage, rank };
          if (coverage && !coverage.needsAdaptation) break;
        }
        catch (error) { if (signal?.aborted || evaluatingCoverage || adaptationBudgetError(error) || error.code === 'WORKSPACE_EXECUTION_AUTH_REQUIRED') throw error; }
      }
      if (!best) return null;
      const selectedWorkspace = evaluateCoverage || preferredRecipeIds.length ? path.join(workspaceDir, best.recipe.recipeId) : workspaceDir;
      const extraction = await bindExtraction(best.recipe, best.candidate, best.validation, gameDir, selectedWorkspace, signal);
      return { ...extraction, ...(best.coverage ? { checkedCoverage: best.coverage } : {}) };
    },
  };
}
