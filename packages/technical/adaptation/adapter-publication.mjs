import path from 'node:path';
import { readJson } from './paths.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { timestamp, appendRecord } from './adapter-records.mjs';

const qualificationCommits = new Map();
async function qualificationCommit(root, operation) {
  const key=process.platform==='win32'?root.toLowerCase():root, previous=qualificationCommits.get(key)??Promise.resolve();
  const pending=previous.catch(()=>{}).then(operation);qualificationCommits.set(key,pending);
  try{return await pending;}finally{if(qualificationCommits.get(key)===pending)qualificationCommits.delete(key);}
}

export function createAdapterPublication({
  archiveResolver, displayVerifier, root, qualificationFile, qualificationState, formatCatalog,
  executionContext, storageRoot, fileFor, readCandidate, sourceView, displayInput, readBuildBinding,
  lab,
}) {
  return {
    async revokeFormatQualification({qualificationRef,reason='host-revoked',expectedRevision}){
      if(typeof qualificationRef!=='string'||!qualificationRef||qualificationRef.length>1000)throw new Error('需要明确的宿主资格引用');
      return qualificationCommit(root,async()=>{
        const previous=await qualificationState(qualificationRef);
        if(expectedRevision!==undefined&&expectedRevision!==previous.revision)throw formatFailure('FORMAT_QUALIFICATION_REVOKED','资格状态已变化，请读取最新状态');
        if(previous.status==='revoked')return previous;
        const record={format:'pinhao-format-qualification-status-1',qualificationRef,status:'revoked',revision:previous.revision+1,reason:String(reason).slice(0,2000),recordedAt:timestamp()};
        await appendRecord(qualificationFile(qualificationRef),record);return record;
      });
    },
    async withQualificationFence({capabilityRefs=[],commit}){
      if(typeof commit!=='function')throw new Error('资格提交栅栏仅供宿主提交使用');
      return qualificationCommit(root,async()=>{
        for(const ref of capabilityRefs)if(!await formatCatalog.fresh(ref))throw formatFailure('FORMAT_QUALIFICATION_REVOKED','提交前格式资格已经变化');
        return commit();
      });
    },
    withAcceptedPublication: async function withAcceptedPublication(input){
      const {extraction,gameDir,commit,signal}=input,binding=extraction?.binding;
      if(typeof commit!=='function'||!binding?.validationId)throw new Error('接受成果发布需要宿主证明与提交回调');
      if(binding.recordNamespace?.root&&executionContext.getStore()?.recordRoot!==binding.recordNamespace.root)return executionContext.run({...executionContext.getStore(),recordRoot:binding.recordNamespace.root},()=>withAcceptedPublication(input));
      const validation=await readJson(fileFor('validations',binding.validationId)),candidate=await readCandidate(binding.candidateId);
      return qualificationCommit(root,async()=>{
        await lab.assertAcceptedFresh(input);
        for(const ref of validation.verificationPlan?.capabilityRefs??[])if(!await formatCatalog.fresh(ref))throw formatFailure('FORMAT_QUALIFICATION_REVOKED','发布前资格已撤销');
        if(displayVerifier?.withPublicationFence)return displayVerifier.withPublicationFence(validation.displayReview,displayInput(candidate,binding.gameDir??gameDir,signal),commit);
        // Legacy injected verifiers have no host challenge writer; their ordinary
        // freshness check remains in assertAcceptedFresh, without inventing a fence.
        return commit();
      });
    },
    async withBuildPublication({builds=[],commit,signal,projectId}){
      if(typeof commit!=='function'||!Array.isArray(builds))throw new Error('成品发布需要宿主构建证明和同步提交回调');
      const entries=[];
      for(const item of builds){
        signal?.throwIfAborted();
        const state=await readBuildBinding(item.workspaceDir,signal);
        if(!state)throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED','成品缺少实际参与写入的适配绑定');
        const {binding,candidate}=state,context={...executionContext.getStore(),...(projectId?{projectId}:{}),recordRoot:binding.recordNamespace?.root??storageRoot()};
        await executionContext.run(context,async()=>{
          const validation=await readJson(fileFor('validations',binding.validationId));
          let outputDir=item.outputDir,artifactDir=item.artifactDir,artifactFiles=item.artifactFiles,expectedArtifactHashes,nativeMetadataRef,releaseReadback;
          const nativePacked=item.sourceRoot&&item.gameDir&&path.resolve(item.sourceRoot)!==path.resolve(item.gameDir,item.resourceRoot??'.')&&!candidate.manifest.container;
          const looseRgss = item.rgssDelivery === 'loose' && ['rgss', 'rgss3a'].includes(binding.sourceView?.container.format);
          if((nativePacked || looseRgss)&&!item.finalProofRef){
            if(typeof archiveResolver?.resolveFinalView!=='function')throw formatFailure('FORMAT_FINAL_VIEW_REQUIRED','原生归档已组装，但该补充适配尚无可信最终成员回读；保留产物等待验证',{workspaceDir:item.workspaceDir});
            const files=[...new Set([...candidate.manifest.scope.files,...Object.values(binding.representationContracts??{}).flatMap(contract=>Object.keys(contract.dependencies??{}))])];
            const resolved=await archiveResolver.resolveFinalView({gameDir:item.gameDir,outputDir:item.finalGameDir??item.outputDir,nativeWorkspaceDir:item.nativeWorkspaceDir,files,workDir:path.join(storageRoot(),'final-native-readback'),signal,rgssDelivery:item.rgssDelivery});
            outputDir=resolved.sourceDir;artifactDir=resolved.artifactDir;artifactFiles=resolved.artifactFiles;expectedArtifactHashes=resolved.artifactHashes;nativeMetadataRef=resolved.nativeMetadataRef;releaseReadback=resolved.release;
          }
          if(candidate.manifest.container&&!looseRgss&&!item.finalProofRef){
            artifactDir=item.finalGameDir??item.outputDir;artifactFiles=[candidate.manifest.container.file];
            const resolved=await sourceView(candidate,artifactDir,signal);outputDir=resolved.gameDir;expectedArtifactHashes={[candidate.manifest.container.file]:resolved.sourceView.archiveHash};
          }else if((candidate.manifest.container||nativePacked)&&item.finalProofRef){
            outputDir=item.finalGameDir??item.outputDir;
          }
          entries.push({item,context,validation,candidate,binding,releaseReadback,input:{...item,outputDir,artifactDir,artifactFiles,expectedArtifactHashes,nativeMetadataRef,signal},display:{record:validation.displayReview,input:displayInput(candidate,binding.gameDir,signal,item.workspaceDir)}});
        });
      }
      let published;
      try{published=await qualificationCommit(root,async()=>{
        const proofs=[];
        const check=async()=>{
          proofs.length=0;
          for(const entry of entries){
            signal?.throwIfAborted();
            const proof=await executionContext.run(entry.context,()=>lab.assertBuildOutputFresh(entry.input));
            proofs.push({...entry.item,finalProofRef:proof.finalProofRef});
          }
        };
        const publish=()=>{signal?.throwIfAborted();const result=commit(proofs);if(result?.then)throw new Error('Build publication commit must be synchronous');return{result,proofs};};
        // One format lock and one display-store lock per physical project cover
        // every participating writer, including reuse after temporary build cleanup.
        if(displayVerifier?.withPublicationsFence)return displayVerifier.withPublicationsFence(entries.map(entry=>entry.display),publish,{check});
        await check();return publish();
      });return published;}
      finally{if(published)for(const entry of entries)if(entry.releaseReadback)await entry.releaseReadback();}
    },
  };
}
