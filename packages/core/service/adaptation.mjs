import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { recoverAdaptationBudget } from '../adaptation-budget.mjs';
import {
  createAcceptanceLedger, persistAcceptedBatch, readAcceptedBatch, discoverAcceptedBatches,
  matchesAcceptedBatchOwner,
} from '../accepted-batches.mjs';
import { sha256, validateTranslation } from '../../exchange/index.mjs';
import { scanTerminology } from '../glossary.mjs';
import { createAdaptationSource, prepareSupplement, readSupplementManifest } from '../adaptive-worker.mjs';
import { planAdaptationJobs, runAdaptationPool, scopeAdaptationCoverage } from '../../technical/adaptation-pool.mjs';
import { resourcePrefilterReason } from '../../technical/resource-routing.mjs';
import { findCheckpointFile } from '../../technical/adaptation/checkpoint-files.mjs';
import { createCoverageBatcher } from '../../technical/coverage-batcher.mjs';
import { readJson as readAdapterRecord, checkedPath as checkedAdapterPath } from '../../technical/adaptation/paths.mjs';
import { selectSupplementalUnits, adaptationUnitLocationKey } from '../adaptation-results.mjs';
import { readRecordSourceContexts } from '../../technical/adaptation/record-context.mjs';
import { nativeWorkbenchIdentity } from '../native-tools.mjs';
import { buildStoryContext } from '../../exchange/story.mjs';
import { REVIEW_DIAGNOSTICS_VERSION, groupReviewDiagnostics, describeRemainingCoverage, markCoverageStale } from '../../technical/review-diagnostics.mjs';
import { now } from './project-state.mjs';
import { hostFailure, storageFailureMessage, failureDetails } from './failures.mjs';
import { extractedUnit, withControlEvidence } from './source-evidence.mjs';
import { compactReviewItems, extractionCoverageFailure, saveStoryMaterial } from './project-preparation.mjs';

const windowStopMessage = remaining => `技术适配测试预算已用完，剩余 ${remaining} 项资源未解决。请明确追加测试预算后继续。`;

export function createAdaptationTasks({
  projectState, connections, nativeRuntime, issues, taskPlanning, preparation, recordRoleMapsFor,
  adaptationWindowLimit, diagnostics, lifecycle, active, taskSlotWaiters, budgetFor, errorMessage, wake,
}) {
  const { store, textSnapshot, requiredProject, updateProject } = projectState;
  const { getSettings, connectionFor } = connections;
  const {
    updateCapability, nativeTools, getLab, scanResources, adaptResources, adaptationRetryContext, workerCall,
  } = nativeRuntime;
  const { addIssue, resolveIssues, updateReviewIssue, reportExtractionIssues } = issues;
  const { plan } = taskPlanning;
  const { stageWorkbench, prepareProject } = preparation;

  async function deferRemainingAdaptation(projectId, signal) {
    const project = requiredProject(projectId);
    if (!(project.prepared || project.nativePrepared) || !store.counts(projectId).total) throw new Error('请先完成可用文字的提取与原样回写检查');
    try { await workerCall('roundtrip', { projectId, workspaceDir: project.workbenchDir }, signal); }
    catch (error) {
      if (!signal?.aborted) updateProject(projectId, { roundtripError: errorMessage(error) });
      throw error;
    }
    signal?.throwIfAborted();
    updateProject(projectId, { prepared: true, adaptationDeferred: true, roundtripError: undefined,
      technicalPlan: project.technicalPlan ?? { decision: 'verified-partial', summary: '已验证文字继续制作，剩余资源保留原文', selectedCandidateIds: [] },
      stage: '使用已验证文字继续制作', lastError: undefined });
    addIssue(projectId, 'coverage-deferred', `已验证文字继续制作；${describeRemainingCoverage(project.coverage)}。尚未处理的内容保留原文，可继续补漏。`, undefined, 'warning');
  }

  async function executeAdaptation(initial, signal) {
    const projectId = initial.projectId;
    let project = requiredProject(projectId);
    const task = { ...initial, status: 'running', attempts: initial.attempts + 1,
      ...(project.adaptationRequest?.missingClues ? { missingClues: project.adaptationRequest.missingClues } : {}) };
    if (!initial.reconciliationOnly) store.putTask(projectId, task);
    // Coverage is settled when the ledger itself reports a terminal state; a ledger that still lists
    // a trigger or an unresolved candidate keeps adapting whatever the per-job outcomes say.
    const coverageSettled = coverage => {
      if (!coverage) return false;
      if (!coverage.needsAdaptation || coverage.completeness === 'complete') return true;
      return !(coverage.triggers?.length) && (coverage.summary?.unresolvedCandidates ?? 0) === 0;
    };
    // Adapter-required candidates are kept out of the trigger list on purpose, so a settled ledger can still
    // hide an unresolved expression. They buy one planned attempt instead of owed coverage: this widens only
    // "should a job be planned", never "is the project settled", so an unsolvable adapter cannot pin a stage.
    const adapterAttemptPending = coverage => (coverage?.summary?.adapterCandidates ?? 0) > 0;
    const reservations = new Set();
    const acquireSlot = ({ worker: slot, signal: admissionSignal }) => {
      if (slot === 0) { admissionSignal.throwIfAborted(); return () => {}; }
      return new Promise((resolve, reject) => {
        const id = `adaptation:${task.id}:${slot}`;
        const clean = () => { taskSlotWaiters.delete(attempt); admissionSignal.removeEventListener('abort', cancel); };
        const cancel = () => { clean(); reject(admissionSignal.reason ?? Object.assign(new Error('技术任务已停止'), { name: 'AbortError' })); };
        const attempt = () => {
          if (admissionSignal.aborted || lifecycle.closing || lifecycle.closed || !active.has(task.id)) { cancel(); return; }
          if (active.size >= getSettings().concurrency) return;
          clean();
          active.set(id, { projectId, controller: active.get(task.id).controller }); reservations.add(id);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true; reservations.delete(id); active.delete(id); wake();
          });
        };
        taskSlotWaiters.add(attempt); admissionSignal.addEventListener('abort', cancel, { once: true });
        if (admissionSignal.aborted) cancel(); else wake();
      });
    };
    let nativeWorkDir;
    const repairRequired = project.adaptationRequest?.kind === 'build-repair';
    const incrementalRecheck = project.adaptationRequest?.kind === 'incremental-recheck';
    let commit = Promise.resolve(), roundAdded = 0, writerReplaced = false, budgetOwner;
    try {
      budgetOwner = budgetFor(project);
      budgetOwner.reconcile();
      const connection = initial.reconciliationOnly ? undefined : await connectionFor('technical', task.connection);
      const technicalDir = path.join(project.workspaceDir, 'technical', project.adaptationRequest.id);
      await recoverAdaptationBudget({ owner: budgetOwner, directory: technicalDir, signal });
      nativeWorkDir = path.join(technicalDir, 'adapter-workbench');
      const sourceRoot = project.prepared || project.nativePrepared ? (project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.')) : project.gameDir;
      const sourceRoots = [...new Set([sourceRoot, path.resolve(project.gameDir, project.resourceRoot ?? '.'), ...(project.technicalSourceRoots ?? [])])];
      const sourceCopyPath = path.join(technicalDir, 'source');
      const resourceJobs = repairRequired || incrementalRecheck ? [] : planAdaptationJobs(project.coverage, { partition: Boolean(project.prepared || project.nativePrepared),
        scopeRequests: project.adaptationRequest.scopeRequests ?? [] });
      const files = resourceJobs.length && resourceJobs.every(job => job.files?.length)
        ? [...new Set(resourceJobs.flatMap(job => job.files))] : undefined;
      const copySourceFiles = (files, { workDir } = {}) => createAdaptationSource({ gameDir: sourceRoot, sourceRoots,
        outputDir: sourceCopyPath, files, dependencyWorkDir: workDir, returnDetails: true, signal });
      if (!initial.reconciliationOnly) updateProject(projectId, { stage: '核对技术资源', adaptationProgress: { ...project.adaptationProgress, status: 'copying', attempts: 0, addedUnits: 0, blocked: false } });
      const sourceDir = await createAdaptationSource({ gameDir: sourceRoot, sourceRoots, outputDir: sourceCopyPath, files, signal,
        onProgress: ({ copied, reused = 0, processed, total }) => { if (!signal.aborted && !lifecycle.closed) updateProject(projectId, { stage: `技术资源 ${processed ?? copied} / ${total ?? copied} · 复用 ${reused} · 补齐 ${copied}` }); },
      });
      const checkOriginalSources = async writeSet => {
        const sources = JSON.parse(await readFile(`${sourceCopyPath}.snapshot.json`, 'utf8'));
        const originalRoots = new Map();
        for (const file of writeSet) {
          const original = sources.files.find(row => row.relative === file);
          if (!original) throw Object.assign(new Error('接入资源缺少真实来源绑定'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
          const root = (sources.sourceRoots ?? [sources.source])[original.sourceIndex ?? 0];
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(await checkedAdapterPath(root, file))) { signal.throwIfAborted(); digest.update(chunk); }
          if (digest.digest('hex') !== original.sha256) throw Object.assign(new Error('原版资源在接受后已变化，保留配方等待重验'), { code: 'INTEGRATION_SOURCE_STALE', hostFailure: true });
          originalRoots.set(file, root);
        }
        return originalRoots;
      };
      if (project.nativeStage?.path) {
        const relative = path.relative(project.workspaceDir, project.nativeStage.path);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('原生暂存结果需要位于当前项目内');
        const staged = JSON.parse(await readFile(project.nativeStage.path, 'utf8'));
        await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(project.workspaceDir, 'nr'), ...staged });
      }
      const acceptanceDirectory = path.join(technicalDir, 'accepted-receipts');
      const capabilities = await (await getLab()).describeVerificationCapabilities?.();
      if (capabilities?.fingerprint) updateProject(projectId, { verificationCapabilityFingerprint: capabilities.fingerprint });
      const acceptance = createAcceptanceLedger({ store, projectId, adaptationRequestId: project.adaptationRequest.id });
      const publication = () => requiredProject(projectId).publication ?? { generation: 0, workbenchDir: requiredProject(projectId).workbenchDir };
      const nextPublication = patch => ({ ...publication(), ...patch, generation: publication().generation + 1 });
      let lastCoverage;
      const refreshCoverage = async (extraUnits = [], decisions = requiredProject(projectId).coverageDecisions ?? []) => {
        const current = requiredProject(projectId), snapshot = textSnapshot(projectId);
        const existing = snapshot.legacyById ??= new Map(snapshot.units.map(unit => [unit.legacyId ?? unit.id, unit]));
        const additional = extraUnits.filter(unit => {
          const previous = existing.get(unit.legacyId ?? unit.id);
          return !previous || previous.source !== unit.source
            || adaptationUnitLocationKey(previous) !== adaptationUnitLocationKey(unit);
        });
        const coverage = { ...await scanResources({ projectId, rootDir: sourceRoot, sourceRoots: sourceRoots.slice(1), decisions,
          inventory: { ...current.inventory, coverage: current.inventory?.nativeCoverage },
          units: [...snapshot.units, ...additional], signal }), stale: false, addedUnitsSinceScan: 0 };
        lastCoverage = { coverage, version: snapshot.version, inventory: current.inventory, decisionsHash: sha256(decisions) };
        return coverage;
      };
      const checkCoverage = createCoverageBatcher(extraction => refreshCoverage(extraction.units,
        extraction.coverageDecisions ?? requiredProject(projectId).coverageDecisions ?? []));
      const integratedReviews = new Set();
      const integrateNativeReviews = async inputs => {
        const receipts = [];
        for (const input of inputs) {
          if (!integratedReviews.has(input.id) && !receipts.some(receipt => receipt.id === input.id)) receipts.push(await nativeTools.resolveNativeReview({ receiptId: input.id, gameDir: sourceDir, workDir: input.workDir, signal }));
        }
        if (!receipts.length) return;
        const receipt = receipts[0], decisions = new Map();
        for (const item of receipts) {
          if (sha256(item.baseline) !== sha256(receipt.baseline)) throw new Error('原生字段合批需要相同的验证基线');
          for (const decision of item.decisions) {
            if (decisions.has(decision.groupId) && sha256(decisions.get(decision.groupId)) !== sha256(decision)) throw new Error('同一原生类型组包含冲突决定，已有成果保持原样');
            decisions.set(decision.groupId, decision);
          }
        }
        const current = requiredProject(projectId);
        const nativePublicationVersion = sha256([current.adaptationRequest?.id, current.adaptationRequest?.jobs,
          current.adaptationRequest?.ownerTransfers, current.sourceFingerprint, current.publication?.generation ?? 0, current.workbenchDir]);
        const sameBaseline = receipts.length === 1 && receipt.extraction && receipt.baseline
          && sha256(await nativeWorkbenchIdentity(current.workbenchDir)) === sha256(receipt.baseline);
        // A receipt already validated this result. Rebase only when an earlier concurrent
        // receipt advanced the main workbench, so its accepted bindings cannot be lost.
        let extraction = receipt.extraction;
        if (!sameBaseline) {
          const outputDir = await nativeTools.allocateReviewWorkbench({ workDir: nativeWorkDir, reviewDir: path.join(current.workspaceDir, 'nf') });
          try {
            extraction = await workerCall('native_adapt', { projectId, workspaceDir: current.workbenchDir, outputDir, decisions: [...decisions.values()] }, signal);
            for (const expected of decisions.values()) {
              const accepted = extraction.nativeReviewDecisions?.find(item => item.groupId === expected.groupId && item.evidenceHash === expected.evidenceHash
                && item.file === expected.file && item.disposition === expected.disposition);
              if (!accepted || (expected.fields ?? []).some(field => !(accepted.fields ?? []).some(actual => sha256(actual.path) === sha256(field.path)
                && actual.kind === field.kind && (field.displaySites ?? []).every(site => actual.displaySites?.includes(site))))) throw new Error('原生字段合批需要保留全部已验证字段及显示绑定');
            }
            const check = await workerCall('roundtrip', { projectId, workspaceDir: extraction.workspaceDir ?? extraction.workDir }, signal);
            if (check?.passed === false || check?.valid === false || check?.byteIdentical === false) throw new Error('原生字段合批的无改动回写检查失败');
            await nativeTools.finishReviewWorkbench({ workspaceDir: outputDir, status: 'verified', receipts: receipts.map(item => item.id),
              baseline: await nativeWorkbenchIdentity(current.workbenchDir), decisions: [...decisions.values()], validation: check });
          } catch (error) {
            await nativeTools.finishReviewWorkbench({ workspaceDir: outputDir, status: 'failed', receipts: receipts.map(item => item.id),
              error: { code: error.code, message: String(error.message ?? error) } });
            throw error;
          }
        }
        const workbenchDir = extraction.workspaceDir ?? extraction.workDir;
        if (!workbenchDir || !Array.isArray(extraction.units)) throw new Error('原生字段接入需要完整可回写的文字工作台');
        try { await writeFile(path.join(workbenchDir, 'pinhao-composite-adapter.json'), await readFile(path.join(current.workbenchDir, 'pinhao-composite-adapter.json'))); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (current.publication?.compositeManifestRef) {
          const file = current.publication.compositeManifestRef.file;
          await mkdir(path.dirname(path.join(workbenchDir, file)), { recursive: true });
          await writeFile(path.join(workbenchDir, file), await readFile(path.join(current.workbenchDir, file)));
        }
        const incoming = await withControlEvidence(extraction.units.map(raw => extractedUnit(projectId, raw)), workbenchDir, current.scriptBinding, extraction.engine);
        const existing = new Map(store.units(projectId).map(unit => [unit.id, unit]));
        const seen = new Set(), additions = [];
        for (const unit of incoming) {
          if (seen.has(unit.id)) throw new Error('原生字段接入发现重复文字 ID');
          seen.add(unit.id);
          const previous = existing.get(unit.id);
          if (previous) {
            if (previous.sourceHash !== unit.sourceHash || sha256(previous.tokens) !== sha256(unit.tokens)
                || previous.context?.controlFingerprint !== unit.context?.controlFingerprint) throw new Error('原生字段接入的基线已变化，已有译文保持原样');
          } else { validateTranslation(unit, unit.translation); additions.push(unit); }
        }
        const stagedFile = path.join(workbenchDir, 'technical', 'pinhao-native-extraction.json');
        const staged = JSON.parse(await readFile(current.nativeStage.path, 'utf8'));
        if (staged.extraction.units.some(raw => !seen.has(extractedUnit(projectId, raw).id))) throw new Error('原生字段接入需要保留已有原生文字与回写定位');
        await writeFile(stagedFile, JSON.stringify({ probe: staged.probe, extraction }));
        signal.throwIfAborted();
        const diagnostics = groupReviewDiagnostics(extraction.reviewItems ?? []);
        await checkOriginalSources([...new Set(receipts.flatMap(item => item.files ?? item.decisions.map(decision => decision.file)))]);
        store.transaction(projectId, () => {
          signal.throwIfAborted();
          const latest = requiredProject(projectId);
          if (sha256([latest.adaptationRequest?.id, latest.adaptationRequest?.jobs, latest.adaptationRequest?.ownerTransfers,
            latest.sourceFingerprint, latest.publication?.generation ?? 0, latest.workbenchDir]) !== nativePublicationVersion)
            throw Object.assign(new Error('原生接入版本已变化，保留成果等待重新对账'), { code: 'INTEGRATION_PENDING', hostFailure: true });
          const position = store.counts(projectId).total;
          additions.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
          updateProject(projectId, { workbenchDir, publication: nextPublication({ workbenchDir }),
            ...(latest.nativePrepared && additions.length ? { prepared: true } : {}),
            coverage: markCoverageStale(latest.coverage, additions.length), nativeStage: { ...latest.nativeStage, path: stagedFile, unitCount: incoming.length, status: 'verified',
            initialWorkbenchDir: latest.nativeStage.initialWorkbenchDir ?? project.workbenchDir, previousWorkbenchDir: current.workbenchDir },
            sourceFingerprint: additions.length ? sha256([...existing.values(), ...additions]
              .map(unit => [unit.legacyId, unit.sourceHash, unit.tokens, unit.context?.controlFingerprint,
                adaptationUnitLocationKey(unit)])
              .sort(([left], [right]) => left.localeCompare(right))) : latest.sourceFingerprint,
            inventory: { ...latest.inventory, nativeManifestPath: path.join(workbenchDir, 'manifest.json'), reviewItems: compactReviewItems(extraction.reviewItems ?? []),
              nativeCoverage: extraction.coverage, processedResources: extraction.processedResources ?? latest.inventory.processedResources,
              unitCount: position + additions.length, kinds: [...new Set([...existing.values(), ...additions].map(unit => unit.kind))] },
            adaptationRequest: { ...latest.adaptationRequest, integratedUnitIds: [...(latest.adaptationRequest?.integratedUnitIds ?? []), ...additions.map(unit => unit.id)] } });
        });
        nativeTools.commitReviewWorkbenches({ workspaceDirs: [...receipts.map(item => item.extraction.workspaceDir ?? item.extraction.workDir), workbenchDir] });
        roundAdded += additions.length;
        updateReviewIssue(projectId, diagnostics);
        await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(current.workspaceDir, 'nr'), probe: staged.probe, extraction });
        receipts.forEach(item => integratedReviews.add(item.id));
      };
      let pendingReviews = [], reviewFlush;
      const enqueueNativeReviews = inputs => new Promise((resolve, reject) => {
        pendingReviews.push({ inputs, resolve, reject });
        if (reviewFlush) return;
        reviewFlush = commit.then(async () => {
          // Join receipts already arriving in this turn; independent validation remains concurrent.
          await new Promise(setImmediate);
          const requests = pendingReviews; pendingReviews = []; reviewFlush = undefined;
          const groups = new Map();
          try {
            for (const request of requests) for (const input of request.inputs) {
              if (integratedReviews.has(input.id)) continue;
              const receipt = await nativeTools.resolveNativeReview({ receiptId: input.id, gameDir: sourceDir, workDir: input.workDir, signal });
              const key = sha256(receipt.baseline), groupsForBaseline = groups.get(key) ?? [];
              let group = groupsForBaseline.at(-1);
              if (!group || group.decisions + receipt.decisions.length > 100) { group = { inputs: [], decisions: 0 }; groupsForBaseline.push(group); groups.set(key, groupsForBaseline); }
              if (!group.inputs.some(item => item.id === input.id)) { group.inputs.push(input); group.decisions += receipt.decisions.length; }
            }
            for (const groupsForBaseline of groups.values()) for (const group of groupsForBaseline) await integrateNativeReviews(group.inputs);
            requests.forEach(request => request.resolve());
          } catch (error) { requests.forEach(request => request.reject(error)); }
        });
        commit = reviewFlush.catch(() => {});
      });
      const verifyCoverage = async extraction => {
        if (extraction.nativeReviews?.length) {
          await enqueueNativeReviews(extraction.nativeReviews);
        }
        return checkCoverage(extraction);
      };
      if (project.nativeStage?.retainedWorkbenches?.length) {
        const restored = await nativeTools.restoreNativeReviews({ gameDir: sourceDir, workDir: nativeWorkDir,
          projectDir: project.workspaceDir, retained: project.nativeStage.retainedWorkbenches, signal });
        if (restored.receipts.length) {
          try { await enqueueNativeReviews(restored.receipts); }
          catch (error) {
            signal.throwIfAborted();
            restored.failures.push({ code: error.code ?? 'NATIVE_REVIEW_REBASE_PENDING', message: errorMessage(error) });
          }
        }
        const current = requiredProject(projectId);
        updateProject(projectId, { nativeStage: { ...current.nativeStage, reviewRestore: {
          restored: restored.receipts.length, failures: restored.failures } } });
        for (const failure of restored.failures) addIssue(projectId, 'adaptation', `待接入候选已保留：${failure.message}`, undefined, 'warning', failure);
      }
      // Restored receipts can carry older diagnostics; project coverage from the latest accepted workbench.
      const currentStage = requiredProject(projectId);
      if (currentStage.nativeStage?.path) {
        const staged = JSON.parse(await readFile(currentStage.nativeStage.path, 'utf8'));
        if (staged.probe?.engine === 'Unity') {
          const projected = await workerCall('native_review', { projectId, workspaceDir: currentStage.workbenchDir, acceptedOnly: true, coverageOnly: true }, signal);
          if (!Array.isArray(projected?.reviewItems)) throw new Error('原生显示覆盖检查需要返回完整待处理清单');
          staged.extraction.reviewItems = projected.reviewItems;
          updateProject(projectId, { inventory: { ...currentStage.inventory, reviewItems: compactReviewItems(projected.reviewItems) } });
          updateReviewIssue(projectId, groupReviewDiagnostics(projected.reviewItems));
          await nativeTools.seed({ gameDir: sourceDir, workDir: nativeWorkDir, reviewDir: path.join(project.workspaceDir, 'nr'), ...staged });
        }
      }
      const integrate = async (item, acceptedRecord, recovery) => {
        const current = requiredProject(projectId);
        const baseGeneration = publication().generation;
        const baseSource = current.sourceFingerprint;
        const firstWorkbench = !(current.prepared || current.nativePrepared);
        const textVersion = store.unitVersion(projectId);
        const writeSet = item.binding?.sourceView ? [item.binding.sourceView.container.file]
          : [...new Set([...(item.units ?? []).map(unit => unit.context?.carrier ?? unit.locator?.file),
            ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)].filter(Boolean))];
        const ownerFingerprint = () => {
          const request = requiredProject(projectId).adaptationRequest;
          const origin = acceptedRecord.payload.originOwnerId;
          const owner = (request?.jobs ?? []).find(job => matchesAcceptedBatchOwner(acceptedRecord.payload, job, recovery)
            && (!job.files || writeSet.every(file => job.files.includes(file))));
          const transfer = (request?.ownerTransfers ?? []).find(row => row.originOwnerId === origin
            && row.originRevision === acceptedRecord.payload.assignmentRevision
            && writeSet.every(file => row.files.includes(file)) && request.jobs.some(job => job.id === row.targetOwnerId));
          if (!owner && !transfer) throw Object.assign(new Error('已接受成果的写入归属已改变，保留回执等待对账'), { code: 'INTEGRATION_OWNER_STALE', hostFailure: true });
          return sha256([owner ?? transfer, request?.ownerTransfers]);
        };
        const ownerRevision = ownerFingerprint();
        const checkProof = async () => {
          const adapter = await getLab();
          const proof = await adapter.assertAcceptedFresh?.({ extraction: item, gameDir: sourceDir, projectId, signal });
          const originalRoots = await checkOriginalSources(writeSet);
          return { proof, originalRoots };
        };
        const { proof, originalRoots } = await checkProof();
        const assertPublication = () => {
          const latest = requiredProject(projectId);
          signal.throwIfAborted();
          if (latest.adaptationRequest?.id !== project.adaptationRequest.id || publication().generation !== baseGeneration
              || latest.sourceFingerprint !== baseSource || ownerFingerprint() !== ownerRevision || latest.workbenchDir !== current.workbenchDir
              || (firstWorkbench && (latest.prepared !== current.prepared || latest.nativePrepared !== current.nativePrepared || store.unitVersion(projectId) !== textVersion))) throw Object.assign(new Error('接入版本已改变，保留成果等待重新对账'), { code: 'INTEGRATION_PENDING', hostFailure: true });
        };
        const publish = async (action, result) => {
          const commitPublication = () => acceptance.commit(acceptedRecord.id, () => { assertPublication(); action(); return result; });
          const adapter = await getLab();
          return adapter.withAcceptedPublication ? adapter.withAcceptedPublication({ extraction: item, projectId, gameDir: sourceDir, signal, commit: commitPublication }) : commitPublication();
        };
        if (!item.workspaceDir || !Array.isArray(item.units)) throw new Error('已验证配方需要独立工作台和文字定位');
        const readAcceptedRecordContexts = async () => {
          const sourceView = item.binding?.sourceView;
          if (!proof?.resourceHashes || sourceView && sourceView.container.format !== 'zip') return new Map();
          const files = [...new Set(item.units.map(unit => unit.locator?.file).filter(file =>
            /\.(csv|tsv|json)$/i.test(file ?? '') && Object.hasOwn(proof.resourceHashes, file)))];
          if (!files.length) return new Map();
          const memberBytes = sourceView && await nativeTools.readVerifiedArchiveMembers({
            sourceView, files, gameDir: originalRoots.get(sourceView.container.file), workDir: path.join(technicalDir, 'record-evidence'), signal,
          });
          // Only the local host can supply human confirmations. Accepted batches contain writer data.
          const roleMaps = await recordRoleMapsFor?.({ projectId });
          return readRecordSourceContexts({ projectId, units: item.units, sourceRoots: originalRoots,
            sourceView, memberBytes, resourceHashes: proof.resourceHashes, roleMaps, signal });
        };
        if (firstWorkbench) {
          if (!item.units.length) throw Object.assign(new Error('首次工作台材料尚未准备好'), { code: 'INTEGRATION_PENDING', hostFailure: true });
          const existing = store.units(projectId);
          const contexts = await readAcceptedRecordContexts();
          const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing, recordContexts: contexts });
          const probe = { engine: item.engine ?? current.engine, root: '.', capabilities: { extract: true, nativeBuild: true, assist: false } };
          const { layout, coverage, units } = await stageWorkbench({ project: current, probe, extraction: item, extractedWorkbench: item.workspaceDir,
            scripts: { units: [], binding: current.scriptBinding ?? null }, allowAdditional: true, admitSourceContext: false, recordContexts: contexts, signal });
          const previousUnits = new Map(existing.map(unit => [unit.id, unit]));
          for (const unit of units) {
            const previous = previousUnits.get(unit.id);
            if (previous && (previous.context?.controlFingerprint !== unit.context?.controlFingerprint || sha256(previous.tokens ?? []) !== sha256(unit.tokens ?? [])))
              throw Object.assign(new Error('首次工作台的文字控制符已变化，保留已有文字等待核对'), { code: 'ADAPTER_ACCEPTED_STALE' });
          }
          const newIds = new Set(selected.units.map(unit => unit.id));
          const additions = units.filter(unit => newIds.has(unit.id));
          const materialDir = path.join(technicalDir, 'first-workbench', acceptedRecord.id);
          const storyMaterial = await saveStoryMaterial(materialDir, buildStoryContext(units, { sourceRevision: layout.sourceFingerprint }));
          const stagedFile = path.join(materialDir, 'pinhao-native-extraction.json');
          await writeFile(stagedFile, JSON.stringify({ probe, extraction: item }));
          await checkProof();
          const failure = extractionCoverageFailure(coverage);
          await publish(() => {
            const latest = requiredProject(projectId);
            additions.forEach((unit, index) => {
              validateTranslation(unit, unit.translation);
              store.putUnit(projectId, unit, existing.length + index);
              store.addRevision(projectId, unit);
            });
            store.patchProject(projectId, { ...layout, engine: probe.engine, prepared: true, nativePrepared: true, coverage, storyMaterial,
              nativeStage: { path: stagedFile, unitCount: units.length, revision: nativeRuntime.revision, status: 'verified' },
              reviewDiagnosticsVersion: REVIEW_DIAGNOSTICS_VERSION, nativeDependencyFailure: undefined, roundtripError: undefined,
              adaptationDeferred: false, stage: '文字工作台就绪', lastError: undefined, updatedAt: now(),
              publication: nextPublication({ workbenchDir: item.workspaceDir }),
              adaptationRequest: { ...latest.adaptationRequest, ...(failure ? { failure } : {}),
                integratedUnitIds: [...new Set([...(latest.adaptationRequest.integratedUnitIds ?? []), ...units.map(unit => unit.id)])] } });
            resolveIssues(projectId, ['adapter']);
          }, { addedUnits: additions.length, registryChanged: true, generation: baseGeneration + 1 });
          updateCapability(probe.engine, probe.capabilities);
          reportExtractionIssues(projectId, item);
          roundAdded += additions.length;
          return additions.length;
        }
        if (current.adaptationRequest?.kind === 'build-repair') {
          const sameIdentity = (raw, previous) => previous && raw.source === previous.source
            && adaptationUnitLocationKey(raw)
            && adaptationUnitLocationKey(raw) === adaptationUnitLocationKey(previous)
            && sha256(raw.tokens ?? []) === sha256(previous.tokens ?? [])
            && sha256(Object.fromEntries(Object.entries(raw.controls ?? {}).sort(([a], [b]) => a.localeCompare(b)))) === (previous.context?.controlFingerprint ?? sha256({}));
          const existing = new Map(store.units(projectId).map(unit => [unit.legacyId, unit]));
          let binding;
          try { binding = await readAdapterRecord(path.join(current.workbenchDir, 'pinhao-adapter-binding.json')); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (binding && item.units.length === binding.units.length && item.units.every(raw => binding.units.some(previous => previous.id === (raw.legacyId ?? raw.id)) && sameIdentity(raw, existing.get(raw.legacyId ?? raw.id)))) {
            try {
              const composite = await readFile(path.join(current.workbenchDir, 'pinhao-composite-adapter.json'));
              await writeFile(path.join(item.workspaceDir, 'pinhao-composite-adapter.json'), composite);
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (current.publication?.compositeManifestRef) {
              const file = current.publication.compositeManifestRef.file;
              await mkdir(path.dirname(path.join(item.workspaceDir, file)), { recursive: true });
              await writeFile(path.join(item.workspaceDir, file), await readFile(path.join(current.workbenchDir, file)));
            }
            await workerCall('roundtrip', { projectId, workspaceDir: item.workspaceDir }, signal);
            await checkProof();
            await publish(() => updateProject(projectId, { workbenchDir: item.workspaceDir,
              publication: nextPublication({ workbenchDir: item.workspaceDir }),
              inventory: { ...current.inventory, nativeManifestPath: path.join(item.workspaceDir, 'manifest.json') } }), { addedUnits: 0, registryChanged: true, generation: baseGeneration + 1 });
            writerReplaced = true;
            return 0;
          }
          let composite;
          try { composite = await readSupplementManifest(current.workbenchDir, current.publication?.compositeManifestRef); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          const repairable = new Set(composite?.adapters?.flatMap(adapter => adapter.unitIds) ?? []);
          const replacements = item.units.filter(raw => repairable.has(raw.legacyId ?? raw.id) && sameIdentity(raw, existing.get(raw.legacyId ?? raw.id)));
          if (replacements.length) {
            const registry = await prepareSupplement({ workspaceDir: current.workbenchDir, adapterWorkspaceDir: item.workspaceDir,
              unitIds: replacements.map(raw => raw.legacyId ?? raw.id), units: replacements,
              files: [...new Set([...replacements.map(raw => raw.locator.file), ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)])],
              baselineDir: item.binding?.sourceView ? item.binding.gameDir : sourceDir, sourceRoot, resourceRoot: current.resourceRoot,
              replaceVerified: true, sourceView: item.binding?.sourceView,
              currentManifestRef: current.publication?.compositeManifestRef, verificationPlan: item.binding?.verificationPlan });
            await checkProof();
            await publish(() => { if (registry.registryChanged) updateProject(projectId, { publication: nextPublication({ compositeManifestRef: registry.manifestRef }) }); },
              { addedUnits: 0, registryChanged: registry.registryChanged, generation: baseGeneration + Number(registry.registryChanged) });
            writerReplaced = true;
            return 0;
          }
        }
        const nativeLocations = await (await import('../../technical/coverage.mjs')).resolveNativeLocations({ inventory: current.inventory, units: textSnapshot(projectId).units, roots: [sourceDir], signal });
        const selected = selectSupplementalUnits({ projectId, incoming: item.units, existing: store.units(projectId), nativeLocations, recordContexts: await readAcceptedRecordContexts() });
        if (!selected.units.length) {
          await checkProof();
          await publish(() => {}, { addedUnits: 0, registryChanged: false, generation: baseGeneration });
          return 0;
        }
        const registry = await prepareSupplement({ workspaceDir: current.workbenchDir, adapterWorkspaceDir: item.workspaceDir,
          unitIds: selected.rawUnits.map(unit => unit.legacyId ?? unit.id), units: selected.rawUnits,
          files: [...new Set([...selected.rawUnits.map(unit => unit.locator.file), ...(item.binding?.verificationPlan?.writeGroups ?? []).flatMap(group => group.writeSet)])],
          baselineDir: item.binding?.sourceView ? item.binding.gameDir : sourceDir, sourceRoot, resourceRoot: current.resourceRoot, sourceView: item.binding?.sourceView,
          currentManifestRef: current.publication?.compositeManifestRef, verificationPlan: item.binding?.verificationPlan });
        await checkProof();
        await publish(() => {
          const position = store.counts(projectId).total;
          selected.units.forEach((unit, index) => { store.putUnit(projectId, unit, position + index); store.addRevision(projectId, unit); });
          const latest = requiredProject(projectId);
          updateProject(projectId, { publication: nextPublication({ compositeManifestRef: registry.manifestRef }), coverage: markCoverageStale(latest.coverage, selected.units.length), inventory: { ...latest.inventory, unitCount: position + selected.units.length },
            adaptationRequest: { ...latest.adaptationRequest, integratedUnitIds: [...(latest.adaptationRequest?.integratedUnitIds ?? []), ...selected.units.map(unit => unit.id)] } });
        }, { addedUnits: selected.units.length, registryChanged: registry.registryChanged, generation: baseGeneration + 1 });
        roundAdded += selected.units.length;
        return selected.units.length;
      };
      const consumeAccepted = async (record, recovery) => {
        const saved = acceptance.enqueue(record);
        if (saved.status === 'integrated') return { ...saved.result, reused: true };
        updateProject(projectId, { acceptance: acceptance.summary() });
        try {
          const item = await readAcceptedBatch({ directory: acceptanceDirectory, record });
          const addedUnits = await integrate(item, record, recovery);
          const latest = requiredProject(projectId);
          updateProject(projectId, { acceptance: acceptance.summary(), adaptationProgress: { ...latest.adaptationProgress,
            addedUnits: roundAdded, integratedUnits: latest.adaptationRequest?.integratedUnitIds?.length ?? 0 } });
          if (latest.status === 'running') await plan(projectId);
          wake();
          return { addedUnits, generation: publication().generation };
        } catch (error) {
          const stale = error.code?.includes('STALE') || error.code === 'FORMAT_QUALIFICATION_REVOKED';
          acceptance.mark(record.id, stale ? 'stale' : 'pending', error);
          updateProject(projectId, { acceptance: acceptance.summary() });
          if (saved.status === 'stale' && stale) return { addedUnits: 0, generation: publication().generation, stale: true };
          error.hostFailure = true;
          throw error;
        }
      };
      const enqueueAccepted = (record, recovery) => {
        acceptance.enqueue(record);
        updateProject(projectId, { acceptance: acceptance.summary() });
        const operation = commit.then(() => consumeAccepted(record, recovery));
        commit = operation.catch(() => {});
        return operation;
      };
      for (const record of await discoverAcceptedBatches(acceptanceDirectory)) await enqueueAccepted(record, { recovered: true });
      if (initial.reconciliationOnly) return;
      const initialCoverage = await refreshCoverage();
      project = requiredProject(projectId);
      const retryContext = adaptationRetryContext(project);
      const previousRequest = project.adaptationRequest;
      updateProject(projectId, { coverage: initialCoverage, adaptationRequest: { ...previousRequest, retryContext,
        noProgressRounds: previousRequest.noProgressRounds ?? 0,
        integratedUnitIds: previousRequest.integratedUnitIds ?? [], outcomes: previousRequest.outcomes ?? {} } });
      const jobsFor = coverage => {
        const request = requiredProject(projectId).adaptationRequest;
        if (request.kind === 'build-repair') return [{ id: `build-repair-${request.id}`, kind: 'build-repair', files: null }];
        // A reported line can live outside every file flagged by the coverage scanner.
        // Clue-hit files go first (and become the assignment's write scope) so the
        // agent does not spread its budget across unrelated resources.
        if (incrementalRecheck) {
          const missingClueFiles = request.missingClueFiles ?? [];
          return [{ id: 'coordinator', kind: 'incremental-recheck', files: missingClueFiles.length ? missingClueFiles : null,
            ...(missingClueFiles.length ? { priorityFiles: missingClueFiles } : {}),
            summary: missingClueFiles.length ? `优先补提漏句线索命中资源：${missingClueFiles.join('、')}` : '按漏句线索复查尚未接入的显示文字' }];
        }
        const scopeRequests = [...(request.scopeRequests ?? []), ...(request.jobs ?? []).filter(job => job.files?.length > 1)];
        const requested = coverageSettled(coverage) && !adapterAttemptPending(coverage) ? [] : planAdaptationJobs(coverage, { partition: Boolean(project.prepared || project.nativePrepared), scopeRequests });
        if (scopeRequests.length || requested.some(job => !job.files)) return requested;
        const previous = (request.jobs ?? []).filter(job => job.files && !job.files.some(file => resourcePrefilterReason(file, project.engine)));
        return [...new Map([...previous, ...requested].map(job => [job.id, job])).values()];
      };
      let jobs = jobsFor(initialCoverage);
      let previousJobs = previousRequest.jobs ?? [];
      let result;
      const existingTechnicalUnits = () => {
        const snapshot = textSnapshot(projectId);
        return snapshot.technicalUnits ??= snapshot.units.map(unit => ({ id: unit.legacyId, kind: unit.kind,
          file: unit.file ?? unit.context?.file, locator: unit.locator ?? unit.context?.adaptationLocator,
          source: unit.source, tokens: unit.tokens, context: unit.context }));
      };
      const windowId = task.admissionWindowId ?? `${task.id}:${task.attempts}`;
      const servedInWindow = new Set(task.admissionCompletedJobs ?? []);
      budgetOwner.openWindow({ windowId });
      for (let round = task.admissionPass ?? 0; round < 2; round++) {
      const concurrency = Math.min(Math.max(1, jobs.length), getSettings().concurrency);
      const beforeCount = store.counts(projectId).total;
      project = requiredProject(projectId);
      const inheritStatesByJob = {};
      for (const job of jobs) if (job.files) {
        const transfers = [];
        for (const old of previousJobs) if (old.files && old.id !== job.id && old.files.some(file => job.files.includes(file))) {
          const statePath = path.join(technicalDir, 'jobs', old.id, 'progress.jsonl');
          if (!await findCheckpointFile(statePath)) continue;
          transfers.push({ transferId: sha256([project.adaptationRequest.id, old.id, job.id]), statePath,
            workspaceDir: path.join(technicalDir, 'adapter-workbench', 'jobs', old.id), jobId: old.id, files: old.files });
        }
        inheritStatesByJob[job.id] = transfers;
      }
      const ownerTransfers = [...new Map([...(project.adaptationRequest.ownerTransfers ?? []), ...jobs.flatMap(job =>
        (inheritStatesByJob[job.id] ?? []).map(transfer => ({ transferId: transfer.transferId, originOwnerId: transfer.jobId,
          originRevision: previousJobs.find(old => old.id === transfer.jobId)?.assignmentRevision ?? 0,
          targetOwnerId: job.id, files: job.files, assignmentRevision: job.assignmentRevision ?? 0 })))].map(row => [row.transferId, row])).values()];
      updateProject(projectId, { adaptationRequest: { ...project.adaptationRequest, jobs, ownerTransfers } });
      const admittedJobs = jobs.filter(job => !servedInWindow.has(job.id));
      result = admittedJobs.length ? await runAdaptationPool({ run: adaptResources, jobs: admittedJobs, concurrency, acquireSlot, connection, diagnostics, project: { ...project, sourceDir }, gameDir: sourceDir, readDir: sourceRoot, readRoots: sourceRoots, copySourceFiles,
        requestContext: { owner: budgetOwner, projectId, adaptationRequestId: project.adaptationRequest.id, windowId, taskId: task.id, purpose: 'adaptation',
          controlGrantId: project.adaptationRequest.controlGrantId },
        inheritStatesByJob,
        getExistingUnits: existingTechnicalUnits,
        workspaceDir: path.join(technicalDir, 'adapter-workbench'), lab: await getLab(), inventory: { ...project.inventory,
          existingUnits: existingTechnicalUnits(),
        },
        coverage: project.coverage, failure: project.adaptationRequest.failure, statePath: path.join(technicalDir, 'progress.jsonl'), signal,
        verifyCoverage, hostFailure,
        onAcceptedBatch: (_job, record, recovery) => enqueueAccepted(record, recovery),
        shouldYield: () => store.tasks(projectId, { statuses: ['queued'] }).some(item => ['translation', 'proofreading'].includes(item.role)),
        lessons: project.technicalLessons ?? [],
        onLessons: lessons => { if (!lifecycle.closed) updateProject(projectId, { technicalLessons: lessons }); },
        onResult: (job, outcome) => {
          const operation = commit.then(async () => {
            if (outcome.coverageDecisions?.length) {
              const current = requiredProject(projectId);
              const decisions = [...new Map([...(current.coverageDecisions ?? []), ...outcome.coverageDecisions].map(decision => [decision.id, decision])).values()];
              if (sha256(decisions) !== sha256(current.coverageDecisions ?? [])) {
                updateProject(projectId, { coverageDecisions: decisions, coverage: markCoverageStale(current.coverage) });
              }
            }
            const additions = [...new Map([...(outcome.extractions ?? (outcome.extraction ? [outcome.extraction] : [])), ...(outcome.partialExtractions ?? [])].map(item => [item.workspaceDir, item])).values()];
            let added = 0;
            for (const item of additions) {
              const record = acceptance.findExtraction(item) ?? await persistAcceptedBatch({ directory: acceptanceDirectory, projectId,
                adaptationRequestId: requiredProject(projectId).adaptationRequest.id,
                assignment: job, extraction: item, candidateId: item.binding?.candidateId, validationId: item.binding?.validationId });
              const committed = await consumeAccepted(record);
              added += committed.reused ? 0 : committed.addedUnits;
            }
            const current = requiredProject(projectId), integratedUnits = current.adaptationRequest.integratedUnitIds.length;
            updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, outcomes: { ...current.adaptationRequest.outcomes,
              [job.id]: { id: job.id, files: job.files, status: outcome.status, recipeId: outcome.recipe?.recipeId ?? outcome.state?.recipeId,
                reason: outcome.reason ?? outcome.error?.message, stopReason: outcome.stopReason, addedUnits: added,
                continuation: outcome.continuation, stopReasonCode: outcome.stopReasonCode ?? outcome.stopReason,
                blockedNeeds: outcome.blockedNeeds, candidateId: outcome.candidateId, validationId: outcome.validationId } },
              sinceIntegratedOrResolved: added || ['verified', 'resolved'].includes(outcome.status) ? 0 : current.adaptationRequest.sinceIntegratedOrResolved ?? 0 } });
            if (outcome.status !== 'cancelled') servedInWindow.add(job.id);
            return { addedUnits: added, integratedUnits };
          });
          commit = operation.catch(() => {});
          return operation;
        },
        onProgress: progress => { if (!signal.aborted && !lifecycle.closed) updateProject(projectId, { stage: `技术资源已处理 ${progress.processedJobs ?? 0} / ${progress.totalJobs ?? jobs.length} · 通过 ${progress.verifiedJobs ?? 0}`,
          adaptationProgress: { ...progress, addedUnits: roundAdded, integratedUnits: requiredProject(projectId).adaptationRequest.integratedUnitIds.length,
            ...(progress.error ? { error: errorMessage(progress.error) } : {}) } }); },
      }) : { status: 'verified', extractions: [], processedJobs: 0, verifiedJobs: 0, resolvedJobs: 0, pendingJobs: 0, totalJobs: 0, jobs: [] };
      await commit;
      if (result.yielded) {
        store.putTask(projectId, { ...task, status: 'queued', admissionWindowId: windowId, admissionPass: round, admissionCompletedJobs: [...servedInWindow] });
        return;
      }
      delete task.admissionWindowId;
      delete task.admissionPass;
      delete task.admissionCompletedJobs;
      servedInWindow.clear();
      if (result.nativeExtraction) {
        if (incrementalRecheck) throw new Error('本轮补提须提交增量文字与回写定位，现有工作台保留');
        const prepared = await prepareProject({ gameDir: project.gameDir, name: project.name, outputDir: project.outputDir }, projectId, undefined,
          { probe: result.nativeProbe, extraction: result.nativeExtraction, allowAdditional: true });
        const accepted = requiredProject(projectId);
        if (!accepted.prepared) throw new Error(prepared.lastError ?? '原生提取结果正在等待回写验证');
        store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now() });
        updateProject(projectId, { status: 'running', stage: '原生提取已接入，继续制作', lastError: undefined });
        return;
      }
      const current = requiredProject(projectId);
      const coverage = result.coverage && lastCoverage?.coverage === result.coverage
        && lastCoverage.version === store.unitVersion(projectId) && lastCoverage.inventory === current.inventory
        && lastCoverage.decisionsHash === sha256(current.coverageDecisions ?? []) ? result.coverage : await refreshCoverage();
      updateProject(projectId, { coverage });
      await writeFile(path.join(technicalDir, 'extraction-coverage.json'), JSON.stringify(coverage, null, 2));
      result.coverage = coverage;
      if (result.scopeRequests?.length) {
        const current = requiredProject(projectId);
        updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, scopeRequests: result.scopeRequests } });
      }
      if (!repairRequired && !incrementalRecheck && coverageSettled(coverage) && (requiredProject(projectId).prepared || requiredProject(projectId).nativePrepared)) result.status = 'verified';
      if (result.status === 'verified' || store.counts(projectId).total === beforeCount && !result.scopeRequests?.length || round === 1) break;
      if (round === 0 && result.status !== 'verified' && store.tasks(projectId, { statuses: ['queued'] }).some(item => ['translation', 'proofreading'].includes(item.role))) {
        store.putTask(projectId, { ...task, status: 'queued', admissionWindowId: windowId, admissionPass: 1, admissionCompletedJobs: [] });
        return;
      }
      previousJobs = [...new Map([...previousJobs, ...jobs].map(job => [job.id, job])).values()];
      jobs = jobsFor(coverage);
      }
      signal.throwIfAborted();
      if (repairRequired && !writerReplaced) {
        const cause = requiredProject(projectId).buildRepair?.error;
        throw Object.assign(new Error(`${cause ? `${cause}。` : ''}构建所需的回写配方仍待修复，诊断与全部译文已保存，可调整技术模型后继续`), { code: 'ADAPTATION_PENDING' });
      }
      if (result.status !== 'verified') {
        const current = requiredProject(projectId);
        const integratedOrResolved = Boolean(roundAdded || result.resolvedJobs || result.verifiedJobs);
        const noProgressRounds = integratedOrResolved ? 0 : (current.adaptationRequest.noProgressRounds ?? 0) + 1;
        const accounting = budgetOwner.snapshot();
        const windowExhausted = !accounting.canOpenWindow || !accounting.canReserveHttp;
        const continuation = result.continuation ?? { action: 'pause', reasonCode: 'NO_HOST_CONTINUATION_DECISION' };
        const automaticContinuation = ['continue', 'replan', 'wait'].includes(continuation.action);
        const blocked = result.retryable === false || (result.retryable !== true && !automaticContinuation);
        const windows = accounting.windowsUsed, remaining = result.coverage?.summary?.unresolvedCandidates ?? 0;
        updateProject(projectId, { adaptationRequest: { ...current.adaptationRequest, noProgressRounds,
          sinceIntegratedOrResolved: integratedOrResolved ? 0 : (current.adaptationRequest.sinceIntegratedOrResolved ?? 0) + 1,
          scopeRequests: result.scopeRequests ?? current.adaptationRequest.scopeRequests }, adaptationProgress: {
          ...current.adaptationProgress, blocked: blocked || windowExhausted, retryable: !blocked && !windowExhausted,
          continuationNeeded: automaticContinuation && !blocked && !windowExhausted,
          continuation, accounting,
          reason: result.reason,
          stopReasonCode: windowExhausted ? 'ADAPTATION_BUDGET_EXHAUSTED' : result.stopReasonCode ?? result.stopReason ?? continuation.reasonCode,
          blockedNeeds: result.blockedNeeds, candidateId: result.candidateId, validationId: result.validationId,
          stopReason: windowExhausted ? windowStopMessage(remaining) : result.reason ?? continuation.reasonCode ?? result.stopReason,
          remainingCandidates: remaining, continuationWindows: windows, windowLimit: adaptationWindowLimit,
        } });
        if (automaticContinuation && !blocked && !windowExhausted) {
          updateProject(projectId, { stage: `调查记录已保存，继续处理剩余资源（已执行 ${windows} 轮）` });
          store.putTask(projectId, { ...task, status: 'queued', continuationWindows: windows });
          return;
        }
        if (windowExhausted) {
          const message = windowStopMessage(remaining);
          store.putTask(projectId, { ...task, status: 'paused', error: message, finishedAt: now() });
          updateProject(projectId, { status: 'paused', stage: '技术适配累计预算已用完', lastError: message });
          addIssue(projectId, 'adaptation', message, undefined, 'warning', { taskId: task.id });
          return;
        }
        if (!getSettings().pauseOnLocalFailure && (current.prepared || current.nativePrepared) && store.counts(projectId).total) {
          await deferRemainingAdaptation(projectId, signal);
          store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now(), partial: true });
          return;
        }
        const error = new Error(result.reason ?? result.error?.message ?? '剩余资源与处理原因已保存');
        error.code = 'ADAPTATION_PENDING'; throw error;
      }
      const activeWorkbench = requiredProject(projectId);
      const normalizeFile = value => String(value ?? '').replace(/^res:\/\//, '').replaceAll('\\', '/');
      const clueFiles = (activeWorkbench.adaptationRequest.missingClueFiles ?? []).map(normalizeFile);
      const integratedIds = activeWorkbench.adaptationRequest.integratedUnitIds ?? [];
      const integratedClueUnits = clueFiles.length ? integratedIds.filter(id => {
        const unit = store.unit(projectId, id);
        const file = normalizeFile(unit?.file ?? unit?.context?.file ?? unit?.locator?.file);
        return Boolean(file && clueFiles.includes(file));
      }) : integratedIds;
      if (incrementalRecheck && activeWorkbench.adaptationRequest.missingClues?.length && !integratedClueUnits.length) {
        throw new Error('本轮尚未接入漏句线索对应的新文字，已保留工单供继续核查');
      }
      if (!(activeWorkbench.prepared || activeWorkbench.nativePrepared) || !store.counts(projectId).total) throw new Error('资源核对已完成，文字提取仍需要已接入的工作台和有效定位');
      await workerCall('roundtrip', { projectId, workspaceDir: activeWorkbench.workbenchDir }, signal);
      // A reported line is a supplemental pass over deferred coverage. Judge completion
      // against the clue-hit files so unrelated deferred resources do not reopen the
      // whole old request or block the new text from being integrated.
      const completionCoverage = incrementalRecheck && clueFiles.length
        ? scopeAdaptationCoverage(requiredProject(projectId).coverage, clueFiles)
        : requiredProject(projectId).coverage;
      if (!coverageSettled(completionCoverage)) {
        if (!getSettings().pauseOnLocalFailure) {
          await deferRemainingAdaptation(projectId, signal);
          store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now(), partial: true });
          return;
        }
        throw new Error('已验证当前配方，资源覆盖仍有待处理项，技术进度已保存');
      }
      budgetOwner.close('verified-and-integrated');
      store.transaction(projectId, () => {
        store.putTask(projectId, { ...task, status: 'succeeded', finishedAt: now() });
        const current = requiredProject(projectId);
        const continueProduction = current.runConfig && !current.runConfig.extractionOnly;
        updateProject(projectId, { prepared: true, adaptationRequest: undefined, adaptationDeferred: false, adaptationProgress: { ...current.adaptationProgress, status: 'verified', retryable: false, blocked: false,
          reason: continueProduction ? '资源适配已接入，继续文字制作' : '已提取文字，可在工作台中定稿', stopReason: '适配完成', remainingCandidates: 0,
          recipeId: result.recipe?.recipeId, reused: Boolean(result.reused), runtime: result.validation?.runtime ?? { status: 'pending' } },
          technicalPlan: { decision: 'verified-adapter', summary: '技术配方已完成原样回写与改文小样', selectedCandidateIds: [] },
          nameGlossary: scanTerminology(store.units(projectId), current.nameGlossary, current.targetLanguage),
          status: current.status === 'running' ? continueProduction ? 'running' : 'ready' : current.status,
          runConfig: continueProduction ? current.runConfig : current.runConfig?.textRequestBudget && { textRequestBudget: current.runConfig.textRequestBudget, connections: {} },
          stage: current.status === 'running' ? continueProduction ? '适配完成，继续文字制作' : '文字工作台就绪' : current.stage, lastError: undefined,
          inventory: { ...current.inventory, adaptationRecipe: result.recipe?.recipeId },
        });
      });
      resolveIssues(projectId, ['adapter', 'adaptation', 'coverage']);
      addIssue(projectId, 'adaptation-recipe', '已保存可复用技术配方；结构检查和实机游玩记录分别显示。', undefined, 'info');
    } catch (error) {
      await commit;
      if (lifecycle.closed) return;
      const cancelled = signal.aborted;
      const localStorageFailure = !cancelled && ['DISK_SPACE', 'ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EBUSY', 'ACCEPTANCE_STORAGE_FAILED'].includes(error.code);
      const integrationPending = !cancelled && !localStorageFailure && error.hostFailure;
      const current = requiredProject(projectId);
      const message = cancelled ? undefined : localStorageFailure ? storageFailureMessage : errorMessage(error);
      const failure = { taskId: task.id, ...failureDetails(error) };
      const accounting = budgetOwner?.snapshot();
      // Exceptions do not create a second automatic continuation route. Only a host job decision
      // evaluated above may open a new pool window; accepted data remains recoverable on pause.
      store.putTask(projectId, { ...task, status: 'paused', error: message, ...(cancelled ? {} : { lastFailure: failure }) });
      updateProject(projectId, { status: 'paused',
        stage: localStorageFailure ? '工作文件或磁盘需要处理' : error.code === 'HOST_VALIDATION_OUTPUT_UNAVAILABLE' ? '技术工作目录需要核对' : integrationPending ? '已接受成果需要核对' : cancelled ? '技术适配已暂停' : '技术适配待处理', lastError: message,
        adaptationProgress: { ...current.adaptationProgress, status: cancelled ? 'cancelled' : integrationPending ? 'integration-pending' : 'needs-review', workers: 0, addedUnits: roundAdded,
          jobs: current.adaptationProgress?.jobs?.map(job => ['running', 'queued'].includes(job.status) ? { ...job, status: cancelled ? 'cancelled' : 'needs-review', reason: cancelled ? '任务已暂停，成果持续保留' : errorMessage(error) } : job),
          integratedUnits: current.adaptationRequest?.integratedUnitIds?.length ?? current.adaptationProgress?.integratedUnits ?? 0,
          continuationWindows: accounting?.windowsUsed ?? 0, windowLimit: adaptationWindowLimit, accounting,
          ...(cancelled ? { retryable: true, blocked: false, continuationNeeded: false }
            : localStorageFailure ? { retryable: true, blocked: false, continuationNeeded: false, reason: message, stopReason: message }
            : { continuationNeeded: false, reason: errorMessage(error), stopReason: current.adaptationProgress?.stopReason ?? errorMessage(error) }) } });
      if (!cancelled) addIssue(projectId, 'adaptation', errorMessage(error), undefined, 'error', failure);
    } finally {
      await commit;
      if (nativeWorkDir && store.one('projects', projectId)?.nativeStage?.path) {
        const current = requiredProject(projectId), keep = [project.workbenchDir, current.workbenchDir,
          current.nativeStage?.initialWorkbenchDir, current.nativeStage?.previousWorkbenchDir,
          ...store.tasks(projectId).map(task => task.productionInput?.workbenchDir)];
        for (const workbench of [...new Set(keep.filter(Boolean))]) {
          try {
            const metadata = JSON.parse(await readFile(path.join(workbench, 'technical', 'product-source.json'), 'utf8'));
            if (metadata.nativeSource) keep.push(metadata.nativeSource);
            if (Array.isArray(metadata.additionalSourceRoots)) keep.push(...metadata.additionalSourceRoots);
          } catch (error) { if (error.code !== 'ENOENT') keep.push(path.join(current.workspaceDir, 'nr'), path.join(current.workspaceDir, 'nf')); }
          try {
            const composite = JSON.parse(await readFile(path.join(workbench, 'pinhao-composite-adapter.json'), 'utf8'));
            keep.push(...(composite.adapters ?? []).map(adapter => adapter.workspaceDir).filter(Boolean));
          } catch (error) { if (error.code !== 'ENOENT') keep.push(path.join(current.workspaceDir, 'nr'), path.join(current.workspaceDir, 'nf')); }
        }
        try {
          const cleanup = await nativeTools.settleReviewWorkbenches({ workDir: path.dirname(nativeWorkDir), projectDir: current.workspaceDir,
            keep, retained: current.nativeStage?.retainedWorkbenches ?? [] });
          updateProject(projectId, { nativeStage: { ...current.nativeStage, retainedWorkbenches: cleanup.retained, workbenchCleanup: cleanup.results } });
        } catch (error) { addIssue(projectId, 'adaptation', `临时工作副本已保留：${errorMessage(error)}`, undefined, 'warning'); }
      }
      for (const id of reservations) active.delete(id);
      reservations.clear(); wake();
      if (nativeWorkDir) nativeTools.release({ workDir: path.dirname(nativeWorkDir) });
    }
  }

  async function executeTechnical(initial, signal) {
    if (initial.kind === 'adaptation') return executeAdaptation(initial, signal);
    const projectId = initial.projectId;
    signal.throwIfAborted();
    store.putTask(projectId, { ...initial, status: 'skipped', finishedAt: now(), error: '原生校验结果直接用于制作，无需重复请求技术方案' });
  }

  return { deferRemainingAdaptation, executeAdaptation, executeTechnical };
}
