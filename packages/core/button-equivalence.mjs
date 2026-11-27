import { sha256 } from '../exchange/index.mjs';
import { glossaryConflicts } from './glossary.mjs';
import { normalizeFragmentTranslation } from './provider.mjs';
import { reconcileCandidates } from './result-acceptance.mjs';
import { isAutomationProtected } from './review-contract.mjs';
import { buttonReuseInput, buttonReuseInputMatches, freshSemanticPreparation, provenButtonEquivalence } from './semantic-state.mjs';
import { createRunScope } from './unit-grouping.mjs';

export function sameButtonProof(left, right) {
  return Boolean(left && right && left.groupKey === right.groupKey && left.evidenceVersion === right.evidenceVersion
    && left.sourceHash === right.sourceHash && sha256(left.locator) === sha256(right.locator));
}

export function createButtonEquivalence({ store, getSettings, requiredProject, textSnapshot, commitUnit, pendingTranslation, validateTextTranslation }) {
  const buttonOptions = project => ({ projectId: project.id, sourceLanguage: project.sourceLanguage,
    targetLanguage: project.runConfig?.targetLanguage ?? project.targetLanguage ?? getSettings().targetLanguage,
    glossary: project.nameGlossary, runId: project.runConfig?.runId, inScope: createRunScope(project.runConfig?.scopeUnitIds),
    preparation: project.semanticPreparation?.decisions.some(decision => decision.locked)
      ? freshSemanticPreparation(project.semanticPreparation, textSnapshot(project.id)) : undefined });
  function translationOwners(projectId, targetLanguage, tasks = store.tasks(projectId, { statuses: ['queued', 'running', 'paused'] })) {
    const owners = new Set();
    for (const task of tasks) {
      if (task.role !== 'translation' || task.kind || task.targetLanguage !== targetLanguage) continue;
      for (const input of task.input) {
        const current = store.unit(projectId, input.id);
        if (current?.status === 'pending' && current.revision === input.revision && current.sourceHash === input.sourceHash) owners.add(input.id);
      }
    }
    return owners;
  }
  const buttonReuseReleased = (unit, options) => options.runId && unit?.buttonReuseFallback === options.runId;
  function releaseButtonTarget(projectId, unit, options, owners) {
    if (options.runId && unit && pendingTranslation(unit) && options.inScope(unit) && !owners.has(unit.id) && !buttonReuseReleased(unit, options)) {
      store.putUnit(projectId, { ...unit, buttonReuseFallback: options.runId });
    }
  }
  function freshButtonTarget(unit, input, sourceProof, options, owners) {
    const { proof: expectedProof, ...baseline } = input;
    if (isAutomationProtected(unit) || owners.has(input.id) || !options.inScope(input) || buttonReuseReleased(unit, options) || !buttonReuseInputMatches(unit, baseline)) return;
    const proof = provenButtonEquivalence(unit, options);
    if (sameButtonProof(proof, expectedProof) && proof.groupKey === sourceProof.groupKey && proof.locator.file !== sourceProof.locator.file) return proof;
  }
  function refreshButtonReservations(task, pending) {
    if (!task.buttonReuse) return task;
    const { projectId } = task, options = buttonOptions(requiredProject(projectId));
    const buttonReuse = { ...task.buttonReuse };
    store.transaction(projectId, () => {
      const owners = translationOwners(projectId, options.targetLanguage);
      for (const input of pending) {
        const reservation = buttonReuse[input.id];
        if (!reservation) continue;
        const current = store.unit(projectId, input.id);
        const proof = provenButtonEquivalence(current, options);
        const eligible = sameButtonProof(proof, reservation.proof) && buttonReuseInputMatches(current, buttonReuseInput(input));
        const targets = reservation.targets.filter(target => {
          const unit = store.unit(projectId, target.id);
          if (eligible && freshButtonTarget(unit, target, proof, options, owners)) return true;
          releaseButtonTarget(projectId, unit, options, owners);
          return false;
        });
        if (eligible) buttonReuse[input.id] = { ...reservation, targets };
        else delete buttonReuse[input.id];
      }
    });
    return { ...task, buttonReuse };
  }
  const buttonTarget = (unit, proof) => ({ ...buttonReuseInput(unit), proof });
  function frozenButtonResult(projectId, unit, options) {
    const membership = unit.buttonEquivalence, receipt = membership?.sourceResult;
    if (!receipt || receipt.unitId !== unit.id || membership.invalidated || !['translated', 'proofread'].includes(unit.status)) return;
    const proof = provenButtonEquivalence(unit, options);
    if (!sameButtonProof(proof, receipt)) return;
    const revision = store.revision(projectId, receipt.unitId, receipt.revision);
    if (!revision || revision.sourceHash !== receipt.sourceHash || sha256(revision.translation) !== receipt.translationHash
        || sha256(revision.notes) !== receipt.notesHash || glossaryConflicts(unit, revision.translation, options.glossary).length) return;
    return { receipt, revision };
  }
  // The caller holds the project transaction. Each destination has its own compare-and-write
  // baseline and receives the source revision receipt even when that source is later edited.
  function distributeButtonResult(projectId, source, inputs, options, owners) {
    let committed = 0;
    for (const input of inputs) {
      const target = store.unit(projectId, input.id);
      const proof = freshButtonTarget(target, input, source.receipt, options, owners);
      if (!proof) { releaseButtonTarget(projectId, target, options, owners); continue; }
      const candidate = { id: target.id, translation: source.revision.translation };
      const candidates = new Map([[target.id, candidate]]);
      if (!reconcileCandidates({ units: [target], candidates, normalize: normalizeFragmentTranslation,
        validate: (unit, translation) => validateTextTranslation(unit, translation, { submitted: true, targetLanguage: options.targetLanguage }),
      }).accepted.length || glossaryConflicts(target, candidate.translation, options.glossary).length) {
        releaseButtonTarget(projectId, target, options, owners); continue;
      }
      commitUnit(projectId, target, { translation: candidate.translation, notes: target.notes, status: 'translated', skipRole: undefined,
        buttonReuseFallback: undefined,
        buttonEquivalence: { ...proof, representativeId: source.receipt.unitId, sourceResult: source.receipt },
      }, input.revision, { semanticIntent: true });
      committed++;
    }
    return committed;
  }
  function planButtonReuse(project, units, selected, tasks) {
    const options = buttonOptions(project), reservations = new Map(), held = new Set(), groups = new Map();
    for (const unit of selected) {
      const proof = provenButtonEquivalence(unit, options);
      if (!proof || buttonReuseReleased(unit, options) || !buttonReuseInputMatches(unit, buttonReuseInput(unit))) continue;
      const group = groups.get(proof.groupKey) ?? [];
      group.push(buttonTarget(unit, proof)); groups.set(proof.groupKey, group);
    }
    if (!groups.size) return { reservations, held, reused: 0 };
    const owners = translationOwners(project.id, options.targetLanguage, tasks), sources = new Map();
    for (const unit of units) {
      if (!groups.has(unit.buttonEquivalence?.groupKey)) continue;
      const source = frozenButtonResult(project.id, unit, options);
      if (!source) continue;
      const group = sources.get(source.receipt.groupKey) ?? [];
      group.push(source); sources.set(source.receipt.groupKey, group);
    }
    const distribution = new Map();
    for (const [key, group] of groups) {
      const available = group.filter(input => {
        const source = !owners.has(input.id) && sources.get(key)?.find(({ receipt }) => receipt.locator.file !== input.proof.locator.file);
        if (!source) return true;
        const targets = distribution.get(source) ?? [];
        targets.push(input); distribution.set(source, targets);
        return false;
      });
      const representative = available.find(input => owners.has(input.id)) ?? available[0];
      for (const input of available) reservations.set(input.id, { proof: input.proof, targets: [] });
      for (const target of available) {
        if (target === representative || owners.has(target.id) || target.proof.locator.file === representative.proof.locator.file) continue;
        reservations.get(representative.id).targets.push(target); held.add(target.id);
      }
    }
    const reused = distribution.size ? store.transaction(project.id, () => {
      const currentOptions = buttonOptions(requiredProject(project.id));
      const currentOwners = translationOwners(project.id, currentOptions.targetLanguage);
      let committed = 0;
      for (const [source, targets] of distribution) {
        const representative = store.unit(project.id, source.receipt.unitId);
        const current = representative && frozenButtonResult(project.id, representative, currentOptions);
        if (current) committed += distributeButtonResult(project.id, current, targets, currentOptions, currentOwners);
      }
      return committed;
    }) : 0;
    return { reservations, held, reused };
  }

  // The caller checks the reservation and matches the current row to the accepted unit snapshot in the same transaction.
  function acceptedButtonResult(unit, record, notes, reservation, options) {
    if (!record.terminalValidated || !record.requestId) return;
    const proof = provenButtonEquivalence(unit, options);
    if (!sameButtonProof(proof, reservation.proof)
        || glossaryConflicts({ ...unit, termChoices: record.termChoices ?? unit.termChoices }, record.translation, options.glossary).length) return;
    return { ...proof, unitId: unit.id, revision: unit.revision + 1, requestId: record.requestId,
      translationHash: sha256(record.translation), notesHash: sha256(notes) };
  }

  return { buttonOptions, translationOwners, releaseButtonTarget, refreshButtonReservations, distributeButtonResult, planButtonReuse, acceptedButtonResult };
}
