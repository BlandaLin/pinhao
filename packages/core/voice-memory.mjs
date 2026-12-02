// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { confirmedSourceFact, sourceBoundary } from '../exchange/source-context.mjs';

const VERSION = 1;
const AUTO_ACTOR = 'host:accepted-wording';
const ACTIVE = new Set(['confirmed', 'locked']);
const FACETS = {
  role: new Set(['self-reference', 'perspective']),
  relationship: new Set(['address', 'relationship']),
  voice: new Set(['register', 'verbal-tic', 'tone', 'wording']),
};
const TRANSLATED_FACETS = new Set(['self-reference', 'address', 'verbal-tic', 'wording']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hashText = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => hashText(JSON.stringify(canonical(value)));
const asList = value => Array.isArray(value) ? value : [];
const currentLanguage = project => project.runConfig?.targetLanguage ?? project.targetLanguage;
const fail = message => { throw Object.assign(new Error(message), { code: 'VOICE_MEMORY_CONFLICT' }); };

/** The stored revision is shared across language partitions for optimistic writes. */
export function readVoiceMemory(project, targetLanguage = currentLanguage(project)) {
  const ledger = project.voiceMemory;
  const partition = key => ledger?.version === VERSION && Object.hasOwn(ledger[key] ?? {}, targetLanguage)
    ? asList(ledger[key][targetLanguage]) : [];
  return { version: VERSION, revision: ledger?.version === VERSION ? ledger.revision : 0,
    cards: partition('cards'), history: partition('history'), roleMaps: partition('roleMaps') };
}

function storePartition(project, language, partition) {
  const before = project.voiceMemory?.version === VERSION ? project.voiceMemory : {};
  return { version: VERSION, revision: partition.revision,
    cards: { ...before.cards, [language]: partition.cards },
    history: { ...before.history, [language]: partition.history },
    roleMaps: { ...before.roleMaps, [language]: partition.roleMaps } };
}

export function recordVoiceMap(roleMaps, unit) {
  const origin = unit?.context?.sourceContext?.origin;
  return origin && roleMaps.find(map => map.carrier === origin.carrier && map.member === origin.member);
}

export function voiceSourceContext(unit, roleMaps = []) {
  const source = unit?.voiceSourceContext ?? unit?.context?.sourceContext;
  const records = recordVoiceMap(roleMaps, unit)?.records;
  const record = records && Object.hasOwn(records, unit.id) && records[unit.id];
  return record && record.sourceHash === unit?.sourceHash && record.locatorProof === source?.facts?.recordLocator?.proofHash
    ? record.context : source;
}

function sourceRoles(unit, roleMaps) {
  const source = voiceSourceContext(unit, roleMaps);
  const origin = confirmedSourceFact(source, 'origin');
  if (!origin) return;
  // Archive recipes have generic display kinds. A host-confirmed role and record locator establish dialogue there.
  const hostRecord = origin.basis === 'host-record-resource';
  if (hostRecord && !confirmedSourceFact(source, 'recordLocator')) return;
  if (unit.kind !== 'dialogue' && !hostRecord) return;
  if (hostRecord && !['table-display', 'text', 'dialogue'].includes(unit.kind)) return;
  const boundary = sourceBoundary({ id: unit.id, context: { sourceContext: source } });
  const { carrierHash: _resourceVersion, ...scopeLocation } = boundary.location;
  boundary.blockKey = JSON.stringify(scopeLocation);
  const location = { engine: source.origin.engine, carrier: source.origin.carrier, member: source.origin.member,
    objectKey: source.origin.objectKey };
  const roles = {};
  for (const slot of ['speaker', 'addressee']) {
    const proof = confirmedSourceFact(source, slot);
    if (!proof || proof.resourceHash !== origin.resourceHash
      || (hostRecord && proof.basis !== 'human-role-map-host-readback')) continue;
    const { namespace, key, label, scope } = source[slot];
    if (hostRecord && proof.locator.role !== slot) continue;
    const authority = scope === 'project' && namespace === 'rpgmaker.actor' && proof.basis === 'rpgmaker-actor-library'
      && Number.isSafeInteger(proof.locator.actorId) && String(proof.locator.actorId) === key && hex(proof.locator.actorHash);
    const subject = { namespace, key, label, scope: authority ? 'project' : scope === 'block' && boundary.location.blockKey ? 'block'
      : scope === 'resource' ? 'resource' : 'record' };
    if (subject.scope !== 'project') subject.scopeKey = subject.scope === 'resource' ? digest(location)
      : subject.scope === 'block' ? boundary.blockKey : unit.id;
    const locator = { slot, basis: proof.basis, location, source: proof.locator, resourceHash: proof.resourceHash,
      originProofHash: origin.proofHash, proofHash: proof.proofHash };
    roles[slot] = { subject, locator, proofHash: digest(locator) };
  }
  if (roles.speaker) return { roles, boundary };
}

function identityFor(unit, slot, base, roleMaps) {
  const binding = base.roles[slot];
  if (!binding || binding.subject.scope === 'project') return binding;
  const mappings = roleMaps.filter(map => map.bindings?.some(entry => entry.unitId === unit.id && entry.slot === slot
    && entry.identityProofHash === binding.proofHash));
  if (mappings.length !== 1) return binding;
  const { id } = mappings[0];
  return { subject: { namespace: 'human-role-map', key: id, label: binding.subject.label, scope: 'project' },
    locator: { ...binding.locator, roleMapId: id }, proofHash: digest([binding.proofHash, id]) };
}

function makeContext(project, language, options, roleMaps) {
  const units = options.unitById ? undefined : new Map(asList(options.units).map(unit => [unit.id, unit]));
  const byId = options.unitById ?? (id => units.get(id));
  const materials = new WeakMap();
  const materialFor = unit => {
    if (!unit) return;
    if (materials.has(unit)) return materials.get(unit);
    const base = sourceRoles(unit, roleMaps);
    if (!base) return;
    const value = { ...base, speaker: identityFor(unit, 'speaker', base, roleMaps),
      addressee: identityFor(unit, 'addressee', base, roleMaps) };
    materials.set(unit, value);
    return value;
  };
  const sameEvidenceRevision = (unit, revision) => {
    const span = options.unchangedRevisionSpans?.get(unit.id);
    if (span?.last === unit.revision) return Number.isSafeInteger(revision) && revision >= span.first && revision < span.last;
    return options.sameEvidenceRevision?.(unit, revision);
  };
  return { project, language, byId, materialFor, verifyEvidence: options.verifyEvidence, sameEvidenceRevision };
}

const identityKey = ({ namespace, key, scope, scopeKey }) => [namespace, key, scope, scopeKey ?? null];
const sameIdentity = (a, b) => Boolean(a && b && a.namespace === b.namespace && a.key === b.key
  && a.scope === b.scope && a.scopeKey === b.scopeKey);
const cardKey = (projectId, language, card) => `voice-${digest([projectId, language, card.kind, identityKey(card.subject),
  card.object ? identityKey(card.object) : null, card.facet, card.scope])}`;

function scopeFor(type, unit, bindings, hasObject) {
  const { speaker, addressee, boundary } = bindings;
  if (!type) type = boundary.branchKnown && boundary.location.blockKey ? 'block' : 'record';
  if (type === 'record') return { type, unitId: unit.id, blockKey: boundary.blockKey,
    ...(boundary.branchKnown ? { branchKey: boundary.branchKey } : {}) };
  if (type === 'block' && boundary.branchKnown && boundary.location.blockKey) {
    return { type, blockKey: boundary.blockKey, branchKey: boundary.branchKey };
  }
  if (type === 'project' && speaker.subject.scope === 'project' && (!hasObject || addressee?.subject.scope === 'project')
    && boundary.branchKnown && boundary.branchKey === '[]') return { type, branchKey: '[]' };
}

function appliesTo(card, unit, bindings) {
  if (!bindings || !sameIdentity(card.subject, bindings.speaker.subject) || card.object && (!bindings.boundary.branchKnown
    || !sameIdentity(card.object, bindings.addressee?.subject))) return false;
  return digest(card.scope) === digest(scopeFor(card.scope.type, unit, bindings, Boolean(card.object)) ?? null);
}

function spansOverlap(left, right) {
  if (left.branchKey !== right.branchKey) return false;
  if (left.type === 'project' || right.type === 'project') return true;
  if (left.type === 'block' && right.type === 'block') return left.blockKey === right.blockKey;
  if (left.type === 'record' && right.type === 'record') return left.unitId === right.unitId;
  const block = left.type === 'block' ? left : right;
  const one = left.type === 'record' ? left : right;
  return block.blockKey === one.blockKey;
}

function controlsRestored(unit, value) {
  const bindings = unit.context?.controlBindings ?? unit.controls ?? {};
  return typeof value === 'string' && value.replace(/\{\{[^{}]+\}\}/gu, token =>
    unit.tokens?.includes(token) && typeof bindings[token] === 'string' ? bindings[token] : token);
}

function exactSpan(value, start, end) {
  if (typeof value === 'string' && Number.isSafeInteger(start) && Number.isSafeInteger(end)
    && start >= 0 && end > start && end <= value.length
    && !/^[\udc00-\udfff]|[\ud800-\udbff]$/u.test(value.slice(start, end))) return value.slice(start, end);
}

const acceptedText = (context, unit) => ['translated', 'proofread'].includes(unit.status)
  && (unit.translationLanguage ?? currentLanguage(context.project) ?? context.language) === context.language
  ? controlsRestored(unit, unit.translation) : undefined;

function evidenceFor(card, input, context) {
  const unit = context.byId(input.unitId);
  const material = context.materialFor(unit);
  if (!material || !appliesTo(card, unit, material) || !Number.isSafeInteger(unit.revision) || unit.revision < 0
    || input.expectedUnitRevision !== undefined && input.expectedUnitRevision !== unit.revision
    || typeof unit.source !== 'string' || hashText(unit.source) !== unit.sourceHash) return;
  const { start, end, translationStart, translationEnd } = input;
  const sourceText = controlsRestored(unit, unit.source), source = exactSpan(sourceText, start, end);
  if (!nonempty(source)) return;
  const { speaker, addressee, boundary } = material;
  const locator = { speaker: speaker.locator, ...(card.object ? { addressee: addressee.locator } : {}),
    blockKey: boundary.blockKey, branchKey: boundary.branchKey };
  const evidence = { unitId: unit.id, sourceHash: unit.sourceHash, revision: unit.revision, start, end, source,
    sourceTextHash: hashText(sourceText), locator,
    identityProofHash: digest([speaker.proofHash, card.object ? addressee.proofHash : null, boundary.blockKey, boundary.branchKey]) };
  if (translationStart !== undefined || translationEnd !== undefined) {
    const translationText = acceptedText(context, unit), translation = exactSpan(translationText, translationStart, translationEnd);
    if (!nonempty(translation)) return;
    Object.assign(evidence, { translationStart, translationEnd, translation, translationHash: hashText(translationText) });
  }
  if (!context.verifyEvidence || context.verifyEvidence(unit, evidence)) return evidence;
}

const receiptFresh = (card, evidence, context) => {
  const current = evidenceFor(card, evidence, context);
  if (current && current.revision !== evidence.revision && context.sameEvidenceRevision?.(context.byId(evidence.unitId), evidence.revision)) {
    current.revision = evidence.revision;
  }
  return current && digest(current) === digest(evidence);
};

const evidenceIsFresh = (card, context) => Boolean(card.evidence?.length && card.evidence.every(evidence => receiptFresh(card, evidence, context)));

/** Read back one stored citation, including citations on inactive cards. */
export function voiceEvidenceFresh(project, { cardId, evidenceIndex = 0, targetLanguage = currentLanguage(project) }, options = {}) {
  const { cards, roleMaps } = readVoiceMemory(project, targetLanguage);
  const card = cards.find(entry => entry.id === cardId), evidence = card?.evidence[evidenceIndex];
  return Boolean(evidence && receiptFresh(card, evidence, makeContext(project, targetLanguage, options, roleMaps)));
}

function verifiedEvidence(card, inputs, context) {
  if (!Array.isArray(inputs) || !inputs.length) fail('需要选定原句及精确片段');
  const entries = new Map();
  for (const input of inputs) {
    const evidence = input && evidenceFor(card, input, context);
    if (!evidence) fail('人物卡依据已变化或缺少已核实的身份、范围或文字片段');
    entries.set(digest(evidence), evidence);
  }
  if (TRANSLATED_FACETS.has(card.facet) && ![...entries.values()].some(evidence => evidence.translation?.includes(card.value))) {
    fail('译法主张须绑定到含该用法的已接纳译文片段');
  }
  return [...entries.values()];
}

function prepareCard(claim, context) {
  if (!Object.hasOwn(FACETS, claim?.kind) || !FACETS[claim.kind].has(claim.facet) || !nonempty(claim.value)) fail('人物卡需要一个有效主张');
  const unit = context.byId(claim.evidence?.[0]?.unitId);
  const material = context.materialFor(unit);
  const hasObject = claim.kind === 'relationship';
  if (!material || hasObject && !material.addressee) fail('原句缺少已核实的说话或受话人');
  const scope = scopeFor(claim.scope?.type, unit, material, hasObject);
  if (!scope) fail('原句不足以证明所选适用范围');
  const card = { kind: claim.kind, subject: material.speaker.subject,
    ...(hasObject ? { object: material.addressee.subject } : {}), facet: claim.facet, value: claim.value, scope };
  return { id: cardKey(context.project.id, context.language, card), ...card, evidence: verifiedEvidence(card, claim.evidence, context) };
}

function putCard(partition, previous, card, actor, action) {
  const revision = ++partition.revision;
  const next = { ...card, revision: (previous?.revision ?? 0) + 1, actor };
  partition.cards = [...partition.cards.filter(item => item.id !== card.id), next];
  partition.history = [...partition.history, { id: next.id, revision, actor, action, ...(previous ? { previous } : {}), card: next }];
}

function identityMap(claim, context, partition, actor) {
  if (!nonempty(claim?.key) || !Array.isArray(claim.bindings) || claim.bindings.length < 2) fail('需要逐项核准至少两个角色槽位');
  const id = `voice-map-${digest([context.project.id, context.language, claim.key])}`;
  const previous = partition.roleMaps.find(map => map.id === id);
  const seen = new Set();
  const bindings = claim.bindings.map(entry => {
    const { unitId, slot } = entry ?? {};
    const selected = JSON.stringify([unitId, slot]);
    const unit = context.byId(unitId), base = sourceRoles(unit, partition.roleMaps), binding = base?.roles[slot];
    if (!['speaker', 'addressee'].includes(slot) || !binding || binding.subject.scope === 'project' || seen.has(selected)
      || partition.roleMaps.some(map => map.id !== id && map.bindings?.some(entry => entry.unitId === unitId && entry.slot === slot))
      || context.verifyEvidence && !context.verifyEvidence(unit, { locator: { [slot]: binding.locator } })) fail('人物映射的槽位缺失、重复或已获核准');
    seen.add(selected);
    return { unitId, slot, identityProofHash: binding.proofHash };
  });
  const revision = ++partition.revision, map = { id, key: claim.key, bindings, actor, revision };
  partition.roleMaps = [...partition.roleMaps.filter(entry => entry.id !== id), map];
  partition.history = [...partition.history, { id, revision, actor, action: 'mapIdentity', ...(previous ? { previous } : {}), map }];
}

function putRecordRoleMap(verified, context, partition, actor) {
  if (!verified) fail('请选择当前记录中已核实的角色列或字段');
  const { carrier, member } = verified;
  const id = `voice-record-map-${digest([context.project.id, context.language, carrier, member])}`;
  const previous = partition.roleMaps.find(map => map.id === id);
  const revision = ++partition.revision;
  const map = { ...verified, id, actor, revision };
  partition.roleMaps = [...partition.roleMaps.filter(entry => entry.id !== id), map];
  const { records: _previousRecords, ...previousSummary } = previous ?? {};
  const { records: _records, ...summary } = map;
  partition.history = [...partition.history, { id, revision, actor, action: 'confirmRoleMap',
    ...(previous ? { previous: previousSummary } : {}), map: summary }];
}

export const voiceSourceText = unit => controlsRestored(unit, unit.source);

export function describeVoiceSource(project, unit, targetLanguage) {
  const { roleMaps } = readVoiceMemory(project, targetLanguage);
  const context = makeContext(project, targetLanguage, { units: [unit] }, roleMaps);
  const material = context.materialFor(unit);
  const scopes = (hasObject, available) => available ? ['record', 'block', 'project'].filter(type =>
    scopeFor(type, unit, material, hasObject)) : [];
  return { unitId: unit.id, revision: unit.revision, source: voiceSourceText(unit),
    translation: acceptedText(context, unit), speaker: material?.speaker.subject, addressee: material?.addressee?.subject,
    scopes: { speaker: scopes(false, material?.speaker), relationship: scopes(true, material?.addressee && material.boundary.branchKnown) } };
}

/** Mutations are pure. The service reads and persists the project in its existing transaction. */
export function changeVoiceMemory(project, { targetLanguage = currentLanguage(project), expectedRevision, action, cardId, claim, actor }, options = {}) {
  if (!nonempty(project.id) || !nonempty(targetLanguage) || !nonempty(actor) || actor === AUTO_ACTOR) fail('缺少有效工程、目标语言或人工操作人');
  const partition = readVoiceMemory(project, targetLanguage);
  if (expectedRevision !== partition.revision) fail('人物卡账本已更新，请重新载入');
  const context = makeContext(project, targetLanguage, options, partition.roleMaps);
  if (action === 'mapIdentity') {
    identityMap(claim, context, partition, actor);
  } else if (action === 'confirmRoleMap') {
    putRecordRoleMap(options.verifiedRoleMap, context, partition, actor);
  } else if (action === 'create') {
    const card = prepareCard(claim, context);
    if (partition.cards.some(item => item.id === card.id)) fail('相同人物卡已存在，请查看当前主张');
    putCard(partition, undefined, { ...card, state: 'candidate' }, actor, action);
  } else {
    const current = partition.cards.find(card => card.id === cardId);
    if (!current) fail('人物卡不存在');
    const { state, staleFrom, revokedFrom, ...card } = current;
    let next;
    if (action === 'revoke' && state !== 'revoked') {
      next = { ...card, state: 'revoked', revokedFrom: staleFrom ?? state };
    } else if (action === 'restore' && state === 'revoked' || action === 'rebind' && state === 'stale') {
      const evidence = claim?.evidence ? verifiedEvidence(current, claim.evidence, context) : current.evidence;
      next = { ...card, evidence, state: revokedFrom ?? staleFrom };
      if (!evidenceIsFresh(next, context)) fail('恢复人物卡前需要重新绑定当前依据');
      const material = context.materialFor(context.byId(evidence[0].unitId));
      next.subject = material.speaker.subject;
      if (next.object) next.object = material.addressee.subject;
    } else if ((action === 'confirm' && state === 'candidate' || action === 'lock' && ['candidate', 'confirmed'].includes(state))
      && evidenceIsFresh(current, context)) {
      next = { ...card, state: action === 'lock' ? 'locked' : 'confirmed' };
    }
    if (!next) fail('该人物卡状态不允许此操作，或依据已变化');
    putCard(partition, current, next, actor, action);
  }
  return storePartition(project, targetLanguage, partition);
}

/** Expiring a manual lock retains both its precedence and the original operator in history. */
export function refreshVoiceMemory(project, options = {}) {
  const targetLanguage = options.targetLanguage ?? currentLanguage(project);
  const partition = readVoiceMemory(project, targetLanguage);
  const revision = partition.revision;
  const context = makeContext(project, targetLanguage, options, partition.roleMaps);
  for (const card of partition.cards) {
    if (['stale', 'revoked'].includes(card.state) || evidenceIsFresh(card, context)) continue;
    putCard(partition, card, { ...card, state: 'stale', staleFrom: card.state }, 'host:evidence-check', 'expire');
  }
  return partition.revision !== revision ? storePartition(project, targetLanguage, partition) : project.voiceMemory;
}

const sameClaim = (left, right) => left.kind === right.kind && left.facet === right.facet && sameIdentity(left.subject, right.subject)
  && (!left.object && !right.object || sameIdentity(left.object, right.object));
const suppresses = (stored, card) => (stored.state === 'locked' || stored.staleFrom === 'locked' || stored.state === 'revoked')
  && sameClaim(stored, card) && spansOverlap(stored.scope, card.scope);

function wordingCandidate(source, translation, material) {
  const addressee = material.boundary.branchKnown && material.addressee?.subject;
  const vocative = addressee && source.startsWith(addressee.label) && /^[,:，：]/u.test(source.slice(addressee.label.length));
  const observed = vocative && /^[\p{L}][\p{L}\p{M}\p{N}'’· -]{0,23}(?=[,:，：])/u.exec(translation)?.[0];
  if (observed) return { kind: 'relationship', facet: 'address', object: addressee, value: observed,
    end: addressee.label.length, translationEnd: observed.length };
  return { kind: 'voice', facet: 'wording', value: translation, end: source.length, translationEnd: translation.length };
}

/** Use accepted wording only. No model metadata or inferred convention crosses this boundary. */
export function recordVoiceCandidates(project, committedUnits, options = {}) {
  if (!committedUnits.length || !nonempty(project.id)) return project.voiceMemory;
  const targetLanguage = options.targetLanguage ?? currentLanguage(project);
  if (!nonempty(targetLanguage)) return project.voiceMemory;
  const partition = readVoiceMemory(project, targetLanguage), revision = partition.revision;
  const context = makeContext(project, targetLanguage, { ...options, units: options.units ?? committedUnits }, partition.roleMaps);
  for (const unit of committedUnits) {
    const current = context.byId(unit.id);
    if (current?.revision !== unit.revision || current?.sourceHash !== unit.sourceHash || current?.translation !== unit.translation) continue;
    const material = context.materialFor(unit);
    const source = controlsRestored(unit, unit.source), translation = acceptedText(context, unit);
    if (!material || !nonempty(source) || !nonempty(translation) || source === translation) continue;
    const { end, translationEnd, ...observed } = wordingCandidate(source, translation, material);
    const scope = scopeFor('record', unit, material, Boolean(observed.object));
    const card = { ...observed, subject: material.speaker.subject, scope };
    card.id = cardKey(project.id, targetLanguage, card);
    if (partition.cards.some(stored => suppresses(stored, card))) continue;
    const evidence = evidenceFor(card, { unitId: unit.id, start: 0, end, translationStart: 0, translationEnd }, context);
    if (!evidence || evidence.translation !== card.value) continue;
    const previous = partition.cards.find(stored => stored.id === card.id);
    if (previous && (previous.actor !== AUTO_ACTOR || previous.state !== 'candidate'
      || previous.evidence.some(item => digest(item) === digest(evidence)))) continue;
    putCard(partition, previous, { ...card, evidence: [evidence], state: 'candidate' }, AUTO_ACTOR, 'accept-wording');
  }
  return partition.revision !== revision ? storePartition(project, targetLanguage, partition) : project.voiceMemory;
}

/** The wire measures and trims these ordered eligible rows, then reports the rows it actually serialized. */
export function voiceMemoryChoices(project, targetUnits, options = {}) {
  const targetLanguage = options.targetLanguage ?? currentLanguage(project);
  const { cards, roleMaps } = readVoiceMemory(project, targetLanguage);
  if (!cards.length || !targetUnits.length) return [];
  const context = makeContext(project, targetLanguage, options, roleMaps);
  const locked = cards.filter(card => card.state === 'locked' || card.staleFrom === 'locked');
  const choices = [];
  for (const card of cards) {
    if (!ACTIVE.has(card.state)) continue;
    const targets = targetUnits.filter(unit => appliesTo(card, unit, context.materialFor(unit))
      && (card.state === 'locked' || !locked.some(lock => sameClaim(lock, card) && appliesTo(lock, unit, context.materialFor(unit)))));
    if (!targets.length || !evidenceIsFresh(card, context)) continue;
    const specificity = card.scope.type === 'record' ? 2 : Number(card.scope.type === 'block');
    choices.push({ id: card.id, revision: card.revision, kind: card.kind, facet: card.facet, subject: card.subject,
      ...(card.object ? { object: card.object } : {}), value: card.value, state: card.state, locked: card.state === 'locked',
      exact: specificity > 0, specificity, evidence: card.evidence[0], evidenceHash: digest(card.evidence), targetIds: targets.map(unit => unit.id) });
  }
  return choices.sort((a, b) => Number(b.locked) - Number(a.locked) || b.specificity - a.specificity || a.id.localeCompare(b.id));
}
