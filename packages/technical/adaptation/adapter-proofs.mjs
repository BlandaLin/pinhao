import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { checkedPath, listFiles, readJson } from './paths.mjs';
import { isPrivateGamePath } from '../../core/private-paths.mjs';
import { jsonTarget, jsonWritebackPair } from './file-structure.mjs';
import { assertEmbeddedContractsFresh } from '../embedded-command-contract.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { hash, bindingName, appendRecord, resourceHashes, archiveHash } from './adapter-records.mjs';
import { unitsFromValidation } from './adapter-units.mjs';

export function createAdapterProofs({
  displayVerifier, representationSourceFor, limits, formatCatalog, executionContext, fileFor,
  jointTableReceipt, readCandidate, authorizeCandidate, fingerprintsMatch, displayInput, lineSourcesFor,
  dependencyIdentity,
}) {
  const completeNegativeReview = validation => validation?.passed === false && validation.error?.code === 'ADAPTER_DISPLAY_REVIEW_FAILED'
    && ['stableIds', 'roundtrip', 'sample', 'structure'].every(key => validation.checks?.[key] === 'passed')
    && validation.displayReview?.status === 'failed' && validation.displayReview.decisions?.length > 0
    && validation.displayReview.decisions.every(item => ['display-supported', 'non-display'].includes(item.status));
  const proofMatches = async (validation, candidate, gameDir, signal, digests = new Map(), allowNegative = false) => {
    const negative = allowNegative && completeNegativeReview(validation);
    if ((!validation?.passed && !negative) || validation.candidateId !== candidate.candidateId || validation.codeHash !== candidate.codeHash
        || validation.gameDir !== path.resolve(gameDir) || !isDeepStrictEqual(validation.dependencies?.identity, dependencyIdentity)) return false;
    try {
      if ((validation.verificationPlan?.godotLineSources || validation.verificationPlan?.checkedUtf8Files) && !isDeepStrictEqual(validation.verificationPlan.godotLineSources ?? {},
          await lineSourcesFor(candidate, validation.extraction.units, gameDir, signal))) return false;
      await assertEmbeddedContractsFresh(validation.representationContracts, gameDir);
      if(representationSourceFor&&Object.values(validation.representationContracts??{}).some(contract=>contract.sourceBinding)){
        const source=await representationSourceFor({gameDir,candidate,projectId:executionContext.getStore()?.projectId,signal});
        if(!source?.root||Object.values(validation.representationContracts).some(contract=>contract.sourceBinding&&contract.sourceBinding.consumerRoot!==path.resolve(source.root)))return false;
      }
      for (const ref of validation.verificationPlan?.capabilityRefs ?? []) if (!await formatCatalog.fresh(ref)) return false;
      if (displayVerifier && !(negative
        ? typeof displayVerifier.decisionsFresh === 'function' && await displayVerifier.decisionsFresh(validation.displayReview, displayInput(candidate, gameDir, signal))
        : validation.displayReview?.status === 'passed' && await displayVerifier.isFresh(validation.displayReview, displayInput(candidate, gameDir, signal)))) return false;
      if (validation.sourceView && await archiveHash(validation.sourceView.originalGameDir, validation.sourceView.container.file) !== validation.sourceView.archiveHash) return false;
      await fingerprintsMatch(gameDir, validation.resourceHashes, signal, digests);
      await fingerprintsMatch(gameDir, validation.dependencies.files, signal, digests);
      for (const file of validation.dependencies.missingFiles ?? []) {
        try { await checkedPath(gameDir, file, { directory: true }); return false; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      for (const [directory, expected] of Object.entries(validation.dependencies.listings)) {
        const listed = await listFiles(gameDir, directory, dependencyIdentity.limits.maxFiles, { excludePath: isPrivateGamePath });
        if (listed.truncated || hash(JSON.stringify(listed.files)) !== expected) return false;
      }
      return true;
    } catch (error) { if (signal?.aborted) throw error; return false; }
  };
  const proofFor = async (candidate, gameDir, signal) => {
    try {
      const saved = await readJson(fileFor('proofs', `proof-${hash([candidate.candidateId, path.resolve(gameDir)]).slice(0, 40)}`));
      const validation = await readJson(fileFor('validations', saved.validationId));
      return await proofMatches(validation, candidate, gameDir, signal, new Map(), true) ? validation : null;
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const readBinding = async (workspaceDir, signal) => {
    let binding;
    try { binding = await readJson(await checkedPath(workspaceDir, bindingName)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (binding.format !== 'pinhao-adapter-binding' || binding.version !== 1) throw new Error('适配绑定版本无效');
      if (binding.recordNamespace?.root && executionContext.getStore()?.recordRoot !== binding.recordNamespace.root) return executionContext.run({ ...executionContext.getStore(), recordRoot:binding.recordNamespace.root }, () => readBinding(workspaceDir,signal));
      const candidate = await readCandidate(binding.candidateId);
      await authorizeCandidate(candidate);
      if (candidate.codeHash !== binding.codeHash) throw new Error('适配绑定与候选代码不一致');
      // The binding and proof inspect one immutable baseline in this operation.
      const digests = new Map();
      await fingerprintsMatch(binding.gameDir, binding.resourceHashes, signal, digests);
      const validation = await readJson(fileFor('validations', binding.validationId));
      if (!await proofMatches(validation, candidate, binding.gameDir, signal, digests)) throw new Error('适配依赖或验证协议已变化，请重新验证配方');
      return { binding, candidate };
  };
  const readBuildBinding = async (workspaceDir,signal) => {
    try{return await readBinding(workspaceDir,signal);}
    catch(error){
      if(signal?.aborted)throw error;
      if(error.code==='ENOENT'||/适配原版资源已经变化|适配依赖或验证协议已变化/.test(error.message))throw formatFailure('ADAPTER_ACCEPTED_STALE','成品所依赖的来源或验证资格已变化，请保留产物并重新核对',{cause:error.message});
      throw error;
    }
  };
  const buildFingerprintsMatch = async (directory,expected,signal,{temporary=false}={}) => {
    try{await fingerprintsMatch(directory,expected,signal);}
    catch(error){
      if(signal?.aborted)throw error;
      if(error.code==='ENOENT')throw formatFailure(temporary?'FORMAT_BUILD_PROOF_REQUIRED':'FORMAT_SOURCE_STALE',temporary?'临时构建已释放且没有最终成品证明，请重新生成':'最终成品文件缺失，不能复用已保存的验证结果');
      if(/适配原版资源已经变化/.test(error.message))throw formatFailure('FORMAT_SOURCE_STALE','最终成品或已验证构建资源已经变化，请重新核对');
      throw error;
    }
  };

  return {
    completeNegativeReview, proofMatches, proofFor, readBinding, readBuildBinding, buildFingerprintsMatch,
    assertAcceptedFresh: async function assertAcceptedFresh(input) {
      const { extraction, gameDir, signal } = input;
      const binding = extraction?.binding;
      if (!binding?.candidateId || !binding.validationId) throw Object.assign(new Error('接入缺少主机接受证明'), { code: 'ADAPTER_ACCEPTED_STALE' });
      if (binding.recordNamespace?.root && executionContext.getStore()?.recordRoot !== binding.recordNamespace.root) return executionContext.run({ ...executionContext.getStore(), recordRoot:binding.recordNamespace.root }, () => assertAcceptedFresh(input));
      const candidate = await readCandidate(binding.candidateId), validation = await readJson(fileFor('validations', binding.validationId));
      const expectedUnits = unitsFromValidation(validation);
      if (!isDeepStrictEqual(extraction.units ?? binding.units,expectedUnits) || !isDeepStrictEqual(binding.units,expectedUnits)
          || !isDeepStrictEqual(binding.sourceView,validation.sourceView) || !isDeepStrictEqual(binding.resourceHashes,validation.resourceHashes)) throw Object.assign(new Error('接受回执的单位或来源绑定与主机验证不一致'), { code: 'ADAPTER_ACCEPTED_STALE' });
      if (candidate.codeHash !== binding.codeHash || !await proofMatches(validation,candidate,binding.gameDir ?? gameDir,signal)) throw Object.assign(new Error('已接受成果的来源、消费者或验证资格已经变化，请保留成果并重验'), { code: 'ADAPTER_ACCEPTED_STALE' });
      if (validation.sourceView && await archiveHash(gameDir ?? validation.sourceView.originalGameDir,validation.sourceView.container.file) !== validation.sourceView.archiveHash) throw Object.assign(new Error('已接受成果的原容器已经变化'), { code: 'ADAPTER_ACCEPTED_STALE' });
      return { validationId: validation.validationId, candidateId: candidate.candidateId, codeHash: candidate.codeHash, resourceHashes: validation.resourceHashes, dependencyFingerprint: hash(validation.dependencies), verificationPlan: validation.verificationPlan, representationContracts: validation.representationContracts, displayFactRefs: validation.displayReview?.displayFactRefs ?? [] };
    },
    assertBuildOutputFresh: async function assertBuildOutputFresh(input) {
      const { workspaceDir, buildReceiptId, buildDir, outputDir, signal, unitIds, strictResourceHashes=false, finalProofRef, artifactDir, artifactFiles,expectedArtifactHashes,nativeMetadataRef } = input;
      const state = await readBuildBinding(workspaceDir,signal);
      if (!state) throw new Error('缺少成品验证的适配绑定');
      const {binding,candidate} = state;
      if (binding.recordNamespace?.root && executionContext.getStore()?.recordRoot !== binding.recordNamespace.root) return executionContext.run({ ...executionContext.getStore(), recordRoot:binding.recordNamespace.root }, () => assertBuildOutputFresh(input));
      const proof = await readJson(fileFor('build-artifacts',buildReceiptId)).catch(error=>{if(error.code==='ENOENT')throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED','本次构建的宿主证明缺失，请保留产物并重新生成');throw error;});
      if (proof.purpose !== 'build' || proof.candidateId !== candidate.candidateId || proof.codeHash !== candidate.codeHash || buildDir && path.resolve(proof.buildDir) !== path.resolve(buildDir)) throw formatFailure('FORMAT_SOURCE_STALE','成品必须使用本次真实目标的构建证明');
      for (const ref of proof.verificationPlan?.capabilityRefs ?? []) if (!await formatCatalog.fresh(ref)) throw formatFailure('FORMAT_QUALIFICATION_REVOKED','构建后格式资格已改变');
      if(finalProofRef){
        if(finalProofRef.format!=='pinhao-final-build-ref-1'||!outputDir)throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED','缺少可复用的最终成品证明，需要重新生成');
        const retained=await readJson(fileFor('final-artifacts',finalProofRef.id)).catch(error=>{if(error.code==='ENOENT')throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED','最终成品证明缺失，请重新生成');throw error;});
        if(`final-${hash(retained).slice(0,40)}`!==finalProofRef.id||retained.buildReceiptId!==buildReceiptId||retained.candidateId!==candidate.candidateId||retained.targetSetHash!==proof.targetSetHash||!isDeepStrictEqual(retained.unitIds,[...(unitIds??binding.units.map(unit=>unit.id))].sort()))throw formatFailure('FORMAT_SOURCE_STALE','最终成品证明与当前目标或位置不一致');
        if(retained.artifactDir){
          if(retained.artifactDir!==path.resolve(artifactDir??outputDir))throw formatFailure('FORMAT_SOURCE_STALE','最终归档成品位置已经变化');
          for(const [file,expected] of Object.entries(retained.artifactHashes)){
            const actual=await archiveHash(retained.artifactDir,file,signal).catch(error=>{if(error.code==='ENOENT')throw formatFailure('FORMAT_SOURCE_STALE','最终归档文件缺失，不能复用成品证明');throw error;});
            if(actual!==expected)throw formatFailure('FORMAT_SOURCE_STALE','最终归档内容已经变化');
          }
          if(retained.nativeMetadataRef&&await archiveHash(retained.nativeMetadataRef.workspaceDir,'technical/product-source.json',signal)!==retained.nativeMetadataRef.sha256)throw formatFailure('FORMAT_SOURCE_STALE','原生容器来源记录已经变化');
        }else{
          if(retained.outputDir!==path.resolve(outputDir))throw formatFailure('FORMAT_SOURCE_STALE','最终成品位置已经变化');
          await buildFingerprintsMatch(outputDir,retained.resourceHashes,signal);
          await assertEmbeddedContractsFresh(proof.representationContracts,outputDir,{purpose:'final'});
        }
        return{buildReceiptId,targetSetHash:proof.targetSetHash,resourceHashes:retained.resourceHashes,checks:proof.checks,finalProofRef};
      }
      if(!buildDir)throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED','临时构建已释放且没有最终成品证明，请重新生成');
      await buildFingerprintsMatch(buildDir,proof.resourceHashes,signal,{temporary:true});
      if (outputDir) {
        if (strictResourceHashes) await buildFingerprintsMatch(outputDir,proof.resourceHashes,signal);
        await assertEmbeddedContractsFresh(proof.representationContracts,outputDir,{purpose:'final'});
        const archiveHash = binding.sourceView?.container.format === 'zip' && expectedArtifactHashes?.[binding.sourceView.container.file];
        let jointTables;
        for (const group of proof.groupReceipts ?? []) {
          let hashes = group.outputHashes;
          if (archiveHash && group.capabilityRef?.capabilityId === 'builtin-table-cells') {
            // Only canonical merged cells reopened from this exact ZIP qualify for a combined hash.
            jointTables ??= await readJson(jointTableReceipt(buildReceiptId, archiveHash)).catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return {};
            });
            hashes = Object.fromEntries(Object.entries(hashes).map(([file, value]) => [file, Object.hasOwn(jointTables, file) ? jointTables[file] : value]));
          }
          await buildFingerprintsMatch(outputDir, hashes, signal);
        }
        const pointers = binding.units.filter(unit => typeof unit.locator.pointer === 'string' && (!unitIds || unitIds.includes(unit.id)));
        for (const file of new Set(pointers.map(unit => unit.locator.file))) {
          const [before, after] = jsonWritebackPair(await readFile(await checkedPath(buildDir, file)), await readFile(await checkedPath(outputDir, file)), file);
          for (const unit of pointers.filter(item => item.locator.file === file)) {
            const expected=jsonTarget(before,unit.locator.pointer), actual=jsonTarget(after,unit.locator.pointer);
            if (expected.parent[expected.key] !== actual.parent[actual.key]) throw formatFailure('FORMAT_PRESERVATION_FAILED',`最终成品没有保留本次正文：${unit.id}`);
          }
        }
      }
      let retainedRef;
      if(outputDir){
        const artifactHashes=artifactDir?Object.fromEntries(await Promise.all(artifactFiles.map(async file=>[file,await archiveHash(artifactDir,file,signal)]))):undefined;
        if(expectedArtifactHashes&&!isDeepStrictEqual(expectedArtifactHashes,artifactHashes))throw formatFailure('FORMAT_SOURCE_STALE','最终容器在实际成员验证后已经变化');
        if(nativeMetadataRef&&await archiveHash(nativeMetadataRef.workspaceDir,'technical/product-source.json',signal)!==nativeMetadataRef.sha256)throw formatFailure('FORMAT_SOURCE_STALE','原生容器来源记录在验证期间已经变化');
        const retained={format:'pinhao-final-build-proof-1',buildReceiptId,candidateId:candidate.candidateId,codeHash:candidate.codeHash,targetSetHash:proof.targetSetHash,outputDir:path.resolve(outputDir),unitIds:[...(unitIds??binding.units.map(unit=>unit.id))].sort(),resourceHashes:await resourceHashes(outputDir,proof.files,{signal,maxFileBytes:limits.maxFileBytes}),...(artifactDir?{artifactDir:path.resolve(artifactDir),artifactHashes}:{}),...(nativeMetadataRef?{nativeMetadataRef}:{})};
        const id=`final-${hash(retained).slice(0,40)}`;await appendRecord(fileFor('final-artifacts',id),retained);retainedRef={format:'pinhao-final-build-ref-1',id};
      }
      return {buildReceiptId,targetSetHash:proof.targetSetHash,resourceHashes:proof.resourceHashes,checks:proof.checks,...(retainedRef?{finalProofRef:retainedRef}:{})};
    },
  };
}
