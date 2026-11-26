import { createReadReceipt, createQueryReceipt } from './semantic-state.mjs';
import { readStoryContext, readStoryRelationships } from '../exchange/story.mjs';
import { sha256 } from '../exchange/index.mjs';

const fail = message => { const error = new Error(message); error.code = 'INVALID_EVIDENCE_REQUEST'; throw error; };
const deferred = '下一页材料将从此位置继续读取';

function evidenceQuery(query) {
  if (query.story) return { story: { kind: query.story.kind, id: query.story.id, ...(query.story.mode ? { mode: query.story.mode } : {}) } };
  if (query.evidence) return { evidence: { unitId: query.evidence.unitId, section: query.evidence.section } };
  const spec = {};
  for (const key of ['text', 'term', 'ids', 'kinds', 'file']) if (query[key] !== undefined) {
    spec[key] = Array.isArray(query[key]) ? [...new Set(query[key])].sort() : query[key];
    if (key === 'term' && typeof spec[key] === 'string') spec[key] = spec[key].normalize('NFKC');
  }
  return spec;
}

/** Read only indexed project text; queries expose no filesystem or execution capability. */
export function resolveEvidenceRequests(requests, units, { maxQueries = 2, maxResults = 32, maxCharacters = 10000, story, excludeUnitIds = [] } = {}) {
  if (!Array.isArray(requests) || !requests.length || requests.length > maxQueries) fail('每轮请提供一到两项文字证据查询。');
  const answers = [], selected = new Map(), receipts = [], storyReceipts = [], pageVersions = [];
  const excluded = new Set(excludeUnitIds);
  let characters = 0, visible = 0;
  for (const request of requests) {
    const query = request?.query;
    if (query?.evidence) {
      const { unitId, section } = query.evidence;
      const unit = units.find(item => item.id === unitId);
      const offset = query.offset ?? 0, limit = query.limit ?? 16;
      if (!unit || !['evidence', 'reading', 'references'].includes(section)
          || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 32) fail('工程证据需要有效文字、资料区和分页位置。');
      const value = unit.context?.[section], items = value == null ? [] : Array.isArray(value) ? value : [value];
      const records = [];
      for (const item of items.slice(offset, offset + limit)) {
        const length = JSON.stringify(item).length;
        if (!excluded.has(unitId) && characters + length > maxCharacters && characters) break;
        records.push(item); if (!excluded.has(unitId)) characters += length;
      }
      // Exact evidence stays in the reply, not in the mandatory language context of every unit.
      receipts.push(createReadReceipt(unit, { projection: null }));
      const nextOffset = offset + records.length < items.length ? offset + records.length : null;
      const receipt = { scopeKind: 'evidence', scopeId: `${unit.id}:${section}`, offset, nextOffset, unitIds: [unit.id], hash: sha256(records) };
      storyReceipts.push(receipt);
      answers.push({ query, total: items.length, returnedIds: [unit.id], rawEvidence: records, nextOffset,
        ...(!records.length && nextOffset !== null ? { deferred } : {}) });
      pageVersions.push(sha256(items));
      continue;
    }
    if (query?.story) {
      if (!story || !['scene', 'character'].includes(query.story.kind) || typeof query.story.id !== 'string') fail('场景或人物材料需要有效的阅读入口');
      if (query.story.mode !== undefined && query.story.mode !== 'relationships') fail('关联材料使用 relationships 阅读模式');
      const relationshipsOnly = query.story.mode === 'relationships';
      const offset = query.offset ?? 0, limit = query.limit ?? 16;
      const relationshipOptions = { offset: relationshipsOnly ? offset : 0, limit: relationshipsOnly ? limit : 32 };
      let relationshipPage = readStoryRelationships(story, query.story, relationshipOptions);
      const relationshipCost = page => page.links.length ? JSON.stringify([page.links, page.blocks]).length : 0;
      let relatedCharacters = relationshipCost(relationshipPage);
      while (relationshipsOnly && characters + relatedCharacters > maxCharacters && relationshipOptions.limit > 1) {
        relationshipOptions.limit--;
        relationshipPage = readStoryRelationships(story, query.story, relationshipOptions);
        relatedCharacters = relationshipCost(relationshipPage);
      }
      pageVersions.push(relationshipPage.scopeVersion);
      if (relationshipsOnly && characters && characters + relatedCharacters > maxCharacters) {
        answers.push({ query, total: relationshipPage.total, returnedIds: [], nextOffset: offset, deferred,
          scopeVersion: relationshipPage.scopeVersion, relationshipTotal: relationshipPage.total, nextRelationshipOffset: offset });
        continue;
      }
      const includeRelationships = relationshipsOnly || (offset === 0 && (!characters || characters + relatedCharacters <= maxCharacters));
      const nextRelationshipOffset = includeRelationships
        ? (relationshipPage.hasMore ? relationshipPage.nextOffset : null) : (relationshipPage.total ? 0 : null);
      const relationSummary = { scopeVersion: relationshipPage.scopeVersion, relationshipTotal: relationshipPage.total,
        nextRelationshipOffset, relationshipQuery: nextRelationshipOffset === null ? null
          : { story: { kind: query.story.kind, id: query.story.id, mode: 'relationships' }, offset: nextRelationshipOffset, limit: 32 } };
      if (includeRelationships) {
        relationSummary.relationships = relationshipPage.links; relationSummary.blocks = relationshipPage.blocks;
        const evidenceIds = new Set(relationshipPage.links.flatMap(link => link.evidenceIds));
        for (const unit of units) if (evidenceIds.has(unit.id)) receipts.push(createReadReceipt(unit));
        if (relationshipPage.links.length) {
          const receipt = { scopeId: relationshipPage.scopeId, scopeKind: 'relationships', scopeVersion: relationshipPage.scopeVersion,
            offset: relationshipsOnly ? offset : 0, nextOffset: relationshipPage.nextOffset,
            relationshipIds: relationshipPage.links.map(link => link.id), unitIds: [...evidenceIds] };
          storyReceipts.push({ ...receipt, hash: sha256(receipt) });
        }
      }
      if (relationshipsOnly) {
        characters += relatedCharacters;
        answers.push({ query, total: relationshipPage.total, returnedIds: relationshipPage.links.map(link => link.id),
          nextOffset: relationshipPage.hasMore ? relationshipPage.nextOffset : null, ...relationSummary });
        continue;
      }
      const pageOptions = { ...query.story, offset, limit };
      let page = readStoryContext(story, units, pageOptions);
      const pageCost = records => records.reduce((sum, unit) => sum + (selected.has(unit.id) || excluded.has(unit.id) ? 0 : JSON.stringify(unit).length), 0);
      const countUnseen = records => records.filter(unit => !selected.has(unit.id) && !excluded.has(unit.id)).length;
      const fits = records => (visible + countUnseen(records) <= maxResults)
        && characters + pageCost(records) <= maxCharacters;
      // Shrink only at whole-unit / linked-display boundaries. A single large semantic unit
      // remains readable; subsequent queries keep their exact cursor for the next request.
      while (!fits(page.records) && pageOptions.limit > 1) {
        pageOptions.limit--;
        page = readStoryContext(story, units, pageOptions);
      }
      if (!fits(page.records) && (characters || visible)) {
        if (includeRelationships) characters += relatedCharacters;
        answers.push({ query, total: page.total, returnedIds: [], nextOffset: offset,
          deferred, ...relationSummary });
        continue;
      }
      characters += pageCost(page.records) + (includeRelationships ? relatedCharacters : 0);
      visible += countUnseen(page.records);
      for (const unit of page.records) { selected.set(unit.id, unit); receipts.push(createReadReceipt(unit, { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) })); }
      storyReceipts.push(page.receipt);
      answers.push({ query, total: page.total, returnedIds: page.records.map(unit => unit.id), nextOffset: page.hasMore ? page.nextOffset : null, ...relationSummary });
      continue;
    }
    if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['text', 'term', 'ids', 'kinds', 'file', 'offset', 'limit'].includes(key))) fail('证据查询支持原文、术语、文字 ID、类型和资源名。');
    for (const key of ['text', 'term', 'file']) if (query[key] !== undefined && (typeof query[key] !== 'string' || query[key].length > 2048)) fail('查询原文、术语和资源名需要简短文字。');
    for (const key of ['ids', 'kinds']) if (query[key] !== undefined && (!Array.isArray(query[key]) || query[key].length > 32 || query[key].some(value => typeof value !== 'string'))) fail('查询 ID 和类型需要文字列表。');
    if (!query.text && !query.term && !query.file && !query.ids?.length && !query.kinds?.length) fail('请提供需要查询的原文、术语、ID、类型或资源名。');
    const offset = query.offset ?? 0, limit = query.limit ?? 16;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 32) fail('证据分页使用非负位置，每页一到三十二项。');
    const spec = evidenceQuery(query);
    const receipt = createQueryReceipt(units, spec), found = new Set(receipt.results.map(result => result.id));
    const matches = units.filter(unit => found.has(unit.id)), page = [];
    pageVersions.push(sha256([receipt.results, matches.map(unit => [unit.id, ...(excluded.has(unit.id) ? [] : [unit.revision, unit.translation])])]));
    for (const unit of matches.slice(offset, offset + limit)) {
      const newVisible = !selected.has(unit.id) && !excluded.has(unit.id);
      if (newVisible && visible >= maxResults) break;
      const length = selected.has(unit.id) || excluded.has(unit.id) ? 0 : JSON.stringify(unit).length;
      if (characters + length > maxCharacters && (characters || visible)) break;
      page.push(unit); selected.set(unit.id, unit); characters += length;
      if (newVisible) visible++;
      receipts.push(createReadReceipt(unit, { translation: unit.translation !== unit.source, notes: Boolean(unit.notes) }));
    }
    receipts.push(receipt);
    answers.push({ query: { ...spec, offset, limit }, reason: typeof request.reason === 'string' ? request.reason : '',
      total: matches.length, returnedIds: page.map(unit => unit.id), nextOffset: offset + page.length < matches.length ? offset + page.length : null,
      ...(!page.length && offset < matches.length ? { deferred } : {}) });
  }
  return { answers, units: [...selected.values()], receipts, storyReceipts, pageVersions };
}

function mergeRanges(ranges) {
  const merged = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (end <= start) continue;
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const firstGap = ranges => ranges[0]?.[0] === 0 ? ranges[0][1] : 0;
const requestKey = query => JSON.stringify([evidenceQuery(query), query.offset ?? 0]);
const uniqueQueries = queries => [...new Map(queries.map(query => [requestKey(query), query])).values()];

/** Accepted targets can remain as reading receipts without sending their source material again. */
export function projectEvidenceReplies(replies, excludeUnitIds = []) {
  const excluded = new Set(excludeUnitIds);
  if (!excluded.size) return replies;
  return replies.map(reply => {
    const acceptedIds = (reply.returnedIds ?? []).filter(id => excluded.has(id));
    const { rawEvidence, ...rest } = reply;
    if (!acceptedIds.length && !excluded.has(reply.query?.evidence?.unitId)) return reply;
    return { ...rest, acceptedIds: [...new Set([...(reply.acceptedIds ?? []), ...acceptedIds])],
      returnedIds: (reply.returnedIds ?? []).filter(id => !excluded.has(id)),
      ...(!excluded.has(reply.query?.evidence?.unitId) && rawEvidence ? { rawEvidence } : {}) };
  });
}

/** Resolve and stage exact new ranges. The caller persists this proposal before attempting delivery. */
export function prepareEvidencePages(requests, units, { checkpoint, readMaterialHashes = [], excludeUnitIds = [], ...options } = {}) {
  const maxQueries = options.maxQueries ?? 2;
  if (!Array.isArray(requests) || !requests.length || requests.length > maxQueries || requests.some(request => !request?.query)) {
    fail('每轮请提供一到两项文字证据查询。');
  }
  const deferredQueries = checkpoint?.deferredQueries ?? [];
  const deferredKeys = new Set(deferredQueries.map(requestKey));
  const queued = [...deferredQueries, ...requests.map(request => request.query).filter(query => !deferredKeys.has(requestKey(query)))];
  const resolved = resolveEvidenceRequests(queued.slice(0, maxQueries).map(query => ({ query })), units, { ...options, excludeUnitIds });
  const state = structuredClone(checkpoint ?? { scopes: {} });
  const byId = new Map(resolved.units.map(unit => [unit.id, unit])), excluded = new Set(excludeUnitIds);
  const seen = new Set(readMaterialHashes), references = new Set(), cursors = [];
  const answers = [], localReceipts = [], deferredReplies = [], storyReceipts = [];
  const postponed = queued.slice(maxQueries);
  let pageReads = 0, pageHits = 0, progress = false;

  function stage(answer, section, dependencyVersion, entries, implicit = false) {
    const query = evidenceQuery(answer.query), limit = answer.query.limit ?? 16;
    const start = Math.min(answer.query.offset ?? 0, answer.total), end = start + entries.length;
    const key = sha256([query, section, answer.scopeVersion ?? null, dependencyVersion]);
    const prior = state.scopes[key] ?? { query, section, dependencyVersion, scopeVersion: answer.scopeVersion, ranges: [], pages: [] };
    const ranges = mergeRanges([...prior.ranges, [start, end]]);
    const firstUnread = firstGap(ranges);
    const nextOffset = firstUnread < answer.total ? firstUnread : null;
    state.scopes[key] = { ...prior, total: answer.total, ranges, nextOffset, eof: nextOffset === null };
    const cursor = nextOffset === null ? null : { ...query, offset: nextOffset, limit };
    if (cursor) cursors.push(cursor);
    const summary = { query: { ...query, offset: start, limit }, scopeVersion: answer.scopeVersion, dependencyVersion,
      total: answer.total, returnedIds: [], readRanges: [], nextOffset };
    if (answer.deferred) {
      postponed.push({ ...query, offset: start, limit });
      deferredReplies.push({ ...summary, nextOffset: start, deferred });
      return null;
    }
    if (implicit && !entries.length) return null;

    const newEntries = entries.map((value, index) => ({ value, offset: start + index }))
      .filter(({ offset }) => !prior.ranges.some(([left, right]) => left <= offset && offset < right));
    const pageKey = sha256([key, start, end]);
    if (!newEntries.length && (entries.length || prior.pages.some(page => page.key === pageKey))) {
      pageHits++;
      localReceipts.push({ ...summary, archived: true, cached: true, readRanges: prior.ranges });
      return null;
    }
    pageReads++;
    const readRanges = mergeRanges(newEntries.map(({ offset }) => [offset, offset + 1]));
    const values = newEntries.map(({ value }) => value);
    const ids = section === 'evidence' ? (values.length ? [query.evidence.unitId] : []) : values.map(value => value.id);
    const materialHash = value => section === 'body' ? createReadReceipt(value, { notes: false,
      translation: !excluded.has(value.id) && value.translation !== value.source }).hash : sha256([section, query.evidence ?? null, value]);
    const hashes = values.map(materialHash);
    const justReceipt = section === 'evidence' && excluded.has(query.evidence.unitId);
    const newMaterial = !justReceipt && hashes.some((hash, index) => !seen.has(hash) && (section !== 'body' || !excluded.has(values[index].id)));
    const advanced = section !== 'evidence' && prior.pages.some(page => page.materialDelivered)
      && firstUnread > firstGap(prior.ranges);
    progress ||= newMaterial || advanced;
    hashes.forEach(hash => seen.add(hash));
    let hashOffset = 0;
    for (const [from, to] of readRanges.length ? readRanges : [[start, end]]) {
      const page = entries.slice(from - start, to - start);
      const digest = sha256(hashes.slice(hashOffset, hashOffset + page.length));
      hashOffset += page.length;
      state.scopes[key].pages.push({ key: sha256([key, from, to]), start: from, end: to, digest,
        materialReferences: section === 'evidence' ? ids : page.map(value => value.id), materialDelivered: newMaterial || advanced });
      if (!page.length) continue;
      if (section === 'evidence') {
        storyReceipts.push({ scopeKind: 'evidence', scopeId: `${query.evidence.unitId}:${query.evidence.section}`,
          offset: from, nextOffset: to, unitIds: ids, hash: sha256(page) });
      } else if (query.story) {
        const receipt = { scopeId: query.story.id, scopeKind: section === 'relations' ? 'relationships' : query.story.kind,
          scopeVersion: answer.scopeVersion, offset: from, nextOffset: to,
          ...(section === 'relations' ? { relationshipIds: page.map(link => link.id), unitIds: [...new Set(page.flatMap(link => link.evidenceIds))] }
            : { unitIds: page.map(unit => unit.id) }) };
        storyReceipts.push({ ...receipt, hash: sha256(receipt) });
      }
    }
    if (!newMaterial && !advanced && entries.length) {
      const receipt = { ...summary, archived: true, readRanges };
      // An unused raw record position still needs a cursor even when its content is familiar.
      if (section === 'evidence' && !justReceipt) return receipt;
      localReceipts.push(receipt);
      return null;
    }
    if (section === 'body') ids.forEach(id => references.add(id));
    const blockIds = section === 'relations' ? new Set(values.flatMap(link => [link.from, ...link.targetBlockIds])) : null;
    return { ...summary, returnedIds: ids, readRanges,
      ...(section === 'evidence' ? { rawEvidence: values } : {}),
      ...(section === 'relations' ? { relationships: values, blocks: answer.blocks.filter(block => blockIds.has(block.id)) } : {}) };
  }

  for (const [index, answer] of resolved.answers.entries()) {
    const version = resolved.pageVersions[index];
    if (answer.query.evidence) {
      const page = stage(answer, 'evidence', version, answer.rawEvidence);
      if (page) answers.push(page);
      continue;
    }
    const relationshipsOnly = answer.query.story?.mode === 'relationships';
    let page = relationshipsOnly ? null : stage(answer, 'body', version, answer.returnedIds.map(id => byId.get(id)));
    if (answer.query.story) {
      const related = { ...answer, deferred: relationshipsOnly ? answer.deferred : undefined, total: answer.relationshipTotal,
        query: { story: { ...answer.query.story, mode: 'relationships' }, offset: relationshipsOnly ? answer.query.offset : 0,
          limit: relationshipsOnly ? answer.query.limit : 32 } };
      const relations = answer.relationships || related.deferred
        ? stage(related, 'relations', version, answer.relationships ?? [], !relationshipsOnly) : null;
      const relationState = state.scopes[sha256([evidenceQuery(related.query), 'relations', related.scopeVersion, version])];
      const offset = relationState ? relationState.nextOffset : answer.nextRelationshipOffset;
      const relationshipQuery = offset === null ? null : { ...related.query, offset, limit: 32 };
      if (relationshipQuery) cursors.push(relationshipQuery);
      const metadata = { relationshipTotal: answer.relationshipTotal, nextRelationshipOffset: offset, relationshipQuery };
      if (page) page = { ...page, ...metadata, ...(relations ? { relationships: relations.relationships,
        blocks: relations.blocks, relationshipReadRanges: relations.readRanges } : {}) };
      else if (relations) page = { ...relations, ...metadata };
    }
    if (page) answers.push(page);
  }

  state.deferredQueries = uniqueQueries(postponed);
  return { answers: projectEvidenceReplies(answers.length ? [...answers, ...deferredReplies].slice(0, maxQueries) : [], excluded),
    units: [...references].filter(id => !excluded.has(id)).map(id => byId.get(id)), receipts: resolved.receipts, storyReceipts,
    checkpoint: state, readMaterialHashes: [...seen], progress, pageReads, pageHits, localReceipts,
    nextQueries: uniqueQueries([...state.deferredQueries, ...cursors]).slice(0, maxQueries) };
}
