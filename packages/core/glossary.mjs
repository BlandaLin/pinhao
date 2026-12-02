import { sha256 } from '../exchange/index.mjs';

export const GLOSSARY_VERSION = 'pinhao-terminology-1';
const indices = new WeakMap();
const incrementalCandidates = new WeakMap();
const accepted = unit => ['translated', 'proofread'].includes(unit.status);
const inLanguage = (unit, language) => unit.translationLanguage == null || unit.translationLanguage === language;
const locked = value => Boolean(value.locked || value.manualLock);
export const isAutomationProtected = unit => Boolean(unit && (locked(unit) || unit.confirmation?.source === 'human'
  || unit.confirmation?.source === 'external' && unit.confirmation.stage === 'proofreading'));
const text = value => String(value ?? '').replace(/\{\{LINE\d+\}\}/g, '\n').replace(/\{\{[^}]+\}\}/g, ' ').normalize('NFKC');
const plain = value => text(value).trim();
const validTerm = value => typeof value === 'string' && Boolean(value.trim()) && !/[\r\n{}]/u.test(value);
const katakana = /[\u30a1-\u30fa\u30fc\u30fd-\u30ff]/u;
const word = /[A-Za-z0-9_]/u;
const fieldKinds = new Set(['nickname', 'database_nickname', 'speaker', 'speaker_name', 'character_name', 'display_name']);
export const isNameField = unit => fieldKinds.has(unit.kind) || (unit.kind === 'database_name' && (/^Actors:/i.test(unit.legacyId ?? '') || /(?:^|[/\\])Actors\./i.test(unit.context?.file ?? '')));
const isTermField = unit => isNameField(unit) || unit.kind === 'database_name';

function boundary(value, term, offset) {
  const before = value[offset - 1] ?? '', after = value[offset + term.length] ?? '';
  return !((word.test(term[0]) && word.test(before)) || (word.test(term.at(-1)) && word.test(after))
    || (katakana.test(term[0]) && katakana.test(before)) || (katakana.test(term.at(-1)) && katakana.test(after)));
}

export function containsTerm(value, term) {
  value = text(value); term = text(term);
  if (!term) return false;
  for (let offset = value.indexOf(term); offset >= 0; offset = value.indexOf(term, offset + 1)) if (boundary(value, term, offset)) return true;
  return false;
}

export function glossaryHash(entries) {
  return sha256(entries.map(({ id, source, translation, aliases, approvedAliases, status, category, scope, unitIds, notes, revision, votes, recommended, locked, manualLock, needsReview, lockSource, lockRevision }) =>
    ({ id, source, translation, aliases, approvedAliases, status, category, scope, unitIds, notes, revision, votes, recommended, locked, manualLock, needsReview, lockSource, lockRevision })));
}

export const terminologyReviewStamp = entry => sha256([entry.id, entry.source, entry.scope,
  (entry.votes ?? []).map(vote => vote.translation).sort()]);

function reviewedTerm(unit, entry, translation = unit.translation) {
  const review = unit.terminologyReview;
  return unit.status === 'proofread' && review?.sourceHash === unit.sourceHash
    && review.translation === translation && review.decisions?.includes(terminologyReviewStamp(entry));
}

function explicitIdentity(unit, source, ambiguousSource = false) {
  const c = unit.context ?? {};
  const scope = c.semanticScope !== undefined ? { semanticScope: c.semanticScope } : {};
  const identity = value => ({ ...scope, identity: c.semanticScope !== undefined ? `scope:${JSON.stringify(c.semanticScope)}:${value}` : value });
  // A speaker ID identifies the named speaker, not every person mentioned in that speaker's sentence.
  if (isTermField(unit) || (!ambiguousSource && plain(c.speaker) === source)) {
    const actor = c.actorId ?? c.actor_id;
    if (actor !== undefined) return identity(`actor:${actor}`);
    if (c.speakerId !== undefined) return identity(`speaker:${c.speakerId}`);
  }
  if (isNameField(unit)) {
    const actor = /^Actors:(\d+)/i.exec(unit.legacyId ?? '')?.[1]
      ?? (/(?:^|[/\\])Actors\./i.test(c.file ?? '') ? c.record ?? c.recordId : undefined);
    if (actor !== undefined) return identity(`actor:${Number(actor)}`);
  }
  if (c.semanticScope !== undefined) return { ...scope, identity: `scope:${JSON.stringify(c.semanticScope)}` };
  return undefined;
}

const sourcePosition = unit => {
  if (unit.locator && typeof unit.locator === 'object') return `locator:${JSON.stringify(unit.locator)}`;
  const c = unit.context ?? {}, fields = ['file', 'map', 'event', 'page', 'common_event', 'troop', 'scene', 'label', 'node', 'object', 'record', 'recordId', 'command', 'index', 'offset', 'field', 'pointer'];
  const values = fields.filter(key => c[key] !== undefined).map(key => [key, c[key]]);
  return values.some(([key]) => !['file', 'scene', 'label', 'map', 'event', 'page'].includes(key)) ? JSON.stringify(values) : undefined;
};

function independentOrigins(units) {
  const parents = new Map(units.map(unit => [unit.id, unit.id])), keys = new Map();
  const find = id => {
    if (!parents.has(id)) parents.set(id, id);
    let root = id;
    while (parents.get(root) !== root) root = parents.get(root);
    while (parents.get(id) !== id) { const next = parents.get(id); parents.set(id, root); id = next; }
    return root;
  };
  const join = (a, b) => { a = find(a); b = find(b); if (a !== b) parents.set(a, b); };
  for (const unit of units) {
    const c = unit.context ?? {}, sync = unit.syncGroup ?? c.syncGroup ?? c.sync_group, position = sourcePosition(unit);
    for (const key of [`source:${plain(unit.source)}`, ...(sync !== undefined ? [`sync:${sync}`] : []), ...(position ? [`position:${position}`] : [])]) {
      if (keys.has(key)) join(unit.id, keys.get(key)); else keys.set(key, unit.id);
    }
    const origin = unit.translationSourceUnitId ?? c.translationSourceUnitId;
    if (origin) join(unit.id, origin);
  }
  return new Map(units.map(unit => [unit.id, find(unit.id)]));
}

function anchorIndex(units) {
  const result = new Map();
  for (const unit of units) {
    if (!isTermField(unit) || !validTerm(plain(unit.source))) continue;
    const source = plain(unit.source), category = isNameField(unit) ? 'name' : 'term';
    const scope = explicitIdentity(unit, source) ?? { identity: `field:${sourcePosition(unit) ?? unit.legacyId ?? unit.id}` };
    const anchors = result.get(source) ?? new Map();
    anchors.set(JSON.stringify([category, scope.identity]), { category, scope }); result.set(source, anchors);
  }
  return result;
}

function termScope(unit, source, anchors) {
  const category = isTermField(unit) && plain(unit.source) === source ? (isNameField(unit) ? 'name' : 'term') : undefined;
  const candidates = [...(anchors.get(source)?.values() ?? [])], explicit = explicitIdentity(unit, source, candidates.length > 1);
  if (explicit) return { category: category ?? candidates.find(value => value.scope.identity === explicit.identity)?.category ?? 'name', scope: explicit, proven: true };
  if (category) return { category, scope: { identity: `field:${sourcePosition(unit) ?? unit.legacyId ?? unit.id}` }, proven: true };
  const related = category ? candidates.filter(value => value.category === category) : candidates;
  if (related.length === 1) return { ...related[0], proven: true };
  return { category: category ?? (candidates.length && candidates.every(value => value.category === 'name') ? 'name' : 'term'), scope: {}, proven: false };
}

function voteTranslation(unit) {
  const marker = unit.terminologyNormalization;
  return marker && marker.sourceHash === unit.sourceHash && marker.appliedTranslation === unit.translation && typeof marker.originalTranslation === 'string'
    ? marker.originalTranslation : unit.translation;
}

const approvedNames = values => [...new Set((Array.isArray(values) ? values : []).filter(validTerm).map(value => value.trim()))].sort();
const explicitlyLocked = entry => entry && locked(entry) && (!entry.lockSource || entry.lockSource.kind === 'glossary') && validTerm(entry.translation);

function nameLock(entry, old, witnesses) {
  const explicit = explicitlyLocked(old);
  const approvedAliases = approvedNames(old?.approvedAliases);
  const lockSource = explicit ? { kind: 'glossary' } : witnesses.length ? { kind: 'unit', unitIds: [...new Set(witnesses)].sort() } : undefined;
  return { ...(Array.isArray(old?.approvedAliases) ? { approvedAliases } : {}), ...(lockSource ? {
    locked: true, lockSource, lockRevision: sha256([entry.id, entry.scope, entry.translation, approvedAliases, lockSource])
  } : {}) };
}

function terminologyChoices(unit, targetLanguage) {
  if (!accepted(unit) || !inLanguage(unit, targetLanguage)) return [];
  const originalTranslation = voteTranslation(unit), choices = [...(Array.isArray(unit.termChoices) ? unit.termChoices : [])];
  if (isTermField(unit)) choices.push({ source: plain(unit.source), translation: plain(originalTranslation) });
  return choices.filter(choice => validTerm(choice?.source) && validTerm(choice?.translation)
    && containsTerm(unit.source, choice.source) && containsTerm(originalTranslation, choice.translation))
    .map(choice => [plain(choice.source), plain(choice.translation)]);
}

function addTerminologyChoices(groups, unit, choices, anchors, origins) {
  for (const [source, translation] of choices) {
    const relation = termScope(unit, source, anchors);
    const key = JSON.stringify([source, relation.category, relation.scope.identity ?? null]), id = `g-${sha256(key).slice(0, 24)}`;
    let group = groups.get(id);
    if (!group) { group = { id, source, category: relation.category, scope: { category: relation.category, ...relation.scope }, identityProven: relation.proven, choices: new Map(), unitIds: new Set(), lockedTranslations: new Set(), nameLocks: new Map() }; groups.set(id, group); }
    group.unitIds.add(unit.id);
    const origin = origins.get(unit.id), votes = group.choices.get(origin) ?? new Map(), ids = votes.get(translation) ?? new Set();
    ids.add(unit.id); votes.set(translation, ids); group.choices.set(origin, votes);
    const lockedNameField = isNameField(unit) && isAutomationProtected(unit) && plain(unit.source) === source
      && validTerm(plain(unit.translation)) && plain(unit.translation) === translation && !(unit.tokens?.length ?? 0) && !/\{\{/u.test(unit.source);
    if (lockedNameField) {
      const ids = group.nameLocks.get(translation) ?? [];
      ids.push(unit.id); group.nameLocks.set(translation, ids);
    }
    if (locked(unit) || lockedNameField) group.lockedTranslations.add(translation);
  }
}

function terminologyEntries(groups, oldEntries, byId, changedLocks) {
  const oldById = new Map(oldEntries.map(entry => [entry.id, entry]));
  const entries = [];
  for (const group of groups.values()) {
    const variants = new Map();
    for (const votes of group.choices.values()) for (const [translation, ids] of votes) {
      const value = variants.get(translation) ?? { translation, count: 0, unitIds: new Set() };
      // Conflicting copies of one source are evidence of disagreement, not independent votes.
      if (votes.size === 1) value.count++;
      for (const id of ids) value.unitIds.add(id);
      variants.set(translation, value);
    }
    const votes = [...variants.values()].map(value => ({ ...value, unitIds: [...value.unitIds].sort() })).sort((a, b) => b.count - a.count || a.translation.localeCompare(b.translation));
    const old = oldById.get(group.id), manuallySet = explicitlyLocked(old) ? old.translation : undefined;
    const choices = [...group.lockedTranslations], manual = manuallySet ?? (choices.length === 1 ? choices[0] : undefined);
    const majority = votes[0]?.count > votes.reduce((sum, value) => sum + value.count, 0) / 2 ? votes[0].translation : undefined;
    const recommended = manual ?? majority, status = choices.length > 1 ? 'disputed' : recommended && (group.identityProven || manuallySet) ? 'confirmed' : votes.length > 1 ? 'disputed' : 'unresolved';
    const needsReview = votes.length > 1 || choices.length > 1 || Boolean(manuallySet && votes.some(value => value.translation !== manuallySet));
    const entry = { id: group.id, source: group.source, category: group.category, scope: group.scope, identityProven: group.identityProven, needsReview,
      translation: status === 'confirmed' ? recommended : group.source, status, votes, unitIds: [...group.unitIds].sort(), aliases: votes.map(value => value.translation).filter(value => value !== recommended),
      ...(recommended ? { recommended } : {}), ...(manuallySet ? { locked: true } : {}), notes: old?.notes ?? '', revision: old?.revision ?? 0 };
    if (entry.category === 'name') Object.assign(entry, nameLock(entry, old, status === 'confirmed' ? group.nameLocks.get(recommended) ?? [] : []));
    if (entry.needsReview && entry.unitIds.every(id => {
      const unit = byId.get(id);
      if (isAutomationProtected(unit)) return plain(unit.translation) === entry.recommended;
      return reviewedTerm(unit, entry);
    })) entry.needsReview = false;
    if (old && glossaryHash([{ ...old, revision: 0 }]) !== glossaryHash([{ ...entry, revision: 0 }])) entry.revision++;
    // A disputed explicit lock can display the source. Its persisted spelling is the next scan's input.
    if (changedLocks && (explicitlyLocked(entry) ? entry.translation : undefined) !== manuallySet) changedLocks.add(entry.source);
    entries.push(entry);
  }
  // Explicit user decisions survive rescans; old generated pending/confirmed candidates do not.
  for (const entry of oldEntries) if (explicitlyLocked(entry) && !groups.has(entry.id)) entries.push({ ...entry, status: 'confirmed', votes: [], unitIds: entry.unitIds ?? [], identityProven: true,
    ...(entry.category === 'name' ? nameLock(entry, entry, []) : {}) });
  return entries;
}

const priorEntries = (previous, language) => previous?.targetLanguage === language ? previous.entries ?? [] : [];
function terminologyResult(entries, targetLanguage) {
  entries.sort((a, b) => a.id.localeCompare(b.id));
  return { version: GLOSSARY_VERSION, targetLanguage, entries, prepared: true, hash: glossaryHash(entries) };
}

/** Derive terminology from accepted language work only. */
export function scanTerminology(units, previous, targetLanguage) {
  const anchors = anchorIndex(units), origins = independentOrigins(units), groups = new Map();
  const byId = new Map(units.map(unit => [unit.id, unit]));
  for (const unit of units) addTerminologyChoices(groups, unit, terminologyChoices(unit, targetLanguage), anchors, origins);
  return terminologyResult(terminologyEntries(groups, priorEntries(previous, targetLanguage), byId), targetLanguage);
}

const terminologyStructure = unit => JSON.stringify([unit.source, unit.kind, unit.legacyId, unit.context, unit.locator, unit.syncGroup, unit.translationSourceUnitId]);

/** Index accepted contributions by source and reuse frozen identity anchors and vote origins. */
export function trackTerminology(units, previous, targetLanguage) {
  const anchors = anchorIndex(units), origins = independentOrigins(units), groups = new Map();
  const byId = new Map(), positions = new Map(), sourcesById = new Map(), bySource = new Map();
  function add(unit, choices) {
    byId.set(unit.id, unit);
    const sources = new Map();
    for (const choice of choices) {
      const [source] = choice, list = sources.get(source) ?? [];
      list.push(choice); sources.set(source, list);
    }
    if (sources.size) sourcesById.set(unit.id, sources);
    for (const [source, list] of sources) {
      const contributors = bySource.get(source) ?? new Map();
      contributors.set(unit.id, list); bySource.set(source, contributors);
    }
    return sources.keys();
  }
  for (const [position, unit] of units.entries()) {
    positions.set(unit.id, position);
    const choices = terminologyChoices(unit, targetLanguage);
    add(unit, choices);
    addTerminologyChoices(groups, unit, choices, anchors, origins);
  }
  let changedLocks = new Set();
  let glossary = terminologyResult(terminologyEntries(groups, priorEntries(previous, targetLanguage), byId, changedLocks), targetLanguage);
  return {
    get glossary() { return glossary; },
    update(changes) {
      if (changes.some(unit => !byId.has(unit.id) || terminologyStructure(unit) !== terminologyStructure(byId.get(unit.id)))) return undefined;
      const affected = new Set(changedLocks);
      for (const unit of changes) {
        for (const source of sourcesById.get(unit.id)?.keys() ?? []) {
          affected.add(source);
          const contributors = bySource.get(source);
          contributors.delete(unit.id);
          if (!contributors.size) bySource.delete(source);
        }
        sourcesById.delete(unit.id);
        for (const source of add(unit, terminologyChoices(unit, targetLanguage))) affected.add(source);
      }
      if (!affected.size) return glossary;
      const affectedGroups = new Map();
      for (const source of affected) {
        const contributors = [...(bySource.get(source) ?? [])].sort(([a], [b]) => positions.get(a) - positions.get(b));
        for (const [id, choices] of contributors) addTerminologyChoices(affectedGroups, byId.get(id), choices, anchors, origins);
      }
      const previousEntries = [], untouched = [];
      for (const entry of glossary.entries) (affected.has(entry.source) ? previousEntries : untouched).push(entry);
      changedLocks = new Set();
      glossary = terminologyResult([...untouched, ...terminologyEntries(affectedGroups, previousEntries, byId, changedLocks)], targetLanguage);
      return glossary;
    },
  };
}

// Cached multi-pattern matching avoids the old all-terms x all-project-units scan.
function terminologyIndex(glossary) {
  if (indices.has(glossary)) return indices.get(glossary);
  const root = { next: new Map(), values: [] }, direct = new Map(), sources = new Map(); root.fail = root;
  for (const entry of glossary.entries ?? []) {
    let node = root; const source = plain(entry.source);
    if (!source) continue;
    for (const char of source.split('')) { if (!node.next.has(char)) node.next.set(char, { next: new Map(), values: [] }); node = node.next.get(char); }
    node.values.push({ source, entry });
    const identities = sources.get(source) ?? new Set(); identities.add(entry.id); sources.set(source, identities);
    for (const id of entry.unitIds ?? []) { const values = direct.get(id) ?? new Set(); values.add(entry); direct.set(id, values); }
  }
  const queue = [...root.next.values()]; for (const node of queue) node.fail = root;
  for (let index = 0; index < queue.length; index++) for (const [char, child] of queue[index].next) {
    let fallback = queue[index].fail;
    while (fallback !== root && !fallback.next.has(char)) fallback = fallback.fail;
    child.fail = fallback.next.get(char) ?? root; child.values = [...child.values, ...child.fail.values]; queue.push(child);
  }
  const result = { root, direct, sources }; indices.set(glossary, result); return result;
}

function* termMatches(root, value) {
  let node = root;
  for (let end = 0; end < value.length; end++) {
    while (node !== root && !node.next.has(value[end])) node = node.fail;
    node = node.next.get(value[end]) ?? root;
    for (const match of node.values) yield { ...match, offset: end - match.source.length + 1 };
  }
}

function matchingEntries(glossary, units, matches, { anyScope = false } = {}) {
  if (!glossary) return [];
  const { root, direct, sources } = terminologyIndex(glossary), found = new Set();
  for (const unit of units) {
    const add = entry => { found.add(entry); if (matches) { const ids = matches.get(entry) ?? new Set(); ids.add(unit.id); matches.set(entry, ids); } };
    const own = direct.get(unit.id) ?? new Set();
    const value = text(unit.source);
    for (const { source, entry, offset } of termMatches(root, value)) {
      if (!boundary(value, source, offset)) continue;
      if (anyScope) { add(entry); continue; }
      const identity = explicitIdentity(unit, source, sources.get(source).size > 1);
      if (entry.scope?.semanticScope !== undefined && JSON.stringify(unit.context?.semanticScope) !== JSON.stringify(entry.scope.semanticScope)) continue;
      if (identity && entry.scope?.identity && identity.identity !== entry.scope.identity) continue;
      if (isTermField(unit) && plain(unit.source) === source && entry.category !== (isNameField(unit) ? 'name' : 'term')) continue;
      if (sources.get(source).size > 1 && !own.has(entry)
          && (!identity || !entry.scope?.identity || identity.identity !== entry.scope.identity)) continue;
      add(entry);
    }
  }
  return [...found];
}

export const relevantGlossary = (glossary, units) => matchingEntries(glossary, units).filter(entry => entry.status === 'confirmed');

export function samplingTerminologyRiskIds(units, glossary) {
  const matches = new Map(), ids = new Set();
  for (const entry of matchingEntries(glossary, units, matches, { anyScope: true })) {
    if (entry.category === 'name' || entry.status !== 'confirmed' || entry.needsReview) for (const id of matches.get(entry)) ids.add(id);
  }
  return ids;
}

export const LOCKED_NAME_POLICY = 'pinhao-locked-name-1';
const nameControls = /\{\{[^}]*\}\}|[\p{Cc}\p{Cf}]/gu;
const nameText = value => String(value ?? '').replace(nameControls, '\u0000').normalize('NFKC');
const nameWord = /[\p{L}\p{M}\p{N}_]/u;
const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const wordJoiner = /^['’\u2010\u2011-]$/u;
const honorifics = ['さん', 'さま', '様', 'サマ', 'ちゃん', 'チャン', 'くん', '君'];
const englishModals = new Set(['can', 'could', 'may', 'might', 'must', 'shall', 'should', 'will', 'would']);
const first = value => String.fromCodePoint(value.codePointAt(0) ?? 0);
const last = value => /.$/su.exec(value)?.[0] ?? '';

const sourceGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function originalNameSegment(raw, normalized, offset, spelling) {
  if (raw === normalized) return spelling;
  let rawStart = 0, normalizedStart = 0;
  for (const control of [...raw.matchAll(nameControls), { 0: '', index: raw.length }]) {
    const chunk = raw.slice(rawStart, control.index), folded = chunk.normalize('NFKC');
    const start = offset - normalizedStart, end = start + spelling.length;
    if (start >= 0 && end <= folded.length) {
      if (chunk === folded) return chunk.slice(start, end);
      let position = 0, from, to;
      for (const { index, segment } of sourceGraphemes.segment(chunk)) {
        const next = position + segment.normalize('NFKC').length;
        if (position <= start && start < next) from = index;
        if (position < end && end <= next) { to = index + segment.length; break; }
        position = next;
      }
      return from !== undefined && to !== undefined ? chunk.slice(from, to) : spelling;
    }
    rawStart = control.index + control[0].length;
    normalizedStart += folded.length + 1;
  }
  return spelling;
}

function nameBoundary(value, source, offset, language, annotated) {
  const before = value.slice(0, offset), after = value.slice(offset + source.length);
  const left = last(before), right = first(after);
  if (!eastAsian.test(source)) {
    const leftBound = !nameWord.test(left) && !(wordJoiner.test(left) && nameWord.test(last(before.slice(0, -left.length))));
    const possession = /^['’]s(?=$|[^\p{L}\p{M}\p{N}_])/u.exec(after)?.[0];
    const tail = possession ? after.slice(possession.length) : after;
    const next = first(tail);
    const rightBound = !nameWord.test(next) && !(wordJoiner.test(next) && nameWord.test(first(tail.slice(next.length))));
    return leftBound && rightBound ? source + (possession ?? '') : undefined;
  }
  if (annotated || !nameWord.test(left) && !nameWord.test(right)) return source;
  if (nameWord.test(left) || /^(?:zh|yue)(?:-|$)/i.test(language ?? '')) return undefined;
  const honorific = honorifics.find(value => after.startsWith(value) && !nameWord.test(first(after.slice(value.length))));
  return honorific ? source + honorific : undefined;
}

function nameAnnotations(value, input) {
  const result = [], source = String(value ?? '');
  for (const mention of Array.isArray(input) ? input : []) {
    const { start, end, text, identity } = mention ?? {};
    if (typeof identity !== 'string' || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start
        || end > source.length || source.slice(start, end) !== text || !validTerm(text) || nameText(text).includes('\u0000')) continue;
    const offset = nameText(source.slice(0, start)).length, segment = nameText(text);
    result.push({ start: offset, end: offset + segment.length, identity, segment: text });
  }
  return result;
}

function nameSegment(raw, term, language, annotations, identity) {
  const source = nameText(term).trim(), value = nameText(raw);
  if (!source || source.includes('\u0000')) return undefined;
  for (let index = value.indexOf(source); index >= 0; index = value.indexOf(source, index + 1)) {
    const matching = annotations.filter(mention => mention.start <= index && mention.end >= index + source.length);
    if (matching.some(mention => mention.identity !== identity)) continue;
    const segment = nameBoundary(value, source, index, language, matching.length > 0);
    if (segment) return segment;
  }
}

export function matchesLockedNameTranslation(unit, check, { aliasesOnly = false } = {}) {
  const spellings = aliasesOnly ? check.approvedAliases ?? [] : [check.canonical, ...(check.approvedAliases ?? [])];
  const annotations = nameAnnotations(unit.translation, unit.context?.translationNameMentions);
  return spellings.some(spelling => nameSegment(unit.translation, spelling, check.targetLanguage, annotations, check.identity));
}

export function lockedNameReviewStamp(unit, check) {
  return sha256([unit.id, unit.sourceHash ?? sha256(unit.source), sha256(unit.translation), check.termId, check.identity,
    check.termRevision, check.targetLanguage, check.policyVersion]);
}

function addLowercaseWordEvidence(units, entries, ordinaryWords) {
  // A cased name can share a spelling with a lowercase word even when translation supplied no term choices.
  const spellings = new Set([...entries].map(entry => plain(entry.source)).filter(source => /\p{Script=Latin}/u.test(source)
    && source !== source.toLowerCase()).map(source => source.toLowerCase()).filter(source => !ordinaryWords.has(source)));
  if (!spellings.size) return;
  const { root } = terminologyIndex({ entries: [...spellings].map(source => ({ id: source, source })) });
  for (const unit of units) {
    const value = nameText(unit.source);
    for (const { source, offset } of termMatches(root, value)) {
      const segment = nameBoundary(value, source, offset);
      if (segment && /\p{L}/u.test(value.slice(0, offset) + value.slice(offset + segment.length))) {
        ordinaryWords.add(source);
        spellings.delete(source);
      }
    }
    if (!spellings.size) return;
  }
}

/** Evidence shared by checks against one frozen source and its protected name fields. */
export function createNameContext(units, glossary, { targetLanguage = glossary?.targetLanguage, sourceLanguage } = {}) {
  if (!targetLanguage || glossary?.targetLanguage !== targetLanguage) return {};
  const lockedEntries = (glossary.entries ?? []).filter(entry => entry.category === 'name' && entry.status === 'confirmed'
    && entry.identityProven && entry.scope?.identity && validTerm(entry.translation) && locked(entry));
  if (!lockedEntries.length) return {};
  const { root, sources } = terminologyIndex(glossary), anchors = anchorIndex(units);
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const ordinaryWords = new Set((glossary.entries ?? []).filter(entry => entry.category === 'term').map(entry => plain(entry.source).toLowerCase()));
  for (const [source, identities] of anchors) if ([...identities.values()].some(anchor => anchor.category !== 'name')) ordinaryWords.add(source.toLowerCase());
  const names = new Set(lockedEntries.filter(entry => {
    const source = plain(entry.source), identities = [...(anchors.get(source)?.values() ?? [])];
    if (sources.get(source)?.size !== 1 || identities.some(anchor => anchor.category !== 'name' || anchor.scope.identity !== entry.scope.identity)) return false;
    if (entry.lockSource?.kind !== 'unit') return explicitlyLocked(entry);
    return entry.lockSource.unitIds?.some(id => {
      const unit = byId.get(id);
      return unit && accepted(unit) && inLanguage(unit, targetLanguage) && isNameField(unit) && isAutomationProtected(unit) && plain(unit.source) === source
        && plain(unit.translation) === plain(entry.translation);
    });
  }));
  if (!names.size) return {};
  addLowercaseWordEvidence(units, names, ordinaryWords);
  return { root, names, ordinaryWords, sourceLanguage, targetLanguage };
}

export function stampedNameChecks(targets, { root, names, ordinaryWords, sourceLanguage, targetLanguage }) {
  if (!names?.size) return [];
  const matches = [];
  for (const unit of targets) {
    if (!accepted(unit) || !inLanguage(unit, targetLanguage) || typeof unit.translation !== 'string' || !unit.translation.trim()) continue;
    const context = unit.context ?? {}, value = nameText(unit.source), checked = new Set();
    const annotations = nameAnnotations(unit.source, context.nameMentions);
    const language = unit.sourceLanguage ?? context.sourceLanguage ?? sourceLanguage;
    for (const { source, entry, offset } of termMatches(root, value)) {
      if (!names.has(entry) || checked.has(entry)) continue;
      const { identity, semanticScope } = entry.scope;
      if (semanticScope !== undefined && JSON.stringify(context.semanticScope) !== JSON.stringify(semanticScope)) continue;
      const wholeNameField = isNameField(unit) && plain(unit.source) === source;
      if (isTermField(unit) && plain(unit.source) === source && !wholeNameField) continue;
      // A speaker or actor assigned to the dialogue is not an annotation of this source span.
      const matching = annotations.filter(mention => mention.start <= offset && mention.end >= offset + source.length);
      if (matching.some(mention => mention.identity !== identity)) continue;
      const lowercase = source.toLowerCase();
      const ordinarySense = ordinaryWords.has(lowercase) || ((!language || /^en(?:-|$)/i.test(language)) && englishModals.has(lowercase));
      if (ordinarySense && !wholeNameField && !matching.length) continue;
      const sourceSegment = nameBoundary(value, source, offset, language, matching.length > 0);
      if (!sourceSegment) continue;
      checked.add(entry);
      const approvedAliases = approvedNames(entry.approvedAliases);
      const check = { unitId: unit.id, termId: entry.id, identity, sourceSegment: matching[0]?.segment ?? originalNameSegment(unit.source, value, offset, sourceSegment),
        canonical: entry.translation, approvedAliases,
        termRevision: entry.lockRevision ?? entry.revision ?? 0, targetLanguage, policyVersion: LOCKED_NAME_POLICY,
        sourceHash: unit.sourceHash ?? sha256(unit.source), translationHash: sha256(unit.translation) };
      if (matchesLockedNameTranslation(unit, check)) continue;
      const stamp = lockedNameReviewStamp(unit, check);
      if (!unit.lockedNameReviews?.some(item => item.stamp === stamp)) matches.push({ ...check, stamp });
    }
  }
  return matches;
}

export function lockedNameMismatches(units, glossary, targetLanguage, { sourceLanguage } = {}) {
  return stampedNameChecks(units, createNameContext(units, glossary, { targetLanguage, sourceLanguage }));
}

/** Advisory observations only; never publish these as canonical rules or normalization patches. */
export function incrementalTerminologyCandidates(allUnits, targets, glossary, targetLanguage) {
  let languages = incrementalCandidates.get(allUnits);
  if (!languages) incrementalCandidates.set(allUnits, languages = new Map());
  let observations = languages.get(targetLanguage);
  if (!observations) {
    // A prior normalization vote can differ from the accepted text visible now.
    const current = allUnits.map(unit => unit.terminologyNormalization ? { ...unit, terminologyNormalization: undefined } : unit);
    observations = scanTerminology(current, undefined, targetLanguage);
    languages.set(targetLanguage, observations);
  }
  const matches = new Map(), fixed = new Map(relevantGlossary(glossary, targets).map(entry => [entry.id, entry.translation]));
  return matchingEntries(observations, targets, matches).flatMap(entry => {
    const variants = entry.votes.map(({ translation, count, unitIds }) => ({ translation, count, evidenceIds: [...unitIds] }));
    if (!variants.length || fixed.has(entry.id) && variants.every(variant => variant.translation === fixed.get(entry.id))) return [];
    return [{ source: entry.source, category: entry.category, scope: { ...entry.scope },
      unitIds: [...matches.get(entry)], evidenceIds: [...entry.unitIds], variants }];
  });
}

export function terminologyHints(glossary, units) {
  const matches = new Map();
  return matchingEntries(glossary, units, matches).filter(entry => entry.needsReview).map(entry => ({
    source: entry.source, ...(entry.recommended ? { recommendation: entry.recommended } : {}),
    variants: (entry.votes ?? []).map(({ translation, count }) => ({ translation, count })),
    unitIds: [...matches.get(entry)],
  }));
}

export function terminologyUpdates(units, glossary) {
  const proposed = new Map(), byId = new Map(units.map(unit => [unit.id, unit]));
  for (const entry of glossary?.entries ?? []) {
    if (entry.status !== 'confirmed' || (!entry.identityProven && !locked(entry))) continue;
    for (const id of entry.unitIds ?? []) {
      const unit = byId.get(id);
      if (!unit || !accepted(unit) || !isTermField(unit) || isAutomationProtected(unit) || plain(unit.source) !== plain(entry.source) || plain(unit.translation) === plain(entry.translation) || (unit.tokens?.length ?? 0) || /\{\{/u.test(unit.source)) continue;
      if (hasApprovedNameAlias(unit, unit.translation, entry, glossary.targetLanguage)) continue;
      const old = proposed.get(id);
      proposed.set(id, proposed.has(id) && old !== entry.translation ? null : entry.translation);
    }
  }
  const sync = new Map();
  for (const unit of units) {
    const key = unit.syncGroup ?? unit.context?.syncGroup ?? unit.context?.sync_group;
    if (key === undefined) continue;
    const group = sync.get(key) ?? []; group.push(unit); sync.set(key, group);
  }
  for (const group of sync.values()) {
    const values = new Set(group.filter(unit => proposed.get(unit.id)).map(unit => proposed.get(unit.id)));
    if (values.size > 1 || (values.size && group.some(unit => !proposed.has(unit.id) && plain(unit.translation) !== plain([...values][0])))) for (const unit of group) proposed.delete(unit.id);
  }
  return [...proposed].filter(([, translation]) => translation).map(([id, translation]) => ({ id, translation }));
}

function hasApprovedNameAlias(unit, translation, entry, targetLanguage) {
  return entry.category === 'name' && locked(entry) && entry.approvedAliases?.length > 0
    && matchesLockedNameTranslation({ ...unit, translation }, { identity: entry.scope?.identity,
      approvedAliases: entry.approvedAliases, targetLanguage }, { aliasesOnly: true });
}

/** Informational consistency evidence only: never guess a name's alignment from a Chinese substring. */
export function glossaryConflicts(unit, translation, glossary) {
  return relevantGlossary(glossary, [unit]).filter(entry => {
    if (reviewedTerm(unit, entry, translation)) return false;
    if (hasApprovedNameAlias(unit, translation, entry, glossary.targetLanguage)) return false;
    if (isTermField(unit) && plain(unit.source) === plain(entry.source)) return plain(translation) !== plain(entry.translation);
    return (unit.termChoices ?? []).some(choice => plain(choice.source) === plain(entry.source) && containsTerm(unit.source, choice.source)
      && containsTerm(translation, choice.translation) && plain(choice.translation) !== plain(entry.translation));
  });
}
