import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256, writePackage, readPackage, threeWay } from '../exchange/index.mjs';
import { scanTerminology, trackTerminology } from './glossary.mjs';
import { assertFormatSlotsPreserved } from './provider.mjs';
import { provenButtonEquivalence } from './semantic-state.mjs';
import { createRunScope } from './unit-grouping.mjs';
import { createVersionCarryover } from './version-carryover.mjs';
import { carryoverConfirmation } from './version-carryover-proof.mjs';
import { activeWolfDecision, bindWolfRejections, wolfFailure } from './wolf-export.mjs';

export function createServiceEditing({
  dataDir, store, getSettings, availableProject, requiredProject, getCachedTextSnapshot, textSnapshot, isBusy,
  buttonOptions, validateTextTranslation, commitUnit, updateProject, workerCall, discardArtifact,
  addIssue, resolveIssues, now, emit, wake,
}) {
  return {
    versionCarryover: createVersionCarryover({ dataDir, store, getSettings, availableProject, validateTextTranslation, commitUnit, isBusy, now, emit, wake }),
    async saveText({ projectId, unitId, translation, notes, expectedRevision, action = 'save', checkWolfEncoding = false }) {
      if (!['save', 'confirm'].includes(action)) throw new Error('未知的文字保存动作');
      if (notes !== undefined && typeof notes !== 'string') throw new Error('备注须为文字');
      const readSave = () => {
        const project = availableProject(projectId), unit = store.unit(projectId, unitId);
        if (!unit) throw new Error('请刷新文字工作台后重新选择条目');
        const targetLanguage = project.runConfig?.targetLanguage ?? project.targetLanguage;
        const validation = { submitted: true, allowUnchanged: true, targetLanguage: targetLanguage ?? getSettings().targetLanguage };
        const replacement = validateTextTranslation(unit, translation, validation);
        const peers = unit.context?.syncGroup && store.unitsInSyncGroup(projectId, unit.context.syncGroup);
        const linked = peers?.length ? peers : [unit];
        for (const other of linked) validateTextTranslation(other, replacement, validation);
        return { project, unit, linked, targetLanguage, replacement };
      };
      const wolfBasis = ({ project, linked, targetLanguage, replacement }) => sha256([project.workbenchDir, project.sourceFingerprint,
        targetLanguage, replacement, linked.map(other => [other.id, other.legacyId, other.revision, other.sourceHash])]);
      let checkedBasis, checkedIds;
      if (checkWolfEncoding) {
        const checked = readSave(), { project, unit, linked, replacement } = checked;
        if (!project.wolfNative || unit.revision !== expectedRevision) throw wolfFailure('REVISION_CONFLICT', '请重新载入当前 WOLF 文字后核对替词。');
        checkedBasis = wolfBasis(checked); checkedIds = linked.map(other => other.id);
        const directory = path.join(project.workspaceDir, 'builds', randomUUID());
        try {
          await workerCall('build', { projectId, workspaceDir: project.workbenchDir, gameDir: project.gameDir, outputDir: path.join(directory, 'data'),
            translations: linked.map(other => ({ id: other.legacyId, translation: replacement })), fontPath: getSettings().fontPath || undefined });
        } catch (error) {
          if (error.code === 'WOLF_TEXT_ENCODING') {
            const bound = await bindWolfRejections(error, project.workbenchDir, linked);
            const detail = bound[0].row.characters.slice(0, 8).map(c => `第 ${c.offset + 1} 字「${c.character}」${c.codePoint}`).join('、');
            error.code = 'WOLF_REPLACEMENT_REJECTED';
            error.message = `替词仍无法按原资源编码保存：${detail}。原定稿已保留。`;
          }
          throw error;
        } finally { await discardArtifact(projectId, directory, path.dirname(directory)); }
      }
      const next = store.transaction(projectId, () => {
        const current = readSave(), { project, unit, linked, targetLanguage, replacement } = current;
        if (checkedBasis && unit.revision !== expectedRevision) throw wolfFailure('REVISION_CONFLICT', '请重新载入当前 WOLF 文字后核对替词。');
        if (checkedBasis && checkedBasis !== wolfBasis(current)) throw wolfFailure('WOLF_EXPORT_STALE', '核对替词期间原生工作台已更新，请重新载入。');
        const previous = project.nameGlossary, before = previous && getCachedTextSnapshot(projectId);
        const tracker = before && before.version === store.unitVersion(projectId) && before.terminology?.glossary === previous
          && previous.targetLanguage === targetLanguage ? before.terminology : undefined;
        const rescan = previous && (action === 'confirm' || linked.some(other => other.translation !== replacement));
        const updates = [];
        let selected;
        for (const other of linked) {
          const confirmed = action === 'confirm' && other.id === unit.id;
          const textChanged = replacement !== other.translation;
          const ownEdit = other.id === unit.id && (confirmed || textChanged || notes !== undefined && notes !== other.notes);
          const membership = ownEdit && (other.buttonEquivalence ?? (other.nativeButtonProof
            ? provenButtonEquivalence(other, buttonOptions(project)) ?? {} : undefined));
          const updated = commitUnit(projectId, other, { translation: replacement, notes: other.id === unit.id ? notes ?? unit.notes : other.notes,
            ...(membership ? { buttonEquivalence: { ...membership, detached: true } } : {}),
            ...(other.id === unit.id && notes !== undefined && notes !== unit.notes ? { notesOrigin: 'human' } : {}),
            status: confirmed ? 'proofread' : textChanged ? 'translated' : other.status,
            review: confirmed ? undefined : textChanged && other.review?.status !== 'needs_evidence' ? undefined : other.review,
            ...(confirmed ? { confirmation: carryoverConfirmation({ ...project, targetLanguage: targetLanguage ?? getSettings().targetLanguage },
              other, { revision: other.revision + 1, confirmedAt: now(), translation: replacement }) } : textChanged ? { confirmation: undefined } : {}) },
          other.id === unit.id ? expectedRevision : other.revision, { semanticIntent: confirmed });
          if (textChanged || confirmed) updates.push(updated);
          if (other.id === unit.id) selected = updated;
        }
        if (rescan) {
          const snapshot = textSnapshot(projectId);
          snapshot.terminology = tracker?.update(updates) ? tracker : trackTerminology(snapshot.units, previous, targetLanguage);
          const nameGlossary = snapshot.terminology.glossary;
          updateProject(projectId, nameGlossary === previous ? {} : { nameGlossary });
        } else if (tracker) textSnapshot(projectId).terminology = tracker;
        return selected;
      });
      if (action === 'confirm') resolveIssues(projectId, ['review-evidence', 'text-question'], [unitId]);
      if (checkedIds) resolveIssues(projectId, ['wolf-encoding'], checkedIds);
      emit(); wake(); return next;
    },
    async setWolfExportDecision({ projectId, unitId, expectedRevision, useSource }) {
      const project = availableProject(projectId), unit = store.unit(projectId, unitId);
      if (!project.wolfNative || !unit || typeof useSource !== 'boolean') throw new Error('请选择 WOLF 工作台中的文字条目');
      if (expectedRevision !== unit.revision) throw wolfFailure('REVISION_CONFLICT', '文字已更新，请重新载入后确认。');
      if (useSource === Boolean(activeWolfDecision(unit, project))) return unit;
      const issues = store.all('issues', projectId).filter(issue => issue.category === 'wolf-encoding' && issue.unitId === unitId
        && issue.revision === unit.revision && issue.sourceHash === unit.sourceHash && issue.sourceFingerprint === project.sourceFingerprint);
      if (useSource && (!issues.length || issues.every(issue => issue.resolvedAt))) throw new Error('当前修订没有已定位的编码问题，请先重新生成成品。');
      const next = { ...unit };
      if (useSource) {
        const { file, targets, resourceSha256, pairSha256, codecSha256 } = issues[0].wolfEncoding;
        next.wolfExportDecision = { action: 'use-source', revision: unit.revision, sourceHash: unit.sourceHash,
          sourceFingerprint: project.sourceFingerprint, decidedAt: now(), file, targets, resourceSha256, ...(pairSha256 ? { pairSha256 } : {}), codecSha256 };
      } else delete next.wolfExportDecision;
      store.transaction(projectId, () => {
        store.putUnit(projectId, next);
        for (const issue of issues) store.put('issues', { ...issue, resolvedAt: useSource ? next.wolfExportDecision.decidedAt : undefined,
          wolfDecisionHistory: [...(issue.wolfDecisionHistory ?? []), { action: useSource ? 'use-source' : 'revoke',
            revision: unit.revision, sourceHash: unit.sourceHash, decidedAt: now() }] }, projectId);
      });
      emit(); return next;
    },
    async exportPackage({ projectId, filePath, profile = 'json', taskStage }) {
      const project = availableProject(projectId);
      const stage = taskStage ?? (['proofreading', 'review-issues'].includes(project.runConfig?.mode) ? 'proofreading' : 'translation');
      if (!['translation', 'proofreading'].includes(stage)) throw new Error('文字工作包需要明确的初翻或校对阶段');
      const units = store.units(projectId);
      const inScope = createRunScope(project.runConfig?.scopeUnitIds);
      const reviewEligible = unit => ['translated', 'proofread'].includes(unit.status) || unit.status === 'skipped' && unit.skipRole === 'proofreading';
      const targets = units.filter(unit => inScope(unit) && (stage !== 'proofreading' || reviewEligible(unit)));
      if (stage === 'proofreading') {
        if (!targets.length) throw new Error('当前项目尚无可导出校对的译文，请先完成初翻或导入初翻成果');
        const groups = new Set(targets.map(unit => unit.context?.syncGroup).filter(Boolean));
        if (units.some(unit => groups.has(unit.context?.syncGroup) && !reviewEligible(unit))) throw new Error('关联显示组仍有未完成初翻的文字，请先完成整组初翻再导出校对包');
      }
      const directory = path.join(project.workspaceDir, 'exchange', randomUUID());
      const additionalFiles = {};
      for (const file of project.exchangeFiles ?? []) {
        const content = await readFile(file.path);
        if (sha256(content) !== file.sha256) throw new Error(`保留的扩展材料已改变：${file.name}`);
        additionalFiles[file.name] = content;
      }
      const glossary = scanTerminology(units, project.nameGlossary, project.targetLanguage ?? getSettings().targetLanguage);
      try {
        await writePackage(directory, { project, units, profile, targetUnitIds: targets.map(unit => unit.id), stage,
          glossary: glossary.entries.map(({ id, source, translation, category, aliases, status, unitIds, notes }) => ({ id, source, translation, category, aliases, status, unitIds, notes })), issues: store.all('issues', projectId), extensions: project.exchangeExtensions ?? {}, additionalFiles });
        await workerCall('zip', { projectId, sourceDir: directory, filePath });
      } finally { await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'exchange')); }
      return { path: filePath };
    },
    async importPackage({ projectId, filePath }) {
      const project = availableProject(projectId);
      const directory = path.join(project.workspaceDir, 'exchange', `import-${randomUUID()}`);
      let retainedMaterials = false;
      try {
      await workerCall('unzip', { projectId, filePath, outputDir: directory });
      const { manifest, prepared, root, supplementalFiles, taskStage } = await readPackage(directory, { project, units: store.units(projectId) });
      for (const row of prepared) {
        const known = store.revision(projectId, row.unit.id, row.baseline.revision);
        if (!known || known.translation !== row.baseline.translation || known.notes !== row.baseline.notes || known.sourceHash !== row.unit.sourceHash) throw new Error(`导出基础版本校验失败，请重新导出工作包：${row.unit.id}`);
        if (row.returned !== row.baseline.translation) assertFormatSlotsPreserved(row.unit, row.returned);
      }
      const patches = [], conflicts = [];
      const intentKey = row => sha256([manifest.packageId, row.unit.id, row.baseline.revision, taskStage, row.intent, row.returned, row.notes]);
      const appliedIntents = new Set(store.all('imports', projectId).flatMap(record => record.intentReceipts ?? []).map(receipt => receipt.hash));
      const replayed = new Set();
      let unchanged = 0;
      for (const row of prepared) {
        if (appliedIntents.has(intentKey(row))) { replayed.add(row.unit.id); unchanged++; continue; }
        const translation = threeWay(row.baseline.translation, row.unit.translation, row.returned);
        const notes = threeWay(row.baseline.notes, row.unit.notes, row.notes);
        if (translation.conflict || notes.conflict) conflicts.push({ id: row.unit.id, baseline: row.baseline.translation, current: row.unit.translation, returned: row.returned, ...(notes.conflict ? { field: 'notes', baselineNotes: row.baseline.notes, currentNotes: row.unit.notes, returnedNotes: row.notes } : {}) });
        else {
          const state = {};
          if (row.intent === 'pending') {
            const reviewId = `external-question-${manifest.packageId}-${row.unit.id}`;
            state.review = { reviewId, reviewedAt: row.unit.review?.reviewId === reviewId ? row.unit.review.reviewedAt : now(),
              status: 'needs_evidence', issues: [{ unitId: row.unit.id, kind: 'needs_evidence',
                message: notes.value || '回包将此文字标记为待确认，已保留当前文字。', resolved: false }] };
          } else if (row.intent !== 'keep' && taskStage === 'proofreading'
              && translation.value === row.returned && notes.value === row.notes) {
            state.status = 'proofread'; state.review = undefined;
            state.confirmation = { source: 'external', packageId: manifest.packageId, stage: taskStage };
          } else if (translation.changed) {
            state.status = 'translated'; state.confirmation = undefined;
            state.review = row.unit.review?.status === 'needs_evidence' ? row.unit.review : undefined;
          }
          const stateChanged = Object.entries(state).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(row.unit[key]));
          if (translation.changed || notes.changed || stateChanged) patches.push({ row, translation: translation.value, notes: notes.value, state, stateChanged });
          else unchanged++;
        }
      }
      // A task package is one atomic handoff. A conflicting candidate never partially replaces a scene.
      if (conflicts.length) {
        for (const conflict of conflicts) addIssue(projectId, 'merge-conflict', `回包与工程当前文字同时改动：${conflict.id}`, conflict.id);
        return { accepted: 0, unchanged, conflicts };
      }
      const mergedTranslations = new Map(patches.map(patch => [patch.row.unit.id, patch.translation]));
      const synchronized = new Map();
      for (const unit of store.units(projectId)) if (unit.context?.syncGroup) {
        const group = unit.context.syncGroup;
        const translation = mergedTranslations.get(unit.id) ?? unit.translation;
        if (synchronized.has(group) && synchronized.get(group) !== translation) throw new Error(`关联显示字段须使用相同译文：${group}`);
        synchronized.set(group, translation);
      }
      store.transaction(projectId, () => {
        for (const patch of patches) commitUnit(projectId, patch.row.unit,
          { translation: patch.translation, notes: patch.notes,
            ...(patch.notes !== patch.row.unit.notes ? { notesOrigin: 'external' } : {}), ...patch.state }, patch.row.unit.revision, { semanticIntent: patch.stateChanged });
        for (const row of prepared) if (row.intent === 'pending' && !replayed.has(row.unit.id)) addIssue(projectId, 'text-question', row.notes || '回包将此文字标记为待确认，已保留当前文字。', row.unit.id);
        if (replayed.size !== prepared.length) store.put('imports', { id: randomUUID(), packageId: manifest.packageId, accepted: patches.length, importedAt: now(),
          intentReceipts: prepared.filter(row => !replayed.has(row.unit.id)).map(row => ({ unitId: row.unit.id, hash: intentKey(row) })) }, projectId);
        const current = requiredProject(projectId);
        const textChanged = current.nameGlossary && patches.some((patch) => patch.row.unit.translation !== patch.translation);
        store.put('projects', { ...current, ...(textChanged ? { nameGlossary: scanTerminology(store.units(projectId), current.nameGlossary, current.runConfig?.targetLanguage ?? current.targetLanguage) } : {}), exchangeExtensions: manifest.extensions ?? {}, exchangeFiles: supplementalFiles.map((name) => ({ name, path: path.join(root, name), sha256: manifest.files[name].sha256 })), updatedAt: now() });
      });
      retainedMaterials = supplementalFiles.length > 0;
      resolveIssues(projectId, ['merge-conflict']);
      resolveIssues(projectId, ['review-evidence', 'text-question'], patches.filter((patch) => patch.row.intent !== 'pending' && patch.state.confirmation?.stage === 'proofreading').map((patch) => patch.row.unit.id));
      emit(); wake(); return { accepted: patches.length, unchanged, conflicts: [] };
      } finally { if (!retainedMaterials) await discardArtifact(projectId, directory, path.join(project.workspaceDir, 'exchange')); }
    },
  };
}
