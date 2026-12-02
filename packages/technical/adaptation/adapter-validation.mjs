import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, readFile, lstat, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { adaptationBudgetError } from './budget-stop.mjs';
import { checkedPath, ensureRoot } from './paths.mjs';
import { verifyFileStructure } from './file-structure.mjs';
import { qualifyEmbeddedContracts, assertEmbeddedContractsFresh, encodeEmbeddedTarget } from '../embedded-command-contract.mjs';
import { formatFailure, verifyCheckedUtf8Spans } from './format-capabilities.mjs';
import { verifyFormatGroups } from './format-verification.mjs';
import { hash, timestamp, appendRecord, resourceHashes } from './adapter-records.mjs';
import { guestContracts, rawTranslations, editableBytes, checkedSampleText } from './adapter-units.mjs';

export const VALIDATION_PROTOCOL = 'pinhao-validation-4';

export async function verifyDisplay(verifier, input, identity = {}) {
  try { return await verifier(input); }
  catch (error) {
    if (error.hostFailure) throw error;
    const cancelled = input.signal?.aborted || error.name === 'AbortError' || error.code === 'CANCELLED';
    const budgetError = adaptationBudgetError(error);
    if (!cancelled && budgetError) throw Object.assign(new Error(budgetError.message, { cause: error }),
      { code: budgetError.code, retryable: true, kind: 'budget-exhausted', evidence: { ...identity, code: budgetError.code, retryable: true } });
    const statusCode = error.statusCode ?? error.status ?? (Number.isInteger(error.code) && error.code >= 100 && error.code <= 599 ? error.code : undefined);
    const cause = { name: error.name, message: error.message,
      ...(['string', 'number'].includes(typeof error.code) ? { code: error.code } : {}),
      ...(Number.isInteger(statusCode) ? { statusCode } : {}),
      ...(typeof error.category === 'string' ? { category: error.category } : {}),
      ...(Number.isFinite(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}) };
    const details = { kind: cancelled ? 'cancelled' : 'reviewer-unavailable', ...identity,
      cause, ...(['string', 'number'].includes(typeof error.code) ? { causeCode: error.code } : {}),
      ...(Number.isInteger(statusCode) ? { statusCode } : {}),
      category: cancelled ? 'cancelled' : 'reviewer_unavailable',
      ...(typeof error.category === 'string' ? { causeCategory: error.category } : {}),
      ...(Number.isFinite(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
      retryable: !cancelled && ![401, 403].includes(statusCode) };
    throw Object.assign(new Error(cancelled ? '显示用途复核已取消，候选已保留' : '显示用途复核服务尚未完成；候选未被否定，接口恢复后可继续复核', { cause: error }),
      { code: cancelled ? 'ADAPTER_CANCELLED' : 'DISPLAY_REVIEW_UNAVAILABLE', ...details, evidence: details });
  }
}

function classifyValidationOutputRoot(error, outputRoot) {
  if (!outputRoot || error.code !== 'ENOENT' || typeof error.path !== 'string') return error;
  const identity = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (identity(error.path) !== identity(outputRoot)) return error;
  let confirmation;
  try {
    const info = lstatSync(outputRoot);
    confirmation = { kind: info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'directory-present' : 'not-directory' };
  } catch (cause) { confirmation = { code: cause.code, message: cause.message }; }
  return Object.assign(new Error('技术验证的临时工作目录无法读取，候选和验证记录已保存；请检查工作位置后继续。', { cause: error }), {
    code: 'HOST_VALIDATION_OUTPUT_UNAVAILABLE', hostFailure: true,
    evidence: { phase: 'candidate-sample-output-check', outputRoot, originalCode: error.code, confirmation },
  });
}

async function verifyResourceStructure({ candidate, gameDir, outputDir, units, translations, structuralVerifier, representationContracts = {}, formatCatalog, verificationPlan, purpose = 'build', signal }) {
  const groupReceipts = await verifyFormatGroups({ catalog: formatCatalog, plan: verificationPlan, candidate, gameDir, outputDir, units, translations, purpose, signal });
  const groupFiles = new Set(groupReceipts.flatMap(receipt => Object.keys(receipt.outputHashes)));
  const checkedFiles = new Set(verificationPlan?.checkedUtf8Files);
  const byFile = new Map(), outputSpans = new Map();
  for (const unit of units) {
    const located = byFile.get(unit.locator.file) ?? [];
    located.push(unit); byFile.set(unit.locator.file, located);
  }
  for (const file of candidate.manifest.scope.files) {
    signal?.throwIfAborted();
    if (groupFiles.has(file)) continue;
    const before = await readFile(await checkedPath(gameDir, file));
    const after = await readFile(await checkedPath(outputDir, file));
    const located = byFile.get(file) ?? [];
    const kind = !located.length ? 'unchanged' : checkedFiles.has(file) ? 'checked-utf8'
      : located.every(unit => typeof unit.locator.pointer === 'string') ? 'json-pointer'
      : located.every(unit => Number.isSafeInteger(unit.locator.byteStart) && Number.isSafeInteger(unit.locator.byteEnd)) ? 'utf8-span' : 'custom';
    const lineSource = verificationPlan?.godotLineSources?.[file];
    if (kind !== 'custom' || !structuralVerifier) {
      const result = verifyFileStructure(before, after, located, translations, {
        file, kind, representationContracts, lineSource, builtinSyntax: !structuralVerifier,
      });
      if (result.firstMismatch) throw result.firstMismatch;
      if (kind === 'checked-utf8') for (const [id, span] of result.spans) outputSpans.set(id, span);
    }
    if (structuralVerifier && (kind === 'custom' || kind === 'checked-utf8' || (kind === 'utf8-span' && !lineSource))) {
      const result = await structuralVerifier({ candidate: { candidateId: candidate.candidateId, manifest: candidate.manifest }, file, before, after, units: located, translations, signal });
      if (result?.valid === true) continue;
      if (kind === 'custom') throw new Error(result?.message || `可信格式结构校验未通过：${file}`);
      if (kind === 'checked-utf8') throw formatFailure('FORMAT_STRUCTURE_INVALID', result?.message || `宿主结构检查拒收自定义文本：${file}`, { field: 'output', file });
      throw formatFailure('FORMAT_STRUCTURE_INVALID', result?.message || `可信格式结构校验未通过：${file}`, { field: 'locator', file });
    }
  }
  return { groupReceipts, outputSpans };
}


/**
 * Keep the model-facing failure receipt small. The full validation record stays on
 * disk; the first return only needs the count, the first offending location and a
 * bounded context so the model repairs the adapter instead of paging evidence.
 */
function validationDiagnostics(error, candidate) {
  const evidence = error?.evidence;
  const structure = evidence?.format === 'pinhao-structure-diagnostic-1';
  const source = structure ? evidence.first ?? {} : {};
  const file = source.file ?? evidence?.file ?? candidate?.manifest?.scope?.files?.[0];
  const first = {
    ...(file ? { file } : {}),
    ...(Number.isSafeInteger(source.line) ? { line: source.line } : {}),
    ...(Number.isSafeInteger(source.byteOffset) ? { byteOffset: source.byteOffset } : {}),
    reason: source.reason ?? error?.message ?? '适配器验证未通过',
    ...(source.unitId ? { unitId: source.unitId } : {}),
    context: {
      before: typeof source.context?.before === 'string' ? source.context.before : '',
      after: typeof source.context?.after === 'string' ? source.context.after : '',
    },
  };
  return {
    totalFailures: structure && Number.isSafeInteger(evidence.failureCount) ? evidence.failureCount : 1,
    first,
    ...(structure && Array.isArray(evidence.failures) ? { failures: evidence.failures.slice(0, 8) } : {}),
  };
}

export function validationRejection(validation, message) {
  const error = validation.error;
  return formatFailure(error?.code ?? 'ADAPTER_PROOF_REQUIRED', error?.message ? `${message}：${error.message}` : message,
    { field: 'validation.checks', validationId: validation.validationId, ...error?.evidence });
}

export function createAdapterValidation({
  runtimeVerifier, structuralVerifier, displayVerifier, representationSourceFor, limits, formatCatalog,
  trace, executionContext, storageRoot, fileFor, readCandidate, authorizeCandidate, sourceView, run,
  fingerprintsMatch, displayInput, planFor, dependencyIdentity, completeNegativeReview, proofMatches,
  proofFor, extract,
}) {
  async function validateBuild(candidate, gameDir, units, translations, outputDir, signal, representationContracts = trace.getStore()?.representationContracts ?? {}, verificationPlan = trace.getStore()?.verificationPlan, hostSampleRoot) {
    const raw = rawTranslations(units, translations);
    const auxiliarySourceDir = trace.getStore()?.gameDir ?? gameDir;
    await assertEmbeddedContractsFresh(representationContracts, auxiliarySourceDir);
    for (const unit of units.filter(item => item.locator.segment)) if (Object.hasOwn(raw, unit.id)) encodeEmbeddedTarget({ before: unit.locator.segment.prefix + unit.rawSource + unit.locator.segment.suffix, source: unit.rawSource, target: raw[unit.id], contract: representationContracts[unit.id] });
    verificationPlan ??= await planFor(candidate, units, gameDir, signal);
    const input = { units: units.map(unit => ({ ...unit, source: unit.rawSource })), translations: raw, representationContracts: guestContracts(representationContracts), verificationPlan };
    const adapterValidation = (await run(candidate, 'validate', { gameDir, input, signal, auxiliarySourceDir })).result;
    if (adapterValidation === false || adapterValidation?.valid === false) throw formatFailure('ADAPTER_WRITER_REJECTED', adapterValidation?.message || '适配器结构校验未通过', { field: 'validate.valid' });
    await run(candidate, 'build', { gameDir, outputDir, input, signal, auxiliarySourceDir });
    // Copy unchanged scoped files only. Re-extraction sees exactly the resources emitted for this build.
    for (const file of candidate.manifest.scope.files) {
      let target;
      try { target = await checkedPath(outputDir, file, { write: true }); }
      catch (error) { throw classifyValidationOutputRoot(error, hostSampleRoot); }
      try { await lstat(target); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(await checkedPath(gameDir, file), target);
      }
    }
    const { groupReceipts, outputSpans } = await verifyResourceStructure({ candidate, gameDir, outputDir, units, translations: raw, structuralVerifier, representationContracts, formatCatalog, verificationPlan, purpose: trace.getStore() ? 'candidate-sample' : 'build', signal });
    const actual = await extract(candidate, outputDir, signal, false, auxiliarySourceDir);
    const byId = new Map(actual.units.map(unit => [unit.id, unit]));
    if (byId.size !== units.length) throw formatFailure('ADAPTER_READBACK_COUNT', '改文回读后的文字单元数量改变', { field: 'extract.units', expected: units.length, actual: byId.size });
    for (const unit of units) {
      const next = byId.get(unit.id);
      const span = outputSpans.get(unit.id);
      const locatorChanged = unit.locator.pointer !== undefined ? JSON.stringify(next?.locator) !== JSON.stringify(unit.locator) : next?.locator.file !== unit.locator.file;
      if (!next || locatorChanged || span && (next.locator.byteStart !== span.byteStart || next.locator.byteEnd !== span.byteEnd)) {
        throw formatFailure('ADAPTER_LOCATOR_READBACK', `改文回读定位不一致：${unit.id}`, { field: 'extract.units[].locator', file: unit.locator.file, unitId: unit.id, expected: span ?? unit.locator, actual: next?.locator });
      }
      if (next.rawSource !== (Object.hasOwn(raw, unit.id) ? raw[unit.id] : unit.rawSource)) {
        throw formatFailure('ADAPTER_TEXT_READBACK', `改文回读文字不一致：${unit.id}`, { field: 'extract.units[].source', file: unit.locator.file, unitId: unit.id });
      }
    }
    const result = { buildDir: outputDir, files: candidate.manifest.scope.files, resourceHashes: await resourceHashes(outputDir, candidate.manifest.scope.files, { signal, maxFileBytes: limits.maxFileBytes }), unitCount: units.length, changed: Object.keys(raw).length, ...(Object.keys(representationContracts).length ? { representationContracts } : {}), verificationPlan, groupReceipts, checks: { structure: 'passed', textReadback: 'passed', controls: 'passed' } };
    const buildReceiptId = `build-${hash([candidate.candidateId,path.resolve(outputDir),result.resourceHashes,raw]).slice(0,40)}`;
    await appendRecord(fileFor('build-artifacts',buildReceiptId), { ...result, buildReceiptId, candidateId: candidate.candidateId, codeHash: candidate.codeHash, targetSetHash: hash(raw), purpose: trace.getStore() ? 'candidate-sample' : 'build' });
    if (!trace.getStore()) await appendRecord(fileFor('build-pointers',`build-${hash([candidate.candidateId,path.resolve(outputDir)]).slice(0,40)}`),{buildReceiptId});
    return { ...result, buildReceiptId };
  }

  return {
    validateBuild,
    async validateAdapter({ candidateId, gameDir, workspaceDir, signal }) {
      const candidate = await readCandidate(candidateId);
      await authorizeCandidate(candidate);
      const prepared = await sourceView(candidate, gameDir, signal);
      if (candidate.expectedArchiveHash && candidate.expectedArchiveHash !== prepared.sourceView?.archiveHash) {
        throw Object.assign(new Error('资源包在选择对白后发生变化，请重新扫描并选择当前候选。'), { code: 'ARCHIVE_SOURCE_CHANGED' });
      }
      gameDir = prepared.gameDir;
      const previous = await proofFor(candidate, gameDir, signal);
      if (previous) return { ...previous, reused: true };
      const validationId = `validation-${randomUUID()}`;
      const directory = await ensureRoot(path.join(storageRoot(), 'runs', validationId));
      const record = { validationId, candidateId, codeHash: candidate.codeHash, gameDir: path.resolve(gameDir), ...(prepared.sourceView ? { sourceView: prepared.sourceView } : {}), createdAt: timestamp(), passed: false, checks: {}, evidence: [], dependencies: { identity: dependencyIdentity, files: {}, listings: {} }, runtime: { status: 'pending', detail: '等待该游戏的实机验证' } };
      return trace.run(record, async () => {
      let hostError;
      try {
        signal?.throwIfAborted();
        record.resourceHashes = await resourceHashes(gameDir, candidate.manifest.scope.files, { signal, maxFileBytes: limits.maxFileBytes });
        const extracted = await extract(candidate, gameDir, signal);
        const second = await extract(candidate, gameDir, signal);
        if (hash(extracted.units) !== hash(second.units)) throw new Error('提取结果或稳定 ID 在重复运行时变化');
        record.checks.stableIds = 'passed';
        record.extraction = extracted;
        record.verificationPlan = await planFor(candidate, extracted.units, gameDir, signal);
        const checkedFiles = new Set(record.verificationPlan.checkedUtf8Files);
        const checkedUnits = Map.groupBy(extracted.units.filter(unit => checkedFiles.has(unit.locator.file)), unit => unit.locator.file);
        for (const [file, units] of checkedUnits) {
          verifyCheckedUtf8Spans({ file, before: await readFile(await checkedPath(gameDir, file), { signal }), units });
        }
        for (const unit of extracted.units) {
          const binding = record.verificationPlan?.unitBindings?.find(item => item.id === unit.id);
          if (binding) unit.context.formatBinding = binding;
        }
        const roundtripDir = await ensureRoot(path.join(directory, 'roundtrip'));
        const returned = await run(candidate, 'roundtrip', { gameDir, outputDir: roundtripDir, input: { units: extracted.units.map(unit => ({ ...unit, source: unit.rawSource })) }, signal });
        const emitted = new Set(returned.writes);
        const missing = candidate.manifest.scope.files.find(file => !emitted.has(file));
        if (missing) throw formatFailure('FORMAT_ROUNDTRIP_MISSING', `原样往返遗漏资源：${missing}`, { field: 'roundtrip.writes', file: missing });
        const roundtripHashes = await resourceHashes(roundtripDir, candidate.manifest.scope.files, { signal, maxFileBytes: limits.maxFileBytes });
        const changed = candidate.manifest.scope.files.find(file => record.resourceHashes[file] !== roundtripHashes[file]);
        if (changed) throw formatFailure('FORMAT_ROUNDTRIP_CHANGED', `原样往返未保留全部资源字节：${changed}`, { field: 'roundtrip.output', file: changed });
        record.checks.roundtrip = 'passed';
        record.extraction = extracted;
        if (extracted.units.some(unit => unit.locator.segment)) {
          if (displayVerifier) {
            record.displayReview = await verifyDisplay(displayVerifier, { ...displayInput(candidate, gameDir, signal, workspaceDir), units: extracted.units }, { candidateId, validationId });
            record.checks.display = record.displayReview?.status ?? 'pending';
            if (record.checks.display !== 'passed') throw Object.assign(new Error('命令正文显示用途尚未确认，保留候选和来源后继续补证。'), { code: record.checks.display === 'failed' ? 'ADAPTER_DISPLAY_REVIEW_FAILED' : 'ADAPTER_DISPLAY_REVIEW_PENDING', evidence: { decisions: record.displayReview?.decisions ?? [] } });
          }
          const consumerSource=representationSourceFor?await representationSourceFor({gameDir,candidate,projectId:executionContext.getStore()?.projectId,signal}):{root:gameDir};
          if(typeof consumerSource?.root!=='string')throw Object.assign(new Error('缺少宿主确认的命令消费者来源'),{code:'EMBEDDED_REPRESENTATION_PENDING'});
          record.representationContracts = await qualifyEmbeddedContracts({ gameDir, consumerGameDir:consumerSource.root, units: extracted.units, signal });
          record.checks.representation = 'passed';
        }
        const editable = extracted.units.filter(unit => unit.source.trim());
        if (!editable.length) throw new Error('请提供可改文的小样');
        const representatives = editable.length <= 16 ? editable : [...new Map([editable[0], editable[1], editable[Math.floor(editable.length / 2)], editable.at(-1),
          ...candidate.manifest.scope.files.map(file => editable.find(unit => unit.locator.file === file)).filter(Boolean)].slice(0, 16).map(unit => [unit.id, unit])).values()];
        const checkedSamples = [...checkedUnits.values()].map(units => units.find(unit => editableBytes(unit) >= 4) ?? units[0]);
        const longUnits = [...new Map([...representatives, ...checkedSamples].map(unit => [unit.id, unit])).values()];
        const sampleTranslations = Object.fromEntries(longUnits.map((unit, index) => [unit.id, `${unit.source}〔拼好校验${index + 1}：变长中文〕`]));
        const sampleDir = await ensureRoot(path.join(directory, 'sample'));
        await validateBuild(candidate, gameDir, extracted.units, sampleTranslations, sampleDir, signal, undefined, undefined, sampleDir);
        if (checkedSamples.length) {
          let baselineDir = gameDir, baselineUnits = extracted.units;
          const staged = new Set(checkedSamples.filter(unit => editableBytes(unit) < 4).map(unit => unit.locator.file));
          // A three-byte Han character cannot shrink a one-byte label. Exercise these
          // files from the verified longer sample, keeping all other baselines exact.
          if (staged.size) {
            baselineDir = await ensureRoot(path.join(directory, 'length-baseline'));
            for (const file of candidate.manifest.scope.files) {
              const output = await checkedPath(baselineDir, file, { write: true });
              await mkdir(path.dirname(output), { recursive: true });
              await copyFile(await checkedPath(staged.has(file) ? sampleDir : gameDir, file), output);
            }
            baselineUnits = (await extract(candidate, baselineDir, signal, false, gameDir)).units;
          }
          const selectedIds = new Set(checkedSamples.map(unit => unit.id));
          const selected = baselineUnits.filter(unit => selectedIds.has(unit.id));
          if (selected.length !== selectedIds.size) throw formatFailure('ADAPTER_LOCATOR_READBACK', '变长后的小样缺少原有单元', { field: 'extract.units[].id' });
          for (const [label, delta] of [['shorter', -1], ['equal', 0]]) {
            const translations = Object.fromEntries(selected.map(unit => [unit.id, checkedSampleText(unit, editableBytes(unit) + delta)]));
            const targetDir = await ensureRoot(path.join(directory, `sample-${label}`));
            await validateBuild(candidate, baselineDir, baselineUnits, translations, targetDir, signal, undefined, undefined, targetDir);
          }
          record.checks.utf8ByteLengths = ['shorter', 'equal', 'longer'];
        }
        record.checks.sample = 'passed'; record.checks.structure = 'passed';
        record.sample = { id: representatives[0].id, ids: longUnits.map(unit => unit.id), expectedHash: hash(sampleTranslations), path: sampleDir, plan: dependencyIdentity.samplePlan };
        record.extraction = extracted;
        if (displayVerifier && !record.displayReview) {
          record.displayReview = await verifyDisplay(displayVerifier, { ...displayInput(candidate, gameDir, signal, workspaceDir), units: extracted.units }, { candidateId, validationId });
          record.checks.display = record.displayReview?.status ?? 'pending';
          if (record.checks.display !== 'passed') throw Object.assign(new Error('新增文字的显示用途尚未全部确认；请根据逐项证据修正或拆分配方。'), {
            code: record.checks.display === 'failed' ? 'ADAPTER_DISPLAY_REVIEW_FAILED' : 'ADAPTER_DISPLAY_REVIEW_PENDING',
            evidence: { decisions: record.displayReview?.decisions ?? [], reason: record.displayReview?.reason },
          });
        }
        if (runtimeVerifier) {
          const runtime = await runtimeVerifier({ gameDir, sampleDir, candidate: { candidateId, manifest: candidate.manifest }, signal });
          if (!runtime || !['passed', 'failed', 'pending'].includes(runtime.status)) throw new Error('实机验证器需要提交实际状态');
          record.runtime = runtime;
        }
        const finalDigests = new Map();
        await fingerprintsMatch(gameDir, record.resourceHashes, signal, finalDigests);
        await fingerprintsMatch(gameDir, record.dependencies.files, signal, finalDigests);
        record.passed = record.runtime.status !== 'failed';
        if (record.passed && !await proofMatches(record, candidate, gameDir, signal, finalDigests)) throw new Error('验证期间资源依赖发生变化，请重新验证当前基线');
      } catch (error) {
        if (error.hostFailure) hostError = error;
        record.passed = false;
        record.failureDiagnostic = { stack: error.stack ?? null };
        record.diagnostics = validationDiagnostics(error, candidate);
        if (error.code === 'ADAPTER_STRUCTURE_PENDING' || typeof error.code === 'string' && error.code.startsWith('FORMAT_') && /UNSUPPORTED|MISSING|REQUIRED|REVOKED|STALE/.test(error.code)) record.checks.structure = 'pending';
        if (error.code === 'EMBEDDED_REPRESENTATION_PENDING') { record.checks.representation = 'pending'; record.checks.sample ??= 'not-run'; }
        if (/^FORMAT_.*(?:UNSUPPORTED|MISSING|REQUIRED|REVOKED|STALE)$|^EMBEDDED_REPRESENTATION_PENDING$/.test(error.code ?? '')) record.blockedNeeds = [{ requirementRef: `requirement-${hash([record.resourceHashes,record.extraction?.units.map(unit => [unit.locator,unit.rawSource]),error.code,error.evidence?.unitId ?? null]).slice(0,40)}`, kind: error.code, missingEvidence: error.evidence ?? {}, nextActions: error.evidence?.nextActions ?? ['补充对应来源或宿主验证能力后，对原candidateId重新validate_adapter'], satisfiedBy: null }];
        if (['reviewer-unavailable', 'cancelled', 'budget-exhausted'].includes(error.kind)) {
          record.checks.display = error.kind === 'budget-exhausted' ? 'pending' : error.kind === 'cancelled' ? 'cancelled' : 'unavailable';
          record.reviewFailure = { kind: error.kind, ...error.evidence, candidateId, validationId };
        } else if (error.code === 'ADAPTER_DISPLAY_REVIEW_FAILED') record.reviewFailure = { kind: 'candidate-rejected', candidateId, validationId, retryable: false };
        record.error = { name: error.name, message: error.message, code: error.code ?? (signal?.aborted ? 'ADAPTER_CANCELLED' : 'ADAPTER_VALIDATION_FAILED'),
          ...Object.fromEntries(['kind', 'statusCode', 'category', 'retryAfterMs', 'retryable'].filter(key => error[key] !== undefined).map(key => [key, error[key]])),
          ...(error.hostFailure ? { hostFailure: true } : {}), ...(error.evidence ? { evidence: error.evidence } : {}) };
      }
      record.finishedAt = timestamp();
      await appendRecord(fileFor('validations', validationId), record);
      if (hostError) {
        hostError.evidence = { ...hostError.evidence, candidateId, validationId, validationRecordFile: fileFor('validations', validationId) };
        throw hostError;
      }
      if (record.passed || (completeNegativeReview(record) && await proofMatches(record, candidate, gameDir, signal, new Map(), true))) {
        await appendRecord(fileFor('proofs', `proof-${hash([candidate.candidateId, path.resolve(gameDir)]).slice(0, 40)}`), { validationId });
      }
      return record;
      });
    },
  };
}
