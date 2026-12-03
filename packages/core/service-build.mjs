import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, stat, readFile, writeFile, realpath, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sha256 } from '../exchange/index.mjs';
import { independentRoot } from '../technical/adaptation/paths.mjs';
import { describeRemainingCoverage } from '../technical/review-diagnostics.mjs';
import { applySupplementalText } from './adaptive-worker.mjs';
import { inspectArtifact, removeArtifact, managedBuildOwner } from './artifacts.mjs';
import { carrierCacheManifest, carrierCacheOptions } from './build-cache.mjs';
import { retainBuildArtifacts } from './build-repair.mjs';
import { buildCompletionReport } from './completion-report.mjs';
import { createFontCoverageCache } from './font-coverage-cache.mjs';
import { glossaryConflicts, scanTerminology } from './glossary.mjs';
import { lcfFamily, lcfFields } from './lcf-version.mjs';
import { outputManifest, verifyOutput } from './output-manifest.mjs';
import { createProductDirectory, releaseProductDirectory } from './project-layout.mjs';
import { activeWolfDecision, bindWolfRejections, wolfFailure } from './wolf-export.mjs';

async function checkUnityOutputParent(output) {
  for (let directory = path.dirname(output); ; directory = path.dirname(directory)) {
    try {
      if (path.relative(directory, await realpath(directory))) {
        throw Object.assign(new Error('Unity 成品目录不能经过链接或目录联接'), { code: 'SYMLINK' });
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT' || directory === path.dirname(directory)) throw error;
    }
  }
}

export function createServiceBuild({
  store, getSettings, getNativeRevision, requiredProject, availableProject, updateProject, readProjectLcfMode,
  building, buildControllers, cleaning, isPreparing, hasActiveJobs, retryBuild,
  workerCall, getLab, loadScripts, loadImages, materializeSource, runtimeVerifier,
  validateTextTranslation, assistanceProjection, storageFailure, storageFailureMessage,
  addIssue, resolveIssues, errorMessage, now, emit,
}) {
  const fontCoverage = createFontCoverageCache({ store, workerCall });
  const discardArtifact = async (projectId, directory, owner) => {
    try {
      const result = await removeArtifact(directory, owner);
      if (!result.removed) addIssue(projectId, 'cache-cleanup', '临时目录含有链接，已保留，可在工作目录中查看。');
      return result;
    } catch (error) {
      addIssue(projectId, 'cache-cleanup', `临时目录暂时保留：${errorMessage(error)}`);
      return { removed: false, bytes: 0 };
    }
  };
  const pruneOldBuilds = async projectId => {
    const project = requiredProject(projectId), builds = store.all('builds', projectId);
    const result = { removed: 0, retained: 0, freedBytes: 0 };
    for (const build of builds.slice(0, -1)) {
      const owner = managedBuildOwner(project, build), relative = path.relative(project.gameDir, build.path);
      if (!owner || build.outputModified || !build.outputManifest?.hash
          || relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) { result.retained++; continue; }
      try {
        const protection = { protectSaves: true };
        if (!(await inspectArtifact(build.path, owner, protection)).eligible) { result.retained++; continue; }
        const proof = await verifyOutput(build.path, build.outputManifest);
        if (!proof.valid) { result.retained++; continue; }
        // A game can create a save while verification is reading the output.
        const cleaned = await removeArtifact(build.path, owner, protection);
        if (cleaned.removed) { store.removeBuild(projectId, build.id); result.removed++; result.freedBytes += cleaned.bytes; }
        else result.retained++;
      } catch { result.retained++; }
    }
    return result;
  };
  // 完整清单要遍历全部单元与译文做术语检索（21k 单元实测 42 ms），只随构建返回，不进 detail()。
  const completionFor = (projectId, { units, glossary, builds }) => buildCompletionReport(units, {
    glossary: glossary?.entries ?? [], issues: store.all('issues', projectId), builds,
    targetLanguage: requiredProject(projectId).runConfig?.targetLanguage ?? requiredProject(projectId).targetLanguage ?? getSettings().targetLanguage });

  return {
    discardArtifact,
    fontCoverage,
    async buildProject({ projectId, outputDir, outputParent, rgssArchiveMode, signal }) {
      if (cleaning.has(projectId)) throw new Error('项目正在清理，请稍后生成成品');
      availableProject(projectId);
      const currentProduction = requiredProject(projectId);
      if (rgssArchiveMode !== undefined && (!['original', 'loose'].includes(rgssArchiveMode) || currentProduction.engine !== 'VX Ace'
          || rgssArchiveMode === 'original' && currentProduction.rgssArchiveVersion !== 3)) {
        throw new Error('此交付方式需要已登记原包及成员来源的 VX Ace 工程，请重新导入或使用松散交付');
      }
      const delivery = currentProduction.rgssArchiveVersion === 3
        ? rgssArchiveMode ?? (currentProduction.assistEnabled === false ? 'original' : 'loose') : undefined;
      if (delivery === 'original' && currentProduction.assistEnabled !== false) throw Object.assign(
        new Error('游玩辅助的恢复凭证需要松散脚本。请关闭实时辅助后生成原格式包，或选择松散交付。'), { code: 'RGSS_ARCHIVE_ASSIST_CONFLICT' });
      if (currentProduction.engine === lcfFamily && isPreparing(projectId)) throw new Error('LCF 工作台正在提取，请在核对完成后生成成品');
      if (currentProduction.status === 'running' && currentProduction.adaptationRequest && !currentProduction.adaptationDeferred) {
        throw Object.assign(new Error('技术资源仍在接入。已就绪文字可继续翻译；暂停技术制作后可生成当前部分成品。'), { code: 'ADAPTATION_BUILD_BUSY' });
      }
      if (building.has(projectId)) {
        const pending = await building.get(projectId);
        const sameRequest = !delivery || pending.rgssArchiveMode === delivery && (!outputDir || path.resolve(outputDir) === pending.path)
          && (!outputParent || path.resolve(outputParent) === path.dirname(pending.path));
        if (!currentProduction.wolfNative && sameRequest && (await verifyOutput(pending.path, pending.outputManifest)).valid) {
          if (delivery) await workerCall('verifyRgssSource', { projectId, gameDir: currentProduction.gameDir, workspaceDir: currentProduction.workbenchDir }, signal);
          return pending;
        }
        return retryBuild({ projectId, outputDir, outputParent, rgssArchiveMode, signal });
      }
      const controller = new AbortController();
      buildControllers.set(projectId, controller);
      signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const run = (async () => {
        const project = await readProjectLcfMode(requiredProject(projectId));
        if (project.lcfWorkbenchError) throw new Error(project.lcfWorkbenchError);
        if (!project.workbenchDir || project.prepared === false) throw new Error('请继续准备项目，完成文本提取与原样回写检查后生成成品');
        if (project.roundtripError) throw new Error(`原样回写检查待通过：${project.roundtripError}`);
        const unitVersion = store.unitVersion(projectId);
        const units = store.units(projectId);
        const coverageVersion = store.unitVersion(projectId) === unitVersion ? unitVersion : undefined;
        const generation = project.publication?.generation ?? 0;
        const digestInputs = rows => sha256(rows.map(unit => [unit.id, unit.revision, unit.sourceHash, unit.translation,
          ...(project.wolfNative ? [unit.wolfExportDecision ?? null] : [])]));
        const unitsDigest = digestInputs(units);
        const wolfDecisions = new Map();
        if (project.wolfNative) for (const unit of units) {
          const decision = activeWolfDecision(unit, project);
          if (decision) wolfDecisions.set(unit.id, { ...decision, legacyId: unit.legacyId, unitId: unit.id });
        }
        const publishBuild = async (proofs, action) => {
          const adapter = await getLab();
          signal.throwIfAborted();
          try {
            if (!adapter.withBuildPublication) return action(proofs);
            return (await adapter.withBuildPublication({ builds: proofs, projectId, signal,
              commit: sealed => store.transaction(projectId, () => { signal.throwIfAborted(); return action(sealed); }) })).result;
          } catch (error) {
            if (/^(?:FORMAT_.*(?:REQUIRED|REVOKED|STALE)|DISPLAY_(?:FACT|SOURCE)_STALE|ADAPTER_ACCEPTED_STALE)$/.test(error.code ?? '')) {
              error.hostFailure = true;
              updateProject(projectId, { status: 'paused', stage: '已验证材料需要重新核对', lastError: errorMessage(error) });
              addIssue(projectId, 'build-validation', errorMessage(error), undefined, 'warning', { code: error.code });
            }
            throw error;
          }
        };
        const currentInputs = () => {
          const current = requiredProject(projectId);
          return (current.publication?.generation ?? 0) === generation && current.workbenchDir === project.workbenchDir
            && digestInputs(store.units(projectId)) === unitsDigest && current.sourceFingerprint === project.sourceFingerprint;
        };
        units.forEach((u) => validateTextTranslation(u, u.translation));
        const glossary = project.nameGlossary ?? scanTerminology(units, undefined, project.targetLanguage ?? getSettings().targetLanguage);
        const termConflicts = units.filter((unit) => glossaryConflicts(unit, unit.translation, glossary).length);
        const unconfirmed = glossary.entries.filter((entry) => entry.needsReview).length;
        const skipped = units.filter((unit) => unit.status === 'skipped').length;
        const reviewPending = units.filter(unit => unit.review?.status === 'needs_evidence'
          || unit.status === 'skipped' && unit.skipRole === 'proofreading').length;
        const coveragePending = project.coverage?.needsAdaptation || project.coverage?.stale || project.coverage?.summary?.archiveInspectionIncomplete > 0;
        const coverageCheck = { name: '资源文字覆盖', status: coveragePending ? 'pending' : 'passed',
          detail: coveragePending ? `${describeRemainingCoverage(project.coverage)}。尚未处理的内容保留原文，可继续补漏` : '已记录资源覆盖与文字定位' };
        const textStage = termConflicts.length || unconfirmed ? `成品已生成 · ${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` : skipped ? `成品已生成 · ${skipped} 条待重试，保留已有文字` : '成品已生成';
        const completedStage = coveragePending ? `${textStage} · 剩余资源保留原文` : textStage;
        const selectedFont = getSettings().fontPath || undefined;
        const fontBytes = selectedFont ? await readFile(selectedFont) : undefined;
        const fontHash = fontBytes ? sha256(fontBytes) : null;
        if (!selectedFont) fontCoverage.delete(projectId);
        const adapterBindings = [];
        for (const name of ['pinhao-composite-adapter.json', 'pinhao-adapter-binding.json']) {
          try { adapterBindings.push([name, sha256(await readFile(path.join(project.workbenchDir, name)))]); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        const nativeRevision = getNativeRevision();
        const processImages = project.runConfig?.processImages ?? getSettings().processImages;
        const inputHash = sha256({ recipe: ['MV', 'MZ'].includes(project.engine) ? 7 : 6, nativeRevision, adapterBindings, generation,
          ...(project.wolfNative ? { wolfExportDecisions: [...wolfDecisions.values()] } : {}),
          ...(delivery ? { rgssArchiveMode: delivery, rgssAssemblyVersion: 1 } : {}),
          ...(project.engine === lcfFamily ? lcfFields(project) : {}),
          compositeManifestRef: project.publication?.compositeManifestRef, workbenchDir: project.workbenchDir,
          source: project.sourceFingerprint, units: units.map((u) => [u.legacyId, u.translation]), fontHash, assistEnabled: project.assistEnabled !== false, processImages });
        const builds = store.all('builds', projectId);
        const latest = builds.at(-1);
        const requestedParent = outputParent ? await realpath(outputParent) : undefined;
        const runnable = latest?.launchPath && await stat(latest.launchPath).then((info) => info.isFile(), () => false);
        const sameLocation = !requestedParent || latest && path.dirname(path.resolve(latest.path)) === requestedParent;
        const outputProof = !project.wolfNative && !outputDir && sameLocation && latest?.inputHash === inputHash && runnable
          && latest.godotAssistReceipt?.status !== 'install_failed' ? await verifyOutput(latest.path, latest.outputManifest) : undefined;
        if (outputProof && !outputProof.valid) {
          store.put('builds', { ...latest, outputModified: true, runtimeVerified: false,
            checks: [...latest.checks.filter(check => check.name !== '成品内容核验'), { name: '成品内容核验', status: 'pending', detail: outputProof.reason }] }, projectId);
          addIssue(projectId, 'output-modified', outputProof.reason);
        }
        if (outputProof?.valid) {
          if (delivery) await workerCall('verifyRgssSource', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir }, signal);
          const reused = { ...latest, checks: [coverageCheck, ...latest.checks.filter(check => check.name !== coverageCheck.name).map((check) => check.name === '专名与术语一致性' ? { ...check, status: termConflicts.length || unconfirmed ? 'pending' : 'passed', detail: `统一 ${glossary.entries.length - unconfirmed} 项；${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` }
            : check.name === '校对证据' ? { ...check, status: reviewPending ? 'pending' : 'passed', detail: reviewPending ? `${reviewPending} 条文字校对未完成，保留已有文字；可在文字工作台重试或查看待补证据` : '当前审阅问题已分别记录' } : check)] };
          return publishBuild(latest.validationProofs ?? [], proofs => {
            reused.validationProofs = proofs;
            store.put('builds', reused, projectId);
            if (delivery) resolveIssues(projectId, ['rgss-archive']);
            if (currentInputs()) updateProject(projectId, { status: 'completed', stage: completedStage, lastError: undefined });
            return { ...reused, completion: completionFor(projectId, { units, glossary, builds: [reused] }) };
          });
        }
        const carrierCache = carrierCacheOptions({ project, builds, adapterBindings, nativeRevision });
        const id = randomUUID();
        const buildDir = path.join(project.workspaceDir, 'builds', id, 'data');
        const output = outputDir ? path.resolve(outputDir) : await createProductDirectory(project, requestedParent);
        const outputOwner = outputDir ? undefined : path.dirname(output);
        const relative = path.relative(project.gameDir, output);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('成品目录需要位于原版目录之外');
        updateProject(projectId, { stage: '校验与构建' });
        const unity = project.engine === 'Unity';
        let completed = false, outputCollision = false, phase = 'build', buildResult, staging, fontDirectory, publishedDirectory = false;
        try {
        let fontSnapshotPath;
        if (selectedFont) {
          fontDirectory = await mkdtemp(path.join(tmpdir(), 'pinhao-build-font-'));
          fontSnapshotPath = path.join(fontDirectory, path.basename(selectedFont));
          await writeFile(fontSnapshotPath, fontBytes, { flag: 'wx', signal });
        }
        const fontInput = { fontPath: selectedFont, ...(fontSnapshotPath ? { fontSnapshotPath } : {}) };
        const translations = units.filter((u) => !u.legacyId.startsWith('script:') && !u.legacyId.startsWith('image:')).map((u) => ({
          id: u.legacyId, legacyId: u.legacyId, translation: wolfDecisions.has(u.id) ? u.source : u.translation, notes: u.notes,
          ...(wolfDecisions.has(u.id) ? { wolfExportDecision: wolfDecisions.get(u.id) } : {}) }));
        const data = await workerCall('build', { projectId, workspaceDir: project.workbenchDir, outputDir: buildDir, translations,
          ...(carrierCache && project.engine !== 'Godot' ? { carrierCache } : {}),
          ...(project.wolfNative ? { gameDir: project.gameDir } : {}), ...fontInput }, signal);
        buildResult = data;
        const packImages = ['KiriKiri/KAG', 'Godot', 'SMILE GAME BUILDER', 'RPG Developer Bakin', 'Pixel Game Maker MV'].includes(project.engine);
        let imageOverlay = {};
        if (packImages && project.imageBinding && processImages) {
          try {
            const imageAdapter = await loadImages();
            if (imageAdapter) {
              const directory = path.join(buildDir, 'pinhao-image-overlay');
              const redraw = await imageAdapter.stageImageText({ sourceDir: project.imageReadRoot ?? path.resolve(project.gameDir, project.resourceRoot ?? '.'), outputDir: directory, binding: project.imageBinding, translations: units.filter(unit => unit.legacyId.startsWith('image:')).map(unit => ({ id: unit.legacyId, translation: unit.translation })), fontPath: fontSnapshotPath,
                materialize: project.workbenchDir ? files => materializeSource({ gameDir: project.gameDir, workspaceDir: project.workbenchDir, files, signal }) : undefined });
              imageOverlay = { assetOverlayDir: directory, assetOverlayFiles: redraw.files };
              for (const issue of redraw.issues ?? []) addIssue(projectId, 'image-redraw', `${issue.file ? `${issue.file}：` : ''}${issue.message}`, units.find(unit => unit.legacyId === issue.unitId)?.id);
            }
          } catch (error) { addIssue(projectId, 'image-redraw', `图片重绘保留原图：${errorMessage(error)}`); }
        }
        phase = 'assemble';
        if (delivery === 'original') {
          staging = await independentRoot(project.gameDir, path.join(path.dirname(output), `.pinhao-rgss-${id}`));
        }
        if (project.wolfNative) staging = await independentRoot(project.gameDir, path.join(path.dirname(output), `.pinhao-wolf-${id}`));
        if (unity) {
          await checkUnityOutputParent(output);
          staging = await independentRoot(project.gameDir, path.join(path.dirname(output), `.pinhao-unity-${id}`));
        }
        const assemblyDir = staging ? path.join(staging, 'game') : output;
        const assembly = await workerCall('assemble', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir, buildDir: data.buildDir ?? buildDir, adapterBuilds: data.adapterBuilds, deferSupplementalText: true,
          ...(carrierCache && project.engine === 'Godot' ? { carrierCache } : {}),
          ...(project.engine === 'VX Ace' ? { rgssArchiveMode: delivery ?? 'loose', deferRgssFinalize: true } : {}),
          ...(unity && process.env.PINHAO_DISABLE_UNITY_PRECOPY === '1' ? { skipUnityPrecopy: false } : {}),
          outputDir: assemblyDir, ...fontInput, assistEnabled: project.assistEnabled !== false, ...imageOverlay }, signal);
        if (signal?.aborted) throw new Error('构建已暂停');
        let resultPath = assembly.outputDir ?? assemblyDir;
        if (project.wolfNative && path.resolve(resultPath) !== assemblyDir) throw wolfFailure('WOLF_DELIVERY_INVALID', '原生组装返回了其他成品路径');
        if (unity && path.resolve(resultPath) !== assemblyDir) throw new Error('Unity 原生组装返回了其他成品路径');
        if (delivery === 'original' && (!assembly.rgssFinalizePending || path.resolve(resultPath) !== assemblyDir)) throw new Error('缺少 RGSS3A 暂存包的组装记录');
        if (fontSnapshotPath && project.engine === lcfFamily && assembly.launchArgs?.[2] === '--font1') {
          // The desktop runner uses the original path for its font and license.
          const runnerFont = path.join(resultPath, 'Font', `PinhaoChinese${path.extname(selectedFont).toLowerCase()}`);
          if (sha256(await readFile(runnerFont)) !== fontHash) throw new Error('字体在组装期间发生变化，请重新生成');
        }
        phase = 'supplemental-text';
        const scriptAdapter = await loadScripts();
        if (scriptAdapter && project.scriptBinding) await scriptAdapter.applyDisplayText({ outputDir: resultPath, binding: project.scriptBinding, translations: units.filter((u) => u.legacyId.startsWith('script:')).map((u) => ({ id: u.legacyId, translation: u.translation })) });
        await applySupplementalText({ adapterBuilds: data.adapterBuilds, gameDir: project.gameDir, buildDir: data.buildDir ?? buildDir, outputDir: resultPath,
          rgssStaging: assembly.rgssStaging, workspaceDir: project.workbenchDir, signal, lab: await getLab() });
        if (!packImages && project.imageBinding && (project.runConfig?.processImages ?? getSettings().processImages)) {
          try {
            const imageAdapter = await loadImages();
            if (imageAdapter) {
              const redraw = await imageAdapter.applyImageText({ outputDir: path.resolve(resultPath, project.resourceRoot ?? '.'), binding: project.imageBinding, translations: units.filter((u) => u.legacyId.startsWith('image:')).map((u) => ({ id: u.legacyId, translation: u.translation })), fontPath: fontSnapshotPath });
              const conflict = assembly.rgssFinalizePending && redraw.issues?.find(issue => issue.code === 'IMAGE_BASELINE_CHANGED');
              if (conflict) throw Object.assign(new Error(`图片与其他改动写入同一成员：${conflict.file}。请协调后重试或选择松散交付。`), { code: 'RGSS_ARCHIVE_IMAGE_CONFLICT' });
              for (const issue of redraw.issues ?? []) addIssue(projectId, 'image-redraw', `${issue.file ? `${issue.file}：` : ''}${issue.message}`, units.find((unit) => unit.legacyId === issue.unitId)?.id);
            }
          } catch (error) {
            if (error.code === 'RGSS_ARCHIVE_IMAGE_CONFLICT') throw error;
            addIssue(projectId, 'image-redraw', `图片重绘保留原图：${errorMessage(error)}`);
          }
        }
        let archiveReceipt;
        if (assembly.rgssFinalizePending) {
          phase = 'rgss-repack';
          const finalized = await workerCall('finalizeRgssArchive', { projectId, workspaceDir: project.workbenchDir, gameDir: project.gameDir, outputDir: resultPath }, signal);
          archiveReceipt = finalized.rgssArchive;
          if (!archiveReceipt?.memberReadback || archiveReceipt.archiveVersion !== 3 || archiveReceipt.originalSha256 !== assembly.rgssStaging?.sha256
              || archiveReceipt.file !== assembly.rgssStaging?.file) throw new Error('RGSS3A 成品缺少与原档匹配的回读记录');
        }
        let nameIdentity;
        if (['MV', 'MZ'].includes(project.engine)) {
          phase = 'name-identity';
          const { finalizeRpgMakerNameIdentity } = await import('../technical/rpgmaker-name-build.mjs');
          nameIdentity = await finalizeRpgMakerNameIdentity({ outputDir: resultPath, engine: project.engine, resourceRoot: project.resourceRoot, signal });
        }
        let launchPath = assembly.launchPath ?? assembly.report?.launchPath;
        const checks = [
          { name: '结构与保护标记', status: 'passed' },
          ...(archiveReceipt ? [{ name: 'RGSS3A 原格式回读', status: 'passed', detail: `已回读全部成员，替换 ${archiveReceipt.changedMembers.length} 个成员` }] : []),
          coverageCheck,
          { name: assembly.sourceOnly ? '源码工程副本' : '独立副本组装', status: 'passed', detail: '原版资源与当前文字已写入新副本' },
          { name: '专名与术语一致性', status: termConflicts.length || unconfirmed ? 'pending' : 'passed', detail: `统一 ${glossary.entries.length - unconfirmed} 项；${termConflicts.length} 条文字、${unconfirmed} 项术语待核对` },
          { name: '校对证据', status: reviewPending ? 'pending' : 'passed', detail: reviewPending ? `${reviewPending} 条文字校对未完成，保留已有文字；可在文字工作台重试或查看待补证据` : '当前审阅问题已分别记录' },
          ...(nameIdentity ? [{ name: '名称逻辑兼容检查', status: nameIdentity.status === 'checked' ? 'passed' : 'pending',
            detail: `静态检查修正 ${nameIdentity.changed} 处已确认的名称引用，${nameIdentity.warningCount} 处需核对；详情见 ${nameIdentity.reportFile}` }] : []),
          { name: '实机游玩验收', status: 'pending', detail: '请启动成品检查对话、分支、存档与布局' },
        ];
        if (assembly.report?.checks) checks.push(...assembly.report.checks);
        if (assembly.checks) checks.push(...assembly.checks);
        for (const check of assembly.pendingChecks ?? []) checks.push({ name: check.kind, status: 'pending', detail: check.message });
        for (const warning of assembly.warnings ?? []) checks.push({ name: '引擎适配提醒', status: 'warning', detail: warning });
        if (fontSnapshotPath) {
          try {
            const coverage = await fontCoverage.inspect({ projectId, units, version: coverageVersion, fontPath: fontSnapshotPath, fontHash, signal });
            checks.push({ name: '所选字体字形覆盖', status: coverage.status === 'passed' ? 'passed' : 'pending',
              detail: coverage.missing?.length ? `${coverage.missing.length} 个字符待核对，请试运行查看字体回退显示` : '已检查当前译文字形；实际界面随试运行核对' });
          } catch (error) { if (signal?.aborted) throw error; checks.push({ name: '所选字体字形覆盖', status: 'pending', detail: '请试运行核对当前字体显示' }); }
        }
        phase = 'output-proof';
        const finalManifest = await outputManifest(resultPath);
        if (archiveReceipt && finalManifest.files.find(file => file.path === archiveReceipt.file)?.sha256 !== archiveReceipt.sha256) throw new Error('RGSS3A 成品与回读摘要不一致');
        checks.push({ name: '成品内容核验', status: 'passed', detail: `已核对 ${finalManifest.files.length} 个成品文件` });
        let runtime;
        if (runtimeVerifier) {
          phase = 'runtime';
          runtime = await runtimeVerifier({ phase: 'product', gameDir: resultPath, outputDir: resultPath, launchPath,
            outputHash: finalManifest.hash, project: { id: projectId, engine: project.engine }, signal });
          if (runtime && ['passed', 'failed', 'pending'].includes(runtime.status)) checks.push({ name: '运行观察', status: runtime.status, detail: runtime.detail ?? '运行观察已记录' });
          if (runtime?.blocking && runtime.status === 'failed') throw new Error(runtime.detail ?? '成品运行检查待修复');
        }
        if (staging) {
          if (project.wolfNative) {
            await workerCall('wolfVerifyDelivery', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir,
              buildDir: data.buildDir ?? buildDir, outputDir: resultPath, ...fontInput }, signal);
            if (!currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '生成期间文字或导出决定已更新，请重新生成。');
          } else if (delivery === 'original') await workerCall('verifyRgssSource', { projectId, gameDir: project.gameDir, workspaceDir: project.workbenchDir }, signal);
          if (runtimeVerifier && !(await verifyOutput(resultPath, finalManifest)).valid) throw Object.assign(
            new Error('运行检查期间暂存成品发生变化，请重新生成。'), { code: unity ? 'UNITY_STAGING_CHANGED' : 'RGSS_ARCHIVE_STAGING' });
          if (unity) await checkUnityOutputParent(output);
          try {
            await lstat(output);
            throw Object.assign(new Error('成品目录已存在'), { code: 'OUTPUT_EXISTS' });
          } catch (error) { if (error.code !== 'ENOENT') throw error; }
          signal.throwIfAborted();
          await rename(resultPath, output);
          publishedDirectory = true;
          if (launchPath) launchPath = path.join(output, path.relative(resultPath, launchPath));
          resultPath = output;
        }
        const assistModes = assembly.assist?.supported ? ['live'] : assembly.assist?.modes?.filter(mode => mode === 'save') ?? [];
        const carrierManifest = carrierCacheManifest(carrierCache,
          (project.engine === 'Godot' ? assembly : data).carrierCacheReceipts);
        const build = { id, path: resultPath, launchPath, ...(assembly.launchArgs ? { launchArgs: assembly.launchArgs } : {}),
          snapshotId: sha256([generation, project.workbenchDir, project.publication?.compositeManifestRef, unitsDigest, fontHash, ...(delivery ? [delivery] : [])]),
          integrationGeneration: generation, unitsDigest, snapshotComplete: true,
          ...(project.wolfNative ? { wolfExportDecisions: [...wolfDecisions.values()] } : {}),
          ...(delivery ? { rgssArchiveMode: delivery } : {}), ...(archiveReceipt ? { rgssArchive: archiveReceipt } : {}),
          ...(assembly.assist ? { assistance: assistanceProjection(project, { supported: assistModes.length > 0, modes: assistModes, detail: assembly.assist.detail, ...(assembly.assist.status ? { status: assembly.assist.status } : {}) }) } : {}),
          createdAt: now(), changed: units.filter((u) => !wolfDecisions.has(u.id) && u.translation !== u.source).length, checks, inputHash,
          ...(outputOwner && path.resolve(resultPath) === output ? { managedOwner: outputOwner } : {}),
          ...(carrierManifest ? { carrierCache: carrierManifest } : {}),
          ...(project.engine === 'Godot' && assembly.godotAssemblyTiming ? { godotAssemblyTiming: assembly.godotAssemblyTiming } : {}),
          ...(project.engine === 'Godot' && assembly.godotAssistReceipt ? { godotAssistReceipt: assembly.godotAssistReceipt } : {}),
          outputManifest: finalManifest, runtimeVerified: runtime?.kind === 'gameplay' && runtime.status === 'passed', ...(runtime ? { runtime } : {}), ...(nameIdentity ? { nameIdentity } : {}) };
        const buildProofs = [
          ...(data.buildReceiptId ? [{ workspaceDir: project.workbenchDir, buildDir: data.buildDir ?? buildDir, buildReceiptId: data.buildReceiptId,
            gameDir: project.gameDir, outputDir: path.resolve(resultPath, project.resourceRoot ?? '.'), finalGameDir: resultPath }] : []),
          ...(data.adapterBuilds ?? []).filter(item => item.buildReceiptId && !item.primaryContainer).map(item => ({ workspaceDir: item.workspaceDir, buildDir: item.buildDir,
            buildReceiptId: item.buildReceiptId, unitIds: item.unitIds, sourceRoot: item.sourceRoot, resourceRoot: item.resourceRoot,
            ...(assembly.rgssStaging && delivery === 'loose' ? { rgssDelivery: 'loose' } : {}),
            gameDir: project.gameDir, nativeWorkspaceDir: project.workbenchDir,
            outputDir: path.resolve(resultPath, item.resourceRoot ?? '.'), finalGameDir: item.sourceView ? path.resolve(resultPath, item.resourceRoot ?? '.') : resultPath })),
        ];
        await publishBuild(buildProofs, proofs => {
          if (project.wolfNative && !currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '导出决定或文字在生成期间已更新，请重新生成。');
          build.validationProofs = proofs;
          store.put('builds', build, projectId);
          if (currentInputs()) updateProject(projectId, { status: 'completed', stage: completedStage, lastError: undefined });
        });
        await pruneOldBuilds(projectId);
        for (const directory of project.buildRepair?.artifactDirs ?? (project.buildRepair?.artifactDir ? [project.buildRepair.artifactDir] : [])) await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'technical', 'build-repairs', 'artifacts'));
        resolveIssues(projectId, delivery ? ['build', 'rgss-archive'] : ['build']);
        if (project.wolfNative) resolveIssues(projectId, ['wolf-encoding', 'wolf-resource']);
        completed = true;
        return { ...build, completion: completionFor(projectId, { units, glossary, builds: [build] }) };
        } catch (error) {
          if (project.wolfNative && /^WOLF_/.test(error.code)) {
            if (error.code === 'WOLF_TEXT_ENCODING') {
              try {
                const bound = await bindWolfRejections(error, project.workbenchDir, units);
                if (!currentInputs()) throw wolfFailure('WOLF_EXPORT_STALE', '编码检查期间文字已更新，请重新生成。');
                store.transaction(projectId, () => {
                  resolveIssues(projectId, ['wolf-encoding']);
                  for (const { row, unit } of bound) {
                    const key = 'wolf-' + sha256([projectId, project.sourceFingerprint, unit.id, unit.revision, row.file, row.pointer]);
                    store.put('issues', { ...store.one('issues', key), id: key, category: 'wolf-encoding', severity: 'error',
                      createdAt: now(), resolvedAt: undefined, unitId: unit.id, revision: unit.revision, sourceHash: unit.sourceHash,
                      sourceFingerprint: project.sourceFingerprint, code: error.code, message: row.reason, wolfEncoding: row }, projectId);
                  }
                });
              } catch (bindingError) { error = wolfFailure(bindingError.code === 'WOLF_EXPORT_STALE' ? bindingError.code : 'WOLF_ENCODING_EVIDENCE_INVALID', errorMessage(bindingError)); }
            }
            if (error.code !== 'WOLF_TEXT_ENCODING') addIssue(projectId, 'wolf-resource', errorMessage(error), undefined, 'error', { code: error.code });
            updateProject(projectId, { status: 'paused', stage: error.code === 'WOLF_TEXT_ENCODING' ? '请在文字工作台处理编码问题' : 'WOLF 原生资源需要核对', lastError: errorMessage(error) });
            throw error;
          }
          if (/^RGSS_ARCHIVE_/.test(error.code)) {
            addIssue(projectId, 'rgss-archive', errorMessage(error), undefined, 'warning', { code: error.code });
            throw error;
          }
          if (['OUTPUT_EXISTS', 'EEXIST'].includes(error.code)) {
            outputCollision = true;
            error.message = '成品位置已有其他文件，未覆盖或移动。请重新选择保存位置后再生成。';
            throw error;
          }
          if (storageFailure(error)) {
            updateProject(projectId, { status: 'paused', stage: '工作磁盘需要处理', lastError: storageFailureMessage });
            error.message = storageFailureMessage;
            throw error;
          }
          if (error.hostFailure) {
            const retained = await retainBuildArtifacts({ workspaceDir: project.workspaceDir, attemptId: id, buildDir,
              outputDir: output, outputOwner, retainOutput: Boolean(outputOwner) && (!staging || publishedDirectory) });
            addIssue(projectId, 'build-validation-artifacts', '待验证产物已保留在工作目录；不会为宿主验证缺口自动购买修复请求',
              undefined, 'warning', { code: error.code, artifactDir: retained.directory, artifacts: retained.artifacts });
            throw error;
          }
          if (!signal?.aborted) {
            const retained = await retainBuildArtifacts({ workspaceDir: project.workspaceDir, attemptId: id, buildDir,
              outputDir: output, outputOwner, retainOutput: Boolean(outputOwner) && (!staging || publishedDirectory) });
            const repairBundle = { schema: 'pinhao-build-repair-1', createdAt: now(), phase, error: errorMessage(error),
              sourceFingerprint: project.sourceFingerprint, nativeRevision: getNativeRevision(), workbenchDir: project.workbenchDir,
              units: units.map(({ id, legacyId, source, translation, context, revision }) => ({ id, legacyId, source, translation, context, revision })),
              scriptBinding: project.scriptBinding, buildResult, artifacts: retained.artifacts };
            const directory = path.join(project.workspaceDir, 'technical', 'build-repairs');
            await mkdir(directory, { recursive: true });
            const bundlePath = path.join(directory, `${inputHash}.json`);
            await writeFile(bundlePath, JSON.stringify(repairBundle));
            const current = requiredProject(projectId), previous = current.buildRepair;
            const attempts = previous?.inputHash === inputHash ? previous.attempts + 1 : 1;
            updateProject(projectId, { buildRepair: { inputHash, attempts, path: bundlePath, artifactDir: retained.directory,
              artifactDirs: [...(previous?.artifactDirs ?? (previous?.artifactDir ? [previous.artifactDir] : [])), retained.directory], phase, error: repairBundle.error },
              adaptationRequest: { id: current.adaptationRequest?.kind === 'build-repair' ? current.adaptationRequest.id : randomUUID(),
                kind: 'build-repair', nativeRevision: getNativeRevision(), failure: { code: 'NATIVE_BUILD_FAILED', message: repairBundle.error, repairBundle } },
              adaptationDeferred: false, adaptationProgress: { status: 'needs-review', retryable: attempts < 3, blocked: attempts >= 3,
                reason: attempts >= 3 ? '同一构建问题已保存，请调整技术模型后继续修复' : '构建诊断已保存，技术助手将继续修复' } });
            error.repairQueued = attempts < 3 && project.status === 'running';
          }
          throw error;
        } finally {
          if (fontDirectory) await discardArtifact(projectId, fontDirectory, path.dirname(fontDirectory));
          await discardArtifact(projectId, path.dirname(buildDir), path.join(project.workspaceDir, 'builds'));
          if (staging) await discardArtifact(projectId, staging, path.dirname(staging));
          if (!completed && !outputCollision && (publishedDirectory || outputOwner && !staging && !project.wolfNative)) await discardArtifact(projectId, output, outputOwner ?? path.dirname(output));
          if (outputOwner) await releaseProductDirectory(output, projectId);
        }
      })();
      building.set(projectId, run);
      try { return await run; }
      finally { building.delete(projectId); buildControllers.delete(projectId); }
    },
    async cleanupProject({ projectId }) {
      const project = requiredProject(projectId);
      if (cleaning.has(projectId) || building.has(projectId) || project.status === 'running' || project.status === 'preparing' || hasActiveJobs(projectId)) throw new Error('请等待项目处理完成后清理');
      cleaning.add(projectId);
      let result;
      try {
        result = await pruneOldBuilds(projectId);
        const builds = store.all('builds', projectId);
        // These are rebuildable native overlays, not the frozen source or current text.
        for (const build of builds) {
          const cleaned = await discardArtifact(projectId, path.join(project.workspaceDir, 'builds', build.id), path.join(project.workspaceDir, 'builds'));
          result.freedBytes += cleaned.bytes;
        }
        emit('project', projectId);
        return result;
      } finally { cleaning.delete(projectId); }
    },
    async exportRelease({ projectId, filePath, buildId, target = 'windows' }) {
      const project = requiredProject(projectId);
      if (!['windows', 'joiplay'].includes(target)) throw new Error('请选择 Windows 分享包或 JoiPlay 手机包');
      const builds = store.all('builds', projectId);
      const build = buildId ? builds.find((b) => b.id === buildId) : builds.at(-1);
      if (!build) throw new Error('请先生成独立汉化版');
      const proof = await verifyOutput(build.path, build.outputManifest);
      if (!proof.valid) throw new Error('成品内容已有更新，请先重新生成成品，再导出分享包。现有副本和存档继续保留。');
      if (target === 'joiplay') {
        if (!['MV', 'MZ'].includes(project.engine)) throw new Error('JoiPlay 手机包当前接入 RPG Maker MV 和 MZ 成品');
        const result = await workerCall('mobileZip', { sourceDir: build.path, filePath, engine: project.engine, name: project.name, projectId });
        return { path: filePath, warnings: result.warnings ?? [] };
      }
      await workerCall('zip', { projectId, sourceDir: build.path, filePath, release: true, excludeSaves: true });
      return { path: filePath };
    },
    async recordRuntimeObservation({ projectId, buildId, kind, status, detail: observation }) {
      requiredProject(projectId);
      if (!['launch', 'process-exit'].includes(kind) || !['passed', 'failed', 'pending'].includes(status)) throw new Error('运行观察需要有效的进程状态');
      const build = store.all('builds', projectId).find(build => build.id === buildId);
      if (!build) return { recorded: false };
      const proof = await verifyOutput(build.path, build.outputManifest);
      if (!proof.valid) return { recorded: false, reason: proof.reason };
      const entry = { kind, status, detail: String(observation ?? '').slice(0, 500), outputHash: build.outputManifest.hash, observedAt: now() };
      const runtimeObservations = [...(build.runtimeObservations ?? []).filter(value => value.kind !== kind), entry];
      store.put('builds', { ...build, runtimeObservations,
        checks: [...build.checks.filter(check => check.name !== '游戏启动观察'), { name: '游戏启动观察', status, detail: entry.detail }] }, projectId);
      emit('project', projectId); return { recorded: true };
    },
  };
}
