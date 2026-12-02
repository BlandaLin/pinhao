import { proofControlSyntaxV1 } from '../exchange/native-text.mjs';
import { sha256 } from '../exchange/index.mjs';
import { relevantGlossary, containsTerm } from './glossary.mjs';
import { promptContext, glossaryPromptProjection, preparationPromptProjection } from './provider.mjs';
import { legacyPromptContext } from './text-context.mjs';
import { SOURCE_CONTEXT_VERSION } from '../exchange/source-context.mjs';

export const SEMANTIC_VERSION = 'pinhao-semantic-1';
const BUTTON_EQUIVALENCE_VERSION = 'button-equivalence-1';
const GODOT_CANCEL_PROOF_VERSION = 'godot-confirmation-cancel-1';
const clone = value => structuredClone(value);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, stable(value[key])])) : value;
const digest = value => sha256(stable(value ?? null));
const fail = message => { const error = new Error(message); error.code = 'SEMANTIC_CONFLICT'; throw error; };
const nativeProjection = 'semantic-context-3';
const legacyLanguageProjection = 'semantic-context-2';
const projectionFor = unit => unit.context?.sourceContext?.version === SOURCE_CONTEXT_VERSION ? nativeProjection : legacyLanguageProjection;

export function createReadReceipt(unit, { translation = true, notes = translation, projection = projectionFor(unit) } = {}) {
  const value = { id: unit.id, source: unit.source, sourceHash: unit.sourceHash, kind: unit.kind,
    context: projection === 'semantic-context-1' ? legacyPromptContext(unit.context)
      : projection ? promptContext(unit.context, { includeSourceContext: projection === nativeProjection }) : unit.context,
    ...(projection === nativeProjection ? { sourceContext: unit.context?.sourceContext } : {}),
    controls: unit.controls, tokens: unit.tokens, ...(notes ? { notes: unit.notes } : {}),
    ...(translation ? { revision: unit.revision, translation: unit.translation, locked: unit.locked, manualLock: unit.manualLock } : {}) };
  return { kind: 'unit', id: unit.id, translation, notes, ...(projection ? { projection } : {}), hash: digest(value) };
}

const candidateValue = (candidate, notes) => ({ translation: candidate.translation, ...(notes ? { notes: candidate.notes ?? '' } : {}) });
function candidateReadReceipt(unit, candidate) {
  const notes = Boolean(unit.notes);
  return { kind: 'candidate', id: unit.id, revision: unit.revision, locked: Boolean(unit.locked), manualLock: Boolean(unit.manualLock), notes,
    source: createReadReceipt(unit, { translation: false, notes: false }), hash: digest(candidateValue(candidate, notes)) };
}

function queryUnits(units, query) {
  return units.filter(unit => (!query.ids || query.ids.includes(unit.id)) && (!query.kinds || query.kinds.includes(unit.kind))
    && (!query.file || unit.context?.file === query.file)
    && (!query.term || containsTerm(unit.source, query.term))
    && (!query.text || `${unit.source}\n${query.translation ? unit.translation ?? '' : ''}`.includes(query.text)));
}

export function createQueryReceipt(units, query = {}, { projection } = {}) {
  const spec = Object.fromEntries(['text', 'term', 'ids', 'kinds', 'file', 'translation'].filter(key => query[key] !== undefined).map(key => [key, clone(query[key])]));
  const matches = queryUnits(units, spec);
  if (projection === undefined) projection = matches.some(unit => projectionFor(unit) === nativeProjection) ? nativeProjection : legacyLanguageProjection;
  return { kind: 'query', query: spec, ...([legacyLanguageProjection, nativeProjection].includes(projection) ? { projection } : {}),
    results: matches.map(unit => createReadReceipt(unit, { translation: Boolean(spec.translation),
      projection: projection === nativeProjection ? projectionFor(unit) : projection })).sort((a, b) => a.id.localeCompare(b.id)) };
}

/** Share indexes and receipt hashes only within one unchanged project-unit snapshot. */
export function createSemanticContext(units) {
  let byId;
  const hashes = new Map(), queries = new Map();
  const unitById = id => {
    if (!byId) {
      byId = new Map();
      for (const unit of units) byId.set(unit.id, unit);
    }
    return byId.get(id);
  };
  const receiptFresh = receipt => {
    if (receipt.kind === 'unit') {
      const unit = unitById(receipt.id);
      if (!unit) return false;
      const key = JSON.stringify([receipt.id, receipt.translation, receipt.notes, receipt.projection]);
      if (!hashes.has(key)) hashes.set(key, createReadReceipt(unit, { translation: receipt.translation, notes: receipt.notes, projection: receipt.projection ?? null }).hash);
      return hashes.get(key) === receipt.hash;
    }
    if (receipt.kind === 'query') {
      const { purpose, ...queryReceipt } = receipt, key = digest([receipt.query, receipt.projection]);
      if (!queries.has(key)) queries.set(key, digest(createQueryReceipt(units, receipt.query, { projection: receipt.projection ?? 'semantic-context-1' })));
      return queries.get(key) === digest(queryReceipt);
    }
    return false;
  };
  return { units, unitById, receiptFresh };
}

const semanticContext = (units, context) => context?.units === units ? context : createSemanticContext(units);

const applies = (decision, ids) => decision.status === 'active' && decision.scope.unitIds.some(id => ids.has(id));
const decisionStamp = (decision, projection = 'prompt-1') => ({ id: decision.id, revision: decision.revision, unitIds: [...decision.scope.unitIds],
  ...(projection ? { projection } : {}), hash: digest(projection ? preparationPromptProjection([decision])[0] : decision) });
const glossaryKey = entry => digest([entry.id ?? null, entry.source, entry.category ?? null, entry.scope ?? null]);
const scopedGlossary = (glossary, units) => relevantGlossary(Array.isArray(glossary) ? { entries: glossary } : glossary, units);
const scopedGlossaryHash = (glossary, units) => !glossary ? null : digest(glossaryPromptProjection(scopedGlossary(glossary, units)));

const record = value => value && typeof value === 'object' && !Array.isArray(value);
function provenLanguage(value) {
  if (typeof value !== 'string' || !value.trim()) return;
  try {
    const [language] = Intl.getCanonicalLocales(value.trim().replaceAll('_', '-'));
    if (!/^(?:und|mul|zxx|mis|unknown)(?:-|$)/.test(language)) return language;
  } catch { /* An unsupported language identifier is not source evidence. */ }
}

function provenButtonTemplate(context, proof, restored) {
  if (/[\[\]]|%(?:[+\-0-9.#*]*[a-z]|[1-9]\d*)|[$\\][a-z]/iu.test(restored)) return;
  if (context.siteKind !== 'format-template') {
    // A native literal provides no binding evidence for interpolated values.
    if (context.siteKind === undefined && !proof.template && !/[{}]/u.test(restored)) return { type: 'literal' };
    return;
  }
  const { type, parameterIdentities } = proof.template ?? {};
  if (type !== 'format-template' || !record(parameterIdentities)) return;
  const syntax = /[^{}]+|\{\{|\}\}|\{([0-9]{1,7}) *(?:, *-?[0-9]{1,7} *)?(?::[^{}]*)?\}/gy;
  const indices = new Set();
  while (syntax.lastIndex < restored.length) {
    const match = syntax.exec(restored);
    if (!match) return;
    if (match[1] !== undefined) indices.add(String(Number(match[1])));
  }
  if (!indices.size || Object.keys(parameterIdentities).length !== indices.size
    || [...indices].some(index => !Object.hasOwn(parameterIdentities, index)
      || typeof parameterIdentities[index] !== 'string' || !parameterIdentities[index].trim())) return;
  return { type, parameterIdentities };
}

/** A native proof is installed from the verified manifest by the service. */
export function provenButtonEquivalence(unit, { projectId, sourceLanguage, targetLanguage, glossary, preparation } = {}) {
  const context = unit?.context ?? {}, proof = unit?.nativeButtonProof;
  if (!projectId || unit?.kind !== 'ui_text' || !proof || proof.version !== GODOT_CANCEL_PROOF_VERSION
    || proof.controlClass !== 'ConfirmationDialog' || proof.action !== 'cancel' || proof.semanticScope !== 'confirmation-dialog'
    || !record(proof.constraints) || unit.syncGroup || context.syncGroup || context.sync_group
    || unit.shared_value || unit.sharedValue || context.shared_value || context.sharedValue
    || [context.speaker, context.speakerId, context.branch, context.branchPath, context.branch_path, context.choice,
      context.choices, context.condition].some(value => value !== undefined)) return;
  const { file, target } = proof.locator ?? {};
  if (typeof file !== 'string' || !file || target?.render !== 'quoted' || !Number.isSafeInteger(target.start)
    || !Number.isSafeInteger(target.end) || target.start < 0 || target.end <= target.start
    || (context.file !== undefined && context.file !== file)
    || (context.property !== undefined && context.property !== 'cancel_button_text')) return;
  const nativeLanguage = provenLanguage(proof.sourceLanguage), projectLanguage = provenLanguage(sourceLanguage);
  const sourceLocale = nativeLanguage ?? projectLanguage, targetLocale = typeof targetLanguage === 'string' && targetLanguage.trim();
  if (!sourceLocale || !targetLocale || (nativeLanguage && projectLanguage && nativeLanguage !== projectLanguage)
    || typeof unit.source !== 'string' || !unit.source.trim() || unit.sourceHash !== sha256(unit.source)) return;
  const bindings = context.controlBindings ?? unit.controls ?? {};
  const controls = unit.source.match(/\{\{[^{}]+\}\}/g) ?? [];
  if (!Array.isArray(unit.tokens) || !record(bindings) || digest(controls) !== digest(unit.tokens)
    || Object.keys(bindings).length !== new Set(controls).size
    || controls.some(token => !Object.hasOwn(bindings, token) || typeof bindings[token] !== 'string' || !bindings[token])) return;
  const restored = unit.source.replace(/\{\{[^{}]+\}\}/g, token => bindings[token]);
  const template = provenButtonTemplate(context, proof, restored);
  if (!template) return;
  const terms = scopedGlossary(glossary, [unit]).map(({ id, source, translation, category, scope, revision, locked, manualLock, aliases }) =>
    digest({ id, source, translation, category, scope, revision, locked, manualLock, aliases })).sort();
  const lockedDecisions = (preparation?.decisions ?? []).filter(decision => decision.locked && !decision.equivalence
    && !decision.equivalenceSuggestion && decision.status === 'active' && decision.scope.unitIds.includes(unit.id))
    .map(({ id, revision, entity, sense, translation, scope }) => digest({ id, revision, entity, sense, translation, scope })).sort();
  const groupKey = digest({
    version: BUTTON_EQUIVALENCE_VERSION, evidenceVersion: proof.version, projectId, source: unit.source, sourceLanguage: sourceLocale,
    targetLanguage: targetLocale, controlClass: proof.controlClass, action: proof.action, semanticScope: proof.semanticScope,
    controls: controls.map(token => [token, bindings[token]]), template, terms, lockedDecisions,
    constraints: { native: proof.constraints, semanticScope: context.semanticScope, scope: context.scope, meaning: context.meaning,
      constraints: context.constraints, fragment: context.fragment, protectedControlSyntax: proofControlSyntaxV1(context) },
  });
  return { groupKey, ruleVersion: BUTTON_EQUIVALENCE_VERSION, evidenceVersion: proof.version,
    locator: clone(proof.locator), sourceHash: unit.sourceHash, sourceLanguage: sourceLocale, targetLanguage: targetLocale };
}

export const buttonReuseInput = unit => ({ id: unit.id, sourceHash: unit.sourceHash, revision: unit.revision,
  translationHash: digest(unit.translation), notesHash: digest(unit.notes) });

export function buttonReuseInputMatches(unit, input) {
  return Boolean(input && unit?.status === 'pending' && !unit.locked && !unit.manualLock && !unit.confirmation && !unit.buttonEquivalence?.detached
    && unit.review?.status !== 'needs_evidence'
    && digest(buttonReuseInput(unit)) === digest(input));
}

function voiceCardsForTargets(cards, ids) {
  const eligible = new Set(ids);
  return cards.flatMap(({ id, revision, evidenceHash, targetIds }) => {
    const applicable = targetIds.filter(id => eligible.has(id));
    return applicable.length ? [{ id, revision, evidenceHash, targetIds: applicable }] : [];
  });
}

export function createVoiceBinding(targetIds, cards = [], plan) {
  return { targetIds: [...targetIds], cards: voiceCardsForTargets(cards, targetIds), ...(plan === undefined ? {} : { plan: clone(plan) }) };
}

/** Replay selection against the original batch and compare only the owned targets. */
export function voiceBindingFresh(binding, selectVoice, eligibleIds = binding?.targetIds ?? []) {
  if (!binding || !eligibleIds.length) return true;
  const recorded = voiceCardsForTargets(binding.cards, eligibleIds);
  const current = selectVoice?.(binding.targetIds, binding.plan) ?? [];
  return digest(recorded) === digest(voiceCardsForTargets(current, eligibleIds));
}

export function createDependencySnapshot({ units = [], referenceUnits = [], glossary, preparation, receipts = [], promptVersion, targetLanguage, modelMaterial, candidateRecords = [], voiceBinding }) {
  const ids = new Set([...units, ...referenceUnits].map(unit => unit.id));
  const candidateById = new Map(candidateRecords.map(candidate => [candidate.id, candidate]));
  const reads = [...units.map(unit => ({ ...createReadReceipt(unit), purpose: 'target' })), ...referenceUnits.map(unit => {
    const candidate = candidateById.get(unit.id);
    const receipt = candidate && candidate.translation === unit.translation && (!unit.notes || unit.notes === candidate.notes)
      ? candidateReadReceipt(unit, candidate) : createReadReceipt(unit, { translation: typeof unit.translation === 'string' && unit.translation !== unit.source, notes: Boolean(unit.notes) });
    return { ...receipt, purpose: 'reference' };
  }),
  ...receipts.map(receipt => ({ ...receipt, purpose: 'evidence' }))];
  const unique = [...new Map(reads.map(receipt => [digest(receipt), receipt])).values()];
  return { version: SEMANTIC_VERSION, promptVersion, targetLanguage, targetIds: units.map(unit => unit.id), glossaryUnitIds: [...ids], receipts: unique,
    glossaryHash: modelMaterial ? digest(modelMaterial.glossary ?? []) : scopedGlossaryHash(glossary, [...units, ...referenceUnits]),
    ...(modelMaterial ? { glossarySelection: (modelMaterial.glossary ?? []).map(glossaryKey) } : {}),
    ...(voiceBinding ? { voice: voiceBinding } : {}),
    decisions: (modelMaterial?.preparation ?? (preparation?.decisions ?? []).filter(decision => applies(decision, ids))).map(decision => decisionStamp(decision)) };
}

export function dependencyHash(snapshot) {
  if (!snapshot?.voice) return digest(snapshot);
  // Replay coordinates help reselect the cards. Only the material sent to the model affects its hash.
  const { voice, ...base } = snapshot;
  return digest(voice.cards.length ? { ...base, voice: voice.cards } : base);
}

/** Drop only targets rejected by CAS; explicit evidence and reference reads stay bound. */
export function retainDependencySnapshot(snapshot, eligibleIds, initialTargetIds = snapshot?.targetIds ?? []) {
  if (!snapshot) return snapshot;
  const eligible = new Set(eligibleIds), initial = new Set(initialTargetIds), next = clone(snapshot);
  next.receipts = next.receipts.filter(receipt => !(receipt.kind === 'unit' && (receipt.purpose === 'target' || (!receipt.purpose && initial.has(receipt.id))) && !eligible.has(receipt.id)));
  next.targetIds = snapshot.targetIds.filter(id => eligible.has(id));
  if (next.voice) next.voice.cards = voiceCardsForTargets(next.voice.cards, next.targetIds);
  const ids = new Set(next.receipts.filter(receipt => receipt.kind === 'unit' || receipt.kind === 'candidate').map(receipt => receipt.id));
  next.decisions = next.decisions.filter(stamp => !stamp.unitIds || stamp.unitIds.some(id => ids.has(id))
    || !stamp.unitIds.some(id => initial.has(id)));
  return next;
}

export function dependenciesFresh(snapshot, { units = [], context, glossary, preparation, promptVersion, targetLanguage, candidateRecords = [], selectVoice } = {}) {
  if (!snapshot || snapshot.version !== SEMANTIC_VERSION) return false;
  if (promptVersion !== undefined && snapshot.promptVersion !== promptVersion) return false;
  if (targetLanguage !== undefined && snapshot.targetLanguage !== targetLanguage) return false;
  if ((snapshot.voice || selectVoice)
    && !voiceBindingFresh(snapshot.voice ?? createVoiceBinding(snapshot.targetIds), selectVoice, snapshot.targetIds)) return false;
  const current = semanticContext(units, context);
  const scopedIds = new Set(snapshot.glossaryUnitIds);
  const byGlossaryKey = snapshot.glossarySelection ? new Map((glossary?.entries ?? glossary ?? []).map(entry => [glossaryKey(entry), entry])) : undefined;
  const glossaryHash = snapshot.glossarySelection ? digest(glossaryPromptProjection(snapshot.glossarySelection.map(key => byGlossaryKey.get(key)).filter(Boolean)))
    : glossary ? scopedGlossaryHash(glossary, [...scopedIds].map(current.unitById).filter(Boolean)) : null;
  const candidates = new Map(candidateRecords.map(candidate => [candidate.id, candidate]));
  const receiptFresh = receipt => {
    if (receipt.kind !== 'candidate') return current.receiptFresh(receipt);
    const unit = current.unitById(receipt.id), candidate = candidates.get(receipt.id);
    return Boolean(unit && candidate && unit.revision === receipt.revision && Boolean(unit.locked) === receipt.locked && Boolean(unit.manualLock) === receipt.manualLock
      && current.receiptFresh(receipt.source) && digest(candidateValue(candidate, receipt.notes)) === receipt.hash);
  };
  if (snapshot.glossaryHash !== glossaryHash || !snapshot.receipts.every(receiptFresh)) return false;
  const ids = new Set(snapshot.receipts.filter(receipt => (receipt.kind === 'unit' || receipt.kind === 'candidate')
    && (!snapshot.glossarySelection || receipt.purpose !== 'evidence')).map(receipt => receipt.id));
  // A decision can be printed for a preview row even when its plain text was fitted out.
  const selected = new Map(snapshot.decisions.map(stamp => [stamp.id, stamp]));
  const currentDecisions = (preparation?.decisions ?? []).filter(decision => selected.has(decision.id) || applies(decision, ids))
    .map(decision => decisionStamp(decision, selected.get(decision.id)?.projection));
  if (digest(currentDecisions) !== digest(snapshot.decisions)) return false;
  for (const stamp of snapshot.decisions) {
    const decision = (preparation?.decisions ?? []).find(decision => decision.id === stamp.id);
    if (!decision || decision.status !== 'active' || digest(decisionStamp(decision, stamp.projection ?? null)) !== digest(stamp)
      || !decision.receipts.every(receiptFresh)) return false;
  }
  return true;
}

export function createSemanticState(previous) {
  if (previous && previous.version !== SEMANTIC_VERSION) fail('语义资料版本已更新，请重新确认相关决定。');
  return previous ? clone(previous) : { version: SEMANTIC_VERSION, revision: 0, decisions: [], history: [] };
}

export function freshSemanticPreparation(state, { units, context }) {
  const next = createSemanticState(state);
  const receiptFresh = semanticContext(units, context).receiptFresh;
  next.decisions = next.decisions.filter(decision => decision.status === 'active' && decision.receipts.every(receiptFresh));
  return next;
}

export function publishSemanticDecisions(state, decisions, { units, context, receipts = [], actor = 'agent', projectId, sourceLanguage, targetLanguage, glossary }) {
  const next = createSemanticState(state), current = semanticContext(units, context);
  const receiptFresh = current.receiptFresh;
  if (!Array.isArray(decisions)) fail('语义决定需要完整列表。');
  const ids = new Set();
  for (const raw of decisions) {
    if (!raw || typeof raw.id !== 'string' || !raw.id || ids.has(raw.id)) fail('语义决定 ID 需要唯一且完整。');
    ids.add(raw.id);
    const previous = next.decisions.find(decision => decision.id === raw.id);
    if (previous?.locked && actor !== 'manual') fail('此项语义决定已由用户锁定。');
    if ((raw.expectedRevision ?? 0) !== (previous?.revision ?? 0)) fail('语义决定已有更新，请使用最新证据。');
    const scope = raw.scope;
    if (!scope || !Array.isArray(scope.unitIds) || !scope.unitIds.length || scope.unitIds.some(id => !current.unitById(id))) fail('语义决定需要准确的适用文字 ID。');
    if (scope.unitIds.some(id => !receipts.some(receipt => receipt.kind === 'unit' && receipt.id === id))) fail('语义决定的适用文字需要已读证据。');
    if (typeof raw.entity !== 'string' || !raw.entity.trim() || typeof raw.sense !== 'string' || !raw.sense.trim()) fail('语义决定需要明确对象和义项。');
    if (!Array.isArray(raw.evidenceIds) || !raw.evidenceIds.length) fail('语义决定需要已读证据。');
    const evidenceReceipts = raw.evidenceIds.map(id => receipts.find(receipt => receipt.kind === 'unit' && receipt.id === id));
    if (evidenceReceipts.some(receipt => !receipt) || !receipts.every(receiptFresh)) fail('语义证据已变化，请重新读取。');
    if (raw.equivalence && (typeof raw.equivalence.fromUnitId !== 'string' || !scope.unitIds.includes(raw.equivalence.fromUnitId)
      || !Array.isArray(raw.equivalence.toUnitIds) || raw.equivalence.toUnitIds.some(id => !scope.unitIds.includes(id)))) fail('译文复用需要完整的来源与目标范围。');
    let equivalence;
    if (raw.equivalence?.toUnitIds.length) {
      const { fromUnitId, toUnitIds } = raw.equivalence;
      const options = { projectId, sourceLanguage, targetLanguage, glossary, preparation: next };
      const source = provenButtonEquivalence(current.unitById(fromUnitId), options);
      const targets = toUnitIds.map(id => provenButtonEquivalence(current.unitById(id), options));
      if (source && targets.every(target => target?.groupKey === source.groupKey && target.locator.file !== source.locator.file)
        && new Set(targets.map(target => digest(target.locator))).size === targets.length) {
        equivalence = { fromUnitId, toUnitIds: [...toUnitIds], groupKey: source.groupKey };
      }
    }
    const decision = { id: raw.id, entity: raw.entity, sense: raw.sense, scope: clone(scope), translation: raw.translation,
      evidenceIds: [...new Set(raw.evidenceIds)], receipts: clone(receipts), revision: (previous?.revision ?? 0) + 1,
      status: raw.status === 'revoked' ? 'revoked' : 'active', actor, locked: actor === 'manual' && Boolean(raw.locked),
      ...(equivalence ? { equivalence, reuseInputs: equivalence.toUnitIds.map(id => buttonReuseInput(current.unitById(id))) }
        : raw.equivalence ? { equivalenceSuggestion: clone(raw.equivalence) } : {}) };
    if (previous) next.history.push(clone(previous));
    next.decisions = [...next.decisions.filter(item => item.id !== decision.id), decision];
  }
  if (decisions.length) next.revision++;
  return next;
}
