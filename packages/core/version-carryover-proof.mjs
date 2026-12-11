import { proofControlSyntaxV1 } from '../exchange/native-text.mjs';
import { fixedTranslationTokens, sha256, templateTokenPattern } from '../exchange/index.mjs';
import { confirmedSourceFact } from '../exchange/source-context.mjs';
import { containsTerm, glossaryConflicts, lockedNameMismatches, matchesLockedNameTranslation, relevantGlossary } from './glossary.mjs';
import { languageContext } from './text-context.mjs';
import { readVoiceMemory, voiceSourceContext } from './voice-memory.mjs';

export const CARRYOVER_RULE_VERSION = 1;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && Boolean(value.trim());
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, canonical(value[key])])) : value;
export const carryoverDigest = value => sha256(canonical(value ?? null));
const select = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const equal = (left, right) => carryoverDigest(left) === carryoverDigest(right);
const byDigest = values => values.map(carryoverDigest).sort();

function locale(value) {
  if (!text(value)) return undefined;
  try {
    const [language] = Intl.getCanonicalLocales(value.trim().replaceAll('_', '-'));
    return /^(?:und|mul|zxx|mis|unknown)(?:-|$)/.test(language) ? undefined : language;
  } catch { return undefined; }
}

export const carryoverLanguage = project => locale(project?.runConfig?.targetLanguage ?? project?.targetLanguage);
export const carryoverSyncGroup = unit => unit?.syncGroup ?? unit?.context?.syncGroup ?? unit?.context?.sync_group;
const sourceContextFor = (project, unit) => voiceSourceContext(unit, readVoiceMemory(project, carryoverLanguage(project)).roleMaps);
const localPositionFields = ['file', 'property', 'field', 'attribute', 'path', 'pointer', 'recordPointer', 'position', 'key',
  'keyColumn', 'sourceColumn', 'targetColumn', 'column', 'ordinal', 'byteStart', 'byteEnd', 'span', 'line', 'offset', 'recordOffset',
  'headerOffset', 'nodePath', 'elementIds', 'elementIndex', 'method', 'methodToken', 'allocationOffset', 'sourceOffsets', 'targets',
  'command', 'carrierHash', 'shapeHash'];

function coordinates(unit, source, fact, locator) {
  const context = unit.context ?? {}, evidence = fact.locator;
  let recordKey = source.recordKey;
  let field = evidence.property ?? evidence.attribute ?? evidence.field;
  if (locator?.kind === 'table') return { recordKey: locator.key, field: [locator.keyColumn, locator.sourceColumn, locator.targetColumn] };
  if (locator?.kind === 'json') {
    // An indexed array or a slice has no stable key in the record reader's JSON proof.
    if (/\/(?:0|[1-9]\d*)(?:\/|$)/u.test(locator.recordPointer) || typeof locator.position !== 'string'
      || context.adaptationLocator?.segment) return undefined;
    return { recordKey: locator.recordPointer, field: locator.position };
  }
  if (fact.basis === 'godot-scene-node') {
    const node = confirmedSourceFact(source, 'nodePath'), control = confirmedSourceFact(source, 'controlType');
    if (!node || !control || !text(evidence.property)) return undefined;
    recordKey = source.nodePath;
  } else if (fact.basis === 'godot-dialogue-record') field ??= 'text';
  else if (fact.basis === 'rpgmaker-event-command' && unit.kind === 'dialogue') field ??= 'message';
  else if (fact.basis === 'unity-native-table' && text(evidence.key)) recordKey = evidence.key;
  if (/^(?:literal|property):\d+$/u.test(recordKey)) return undefined;
  if (!text(recordKey) || !(text(field) || Array.isArray(field) && field.length)) return undefined;
  return { recordKey, field };
}

/** The position key excludes proof hashes and physical offsets, which belong to one extraction. */
export function carryoverPosition(project, unit) {
  if (!project || !unit || !text(unit.legacyId)) return undefined;
  const source = sourceContextFor(project, unit), originFact = confirmedSourceFact(source, 'origin');
  const recordFact = confirmedSourceFact(source, 'recordKey');
  const locatorFact = confirmedSourceFact(source, 'recordLocator');
  if (!originFact || !recordFact || originFact.resourceHash !== recordFact.resourceHash
    || (source.recordLocator || source.facts.recordLocator) && locatorFact?.resourceHash !== originFact.resourceHash) return undefined;
  const locator = locatorFact && source.recordLocator, stable = coordinates(unit, source, recordFact, locator);
  if (!stable) return undefined;
  const identity = { ...source.origin, ...stable };
  const position = { ...identity, legacyId: unit.legacyId, evidenceVersion: source.version, basis: recordFact.basis,
    resourceHash: originFact.resourceHash, effectiveRecordKey: source.recordKey,
    coordinates: { ...select(originFact.locator, localPositionFields), ...select(recordFact.locator, localPositionFields), ...locator },
    proofs: [originFact.proofHash, recordFact.proofHash, ...(locatorFact ? [locatorFact.proofHash] : [])] };
  return { position, locationKey: carryoverDigest(identity) };
}

const roleKeys = { speaker: ['speaker', 'speakerId', 'speaker_key', 'speaker_name', 'actorId', 'actor_id', 'characterId', 'characterIds'],
  addressee: ['addressee', 'addresseeId'] };
const branchFields = ['branchPath', 'choice', 'edges', 'formatBranch'];
const contextFields = ['displayPurpose', 'meaning', 'semanticScope', 'scope', 'constraints', 'condition', 'choices',
  'fragment', 'siteKind', 'protectedControlSyntax', 'nameMentions', 'scene', 'sceneId', 'scene_id', 'mapName', 'eventName',
  'storyBlockRef', 'face', 'speakerBasis', 'speaker_basis', 'speakerState', 'speaker_state'];
const nativeFields = ['blockKey', 'nodePath', 'controlType', 'scriptPath', 'method', ...branchFields, ...Object.keys(roleKeys)];
const roleMapBasis = 'human-role-map-host-readback';
const hasCondition = value => text(value) || typeof value === 'boolean'
  || Array.isArray(value) && value.length > 0 || record(value) && Object.keys(value).length > 0;

function semanticRole(project, source, field, fact) {
  const { namespace, key, label, scope } = source[field];
  if (fact.basis !== roleMapBasis) {
    if (namespace === 'rpgmaker.actor' && (fact.basis !== 'rpgmaker-actor-library'
      || String(fact.locator.actorId) !== key || !hex(fact.locator.actorHash))) return undefined;
    return { namespace, key, label, scope };
  }
  // Record role maps carry a project-local prefix. Both sides must independently verify
  // the same record field and stable reference namespace before that prefix can be omitted.
  try {
    const [type, projectId, carrier, member, authority, ...rest] = JSON.parse(namespace);
    if (type !== 'role-map' || project.id !== projectId || carrier !== source.origin.carrier || member !== source.origin.member
      || rest.length || fact.locator.projectId !== projectId || fact.locator.role !== field
      || fact.locator.confirmation?.kind !== 'human' || !Array.isArray(authority)
      || !['table-key', 'json-key'].includes(authority[0])) return undefined;
    const reference = fact.locator.field?.reference;
    const selector = fact.locator.field?.header ?? fact.locator.field?.pointer?.slice(source.recordLocator?.recordPointer?.length ?? 0);
    if (!reference || !text(selector)) return undefined;
    return { namespace: [type, carrier, member, authority, selector], key, label, scope };
  } catch { return undefined; }
}

function semantics(project, unit, position) {
  const context = unit.context ?? {}, source = sourceContextFor(project, unit), roles = {}, branches = {}, native = {};
  const claimsBranch = [context.branch, context.branchPath, context.branch_path, context.choice, context.choices, context.condition]
    .some(value => value != null && (!Array.isArray(value) || value.length));
  for (const field of nativeFields) {
    const fact = confirmedSourceFact(source, field), role = roleKeys[field];
    const required = role ? (field === 'speaker' && unit.kind === 'dialogue') || role.some(key => context[key] != null)
      : branchFields.includes(field) && claimsBranch && field === 'branchPath';
    if (!fact) {
      if (required || source.facts[field] || Object.hasOwn(source, field)) return undefined;
      continue;
    }
    if (fact.resourceHash !== position.resourceHash || fact.locator.unresolved?.length) return undefined;
    if (role) {
      roles[field] = semanticRole(project, source, field, fact);
      if (!roles[field]) return undefined;
    } else if (branchFields.includes(field)) branches[field] = source[field];
    else native[field] = source[field];
  }
  // Native branch IDs and arms can stay stable after changing the underlying predicate.
  // Godot's conditional flag and RPG Maker's command ordinal cannot bind that predicate.
  if (branches.choice?.conditional === true && !hasCondition(branches.choice.condition)
    || branches.branchPath?.some(branch => branch?.type === 'conditional' && !hasCondition(branch.condition))) return undefined;
  const displayPurpose = { kind: unit.kind, field: position.field, controlType: native.controlType,
    purpose: text(context.displayPurpose) ? context.displayPurpose : undefined };
  const roleSignature = carryoverDigest(roles), branchSignature = carryoverDigest(branches);
  const reading = languageContext(context, { includeSourceContext: false });
  const contextSignature = carryoverDigest([native, select({ ...context, protectedControlSyntax: proofControlSyntaxV1(context) }, contextFields), ...Object.values(roleKeys).map(keys => select(context, keys)),
    select(context, ['branch', 'branchPath', 'branch_path', 'choice']), select(reading, ['reading', 'references', 'evidence'])]);
  return { displayPurpose, roleSignature, branchSignature, contextSignature,
    semanticSignature: carryoverDigest([displayPurpose, roleSignature, branchSignature, contextSignature]),
    localProofs: Object.fromEntries(nativeFields.flatMap(field => confirmedSourceFact(source, field)
      ? [[field, source.facts[field].proofHash]] : [])) };
}

const tokenPattern = /\{\{[^{}]+\}\}/g;
const formatInteger = value => value?.replace(/^(-?)0+(?=[0-9])/, '$1').replace(/^-0$/, '0') ?? null;

function formats(restored, identities) {
  const syntax = /[^{}]+|\{\{|\}\}|\{([0-9]+) *(?:, *(-?[0-9]+) *)?(?::([^{}]*))?\}/gy;
  const slots = new Map();
  while (syntax.lastIndex < restored.length) {
    const match = syntax.exec(restored);
    if (!match) return undefined;
    if (match[1] === undefined) continue;
    const index = formatInteger(match[1]), alignment = formatInteger(match[2]), specifier = match[3] ?? null;
    if (index.length > 7 || (alignment?.replace(/^-/, '').length ?? 0) > 7 || !Object.hasOwn(identities, index)
      || !text(identities[index])) return undefined;
    let end = syntax.lastIndex;
    if (specifier !== null) while (restored[end] === '}') end++;
    const shape = [index, identities[index], alignment, specifier, end - syntax.lastIndex];
    const key = JSON.stringify(shape), slot = slots.get(key) ?? { index, parameter: identities[index], alignment, specifier, closingBraces: shape[4], count: 0 };
    slot.count++;
    slots.set(key, slot);
  }
  if (Object.keys(identities).length !== new Set([...slots.values()].map(slot => slot.index)).size) return undefined;
  return [...slots.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, slot]) => slot);
}

function controlEvidence(project, unit) {
  const context = unit.context ?? {}, native = sourceContextFor(project, unit), template = context.siteKind === 'format-template';
  const pattern = template ? templateTokenPattern : tokenPattern, controls = context.controlBindings ?? unit.controls ?? {};
  const tokens = unit.source.match(pattern) ?? [];
  if (!Array.isArray(unit.tokens) || !equal(unit.tokens, tokens) || !record(controls)
    || unit.controls && context.controlBindings && !equal(unit.controls, context.controlBindings)
    || Object.keys(controls).length !== new Set(tokens).size
    || tokens.some(token => !Object.hasOwn(controls, token) || typeof controls[token] !== 'string' || !controls[token])) return undefined;
  const orderedBindings = tokens.map(token => [token, controls[token]]);
  const restored = unit.source.replace(pattern, token => controls[token]);
  if (!template) {
    if (/\{\d[^{}]*\}|%(?:[+\-0-9.#*]*[a-z]|[1-9]\d*)/iu.test(restored)) return undefined;
    return { orderedBindings, formatSlots: [] };
  }
  const identities = confirmedSourceFact(native, 'recordKey')?.locator.parameterIdentities
    ?? unit.nativeButtonProof?.template?.parameterIdentities;
  if (!record(identities)) return undefined;
  const formatSlots = formats(restored, identities);
  return formatSlots?.length ? { orderedBindings, formatSlots } : undefined;
}

const termsFor = (project, unit) => relevantGlossary(project.nameGlossary, [unit]);
const termDefinition = entry => select(entry, ['id', 'source', 'translation', 'category', 'scope', 'status', 'locked', 'manualLock',
  'lockRevision', 'lockSource', 'approvedAliases', 'aliases', 'revision']);
const lockDefinition = decision => select(decision, ['id', 'entity', 'sense', 'translation', 'scope', 'revision']);
const definitionStamp = definition => ({ kind: definition.category ?? 'semantic-lock', revision: definition.revision,
  locked: Boolean(definition.locked || definition.manualLock || !definition.category), signature: carryoverDigest(definition) });
const stampedDefinitions = definitions => definitions.map(definitionStamp).sort((left, right) => left.signature.localeCompare(right.signature));
const activeSemanticLock = decision => decision.status === 'active' && decision.locked && !decision.equivalence && !decision.equivalenceSuggestion;
const semanticLocks = (project, unit) => (project.semanticPreparation?.decisions ?? [])
  .filter(decision => activeSemanticLock(decision) && decision.scope?.unitIds?.includes(unit.id));
const termDefinitions = (project, unit) => ({ glossary: stampedDefinitions(termsFor(project, unit).map(termDefinition)),
  semanticLocks: stampedDefinitions(semanticLocks(project, unit).map(lockDefinition)) });

export function carryoverIndexBasis(project) {
  const language = carryoverLanguage(project);
  return carryoverDigest([CARRYOVER_RULE_VERSION, project.sourceFingerprint, project.sourceLanguage, language,
    project.nameGlossary?.targetLanguage, byDigest((project.nameGlossary?.entries ?? []).filter(entry => entry.status === 'confirmed').map(termDefinition)),
    byDigest((project.semanticPreparation?.decisions ?? []).filter(activeSemanticLock).map(lockDefinition)),
    readVoiceMemory(project, language).roleMaps]);
}

export function carryoverTargetProof(project, unit) {
  const position = carryoverPosition(project, unit);
  const effectiveTargetLanguage = carryoverLanguage(project);
  if (!position || !effectiveTargetLanguage || !text(unit.source) || !text(unit.kind) || unit.sourceHash !== sha256(unit.source)) return undefined;
  const localLanguage = locale(unit.sourceLanguage ?? unit.context?.sourceLanguage), projectLanguage = locale(project.sourceLanguage);
  const sourceLanguage = localLanguage ?? projectLanguage;
  if (!sourceLanguage || localLanguage && projectLanguage && localLanguage !== projectLanguage) return undefined;
  const semantic = semantics(project, unit, position.position), control = controlEvidence(project, unit);
  if (!semantic || !control) return undefined;
  return { ...position, sourceLanguage, effectiveTargetLanguage, sourceHash: unit.sourceHash, ...semantic, ...control,
    bindingSignature: carryoverDigest(control), termDefinitions: termDefinitions(project, unit) };
}

function confirmationStamp(project, proof, revision, translation) {
  return { revision, targetLanguage: carryoverLanguage(project),
    ...(proof && typeof translation === 'string' ? { ruleVersion: CARRYOVER_RULE_VERSION, translationHash: sha256(translation),
      semanticSignature: carryoverDigest([project.id, project.sourceFingerprint, proof.position, proof.sourceLanguage, proof.sourceHash,
        proof.semanticSignature, proof.bindingSignature, proof.localProofs]) } : {}) };
}

export function carryoverConfirmation(project, unit, { revision, confirmedAt, translation = unit.translation }) {
  return { source: 'human', confirmedAt, carryover: confirmationStamp(project, carryoverTargetProof(project, unit), revision, translation) };
}

/** Only current human confirmation can supply a derived row. The revision copy is also checked. */
export function carryoverSourceRow(project, unit, revisionRow) {
  const confirmation = unit?.confirmation, stamp = confirmation?.carryover;
  if (!project?.prepared || !hex(project.sourceFingerprint) || unit?.status !== 'proofread' || confirmation?.source !== 'human'
    || !Number.isSafeInteger(unit.revision) || unit.revision < 1 || stamp?.revision !== unit.revision
    || stamp.ruleVersion !== CARRYOVER_RULE_VERSION || !text(confirmation.confirmedAt) || !Number.isFinite(Date.parse(confirmation.confirmedAt))
    || unit.review?.status === 'needs_evidence'
    || !text(unit.translation) || unit.translation === unit.source || !revisionRow
    || revisionRow.translation !== unit.translation || revisionRow.notes !== unit.notes || revisionRow.sourceHash !== unit.sourceHash
    || !equal(revisionRow.confirmation, stamp)) return undefined;
  const proof = carryoverTargetProof(project, unit);
  const expected = confirmationStamp(project, proof, unit.revision, unit.translation);
  if (!expected.semanticSignature || !equal(expected, stamp) || unit.translationLanguage
    && locale(unit.translationLanguage) !== expected.targetLanguage) return undefined;
  return { sourceProjectId: project.id, sourceFingerprint: project.sourceFingerprint, sourceUnitId: unit.id,
    ruleVersion: CARRYOVER_RULE_VERSION, revision: unit.revision, legacyId: unit.legacyId, confirmation,
    translationHash: expected.translationHash, ...proof };
}

export function carryoverProofConflict(sourceRow, targetProof) {
  if (!targetProof || sourceRow.locationKey !== targetProof.locationKey || sourceRow.sourceHash !== targetProof.sourceHash
    || sourceRow.sourceLanguage !== targetProof.sourceLanguage || sourceRow.effectiveTargetLanguage !== targetProof.effectiveTargetLanguage
    || sourceRow.semanticSignature !== targetProof.semanticSignature) return 'semantic-mismatch';
  if (sourceRow.bindingSignature !== targetProof.bindingSignature) return 'binding-mismatch';
  return undefined;
}

function translationBindingsMatch(unit, translation, proof) {
  const template = Boolean(proof.formatSlots.length), pattern = template ? templateTokenPattern : tokenPattern;
  const bindings = Object.fromEntries(proof.orderedBindings), tokens = translation.match(pattern) ?? [];
  if (tokens.some(token => !Object.hasOwn(bindings, token))
    || !equal(fixedTranslationTokens(unit, tokens), fixedTranslationTokens(unit))
    || !equal(tokens.toSorted(), (unit.tokens ?? []).toSorted())) return false;
  if (!template) return true;
  const identities = Object.fromEntries(proof.formatSlots.map(({ index, parameter }) => [index, parameter]));
  const restored = translation.replace(pattern, token => bindings[token]);
  return equal(formats(restored, identities), proof.formatSlots);
}

export function carryoverTargetConflict(project, unit, translation, { units = [], validateTextTranslation, hasInFlight = false, proof } = {}) {
  if (!unit || unit.status !== 'pending' || unit.revision !== 0 || unit.translation !== unit.source || (unit.notes ?? '') !== ''
    || unit.locked || unit.manualLock || unit.confirmation || unit.notesOrigin || unit.buttonEquivalence?.detached
    || unit.review?.status === 'needs_evidence') return 'target-edited';
  if (hasInFlight) return 'target-busy';
  proof ??= carryoverTargetProof(project, unit);
  if (!proof) return 'semantic-mismatch';
  const language = proof.effectiveTargetLanguage;
  try {
    if (validateTextTranslation(unit, translation, { submitted: true, targetLanguage: language }) !== translation
      || !translationBindingsMatch(unit, translation, proof)) return 'binding-mismatch';
  } catch { return 'binding-mismatch'; }

  const glossary = project.nameGlossary;
  const candidate = { ...unit, translation, status: 'translated' };
  if (glossaryConflicts(unit, translation, glossary).length) return 'terminology-conflict';
  // Even when normal review cannot align an ambiguous locked name, carryover must fail closed.
  const terms = termsFor(project, unit), applicable = new Set(terms);
  const nameLocks = (glossary?.entries ?? []).filter(entry => entry.status === 'confirmed' && entry.category === 'name'
    && (entry.locked || entry.manualLock) && text(entry.source) && containsTerm(unit.source, entry.source)
    && (entry.scope?.semanticScope === undefined || equal(entry.scope.semanticScope, unit.context?.semanticScope)));
  if (nameLocks.length) {
    const aligned = nameLocks.filter(entry => applicable.has(entry));
    const names = new Set(aligned.map(entry => entry.source.normalize('NFKC')));
    if (locale(glossary.targetLanguage) !== language || nameLocks.some(entry => !names.has(entry.source.normalize('NFKC')))
      || aligned.some(entry => !entry.identityProven || !text(entry.scope?.identity)
        || !matchesLockedNameTranslation(candidate, { identity: entry.scope.identity, canonical: entry.translation,
          approvedAliases: entry.approvedAliases, targetLanguage: language }))
      || lockedNameMismatches([...units.filter(other => other.id !== unit.id), candidate], glossary, glossary.targetLanguage,
        { sourceLanguage: proof.sourceLanguage }).some(mismatch => mismatch.unitId === unit.id)) return 'terminology-conflict';
  }
  if (terms.some(entry => entry.category !== 'name' && (entry.locked || entry.manualLock)
    && (!text(entry.translation) || !containsTerm(translation, entry.translation)))
    || semanticLocks(project, unit).some(decision => !text(decision.translation) || !containsTerm(translation, decision.translation))) {
    return 'terminology-conflict';
  }
  return undefined;
}
