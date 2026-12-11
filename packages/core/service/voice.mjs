import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { selectVoiceCards } from '../text-wire.mjs';
import { sha256 } from '../../exchange/index.mjs';
import { checkedPath as checkedAdapterPath } from '../../technical/adaptation/paths.mjs';
import { createRecordSourceReader } from '../../technical/adaptation/record-context.mjs';
import { createVoiceBinding } from '../semantic-state.mjs';
import {
  changeVoiceMemory, describeVoiceSource, readVoiceMemory, recordVoiceCandidates, recordVoiceMap,
  refreshVoiceMemory, voiceEvidenceFresh, voiceMemoryChoices, voiceSourceContext, voiceSourceText,
} from '../voice-memory.mjs';
import { confirmedSourceFact } from '../../exchange/source-context.mjs';
import { clone } from './project-state.mjs';

export const promptVoiceBinding = (prompt, targets) => prompt.material?.voicePlan
  && createVoiceBinding(targets.map(unit => unit.id), prompt.material.voiceCards, prompt.material.voicePlan);

export function createProjectVoice({
  projectState, connections, nativeRuntime, lifecycle, cleaning, wake,
}) {
  const { store, textSnapshot, requiredProject, availableProject, updateProject } = projectState;
  const { getSettings } = connections;
  const { nativeTools, technicalReadRoots } = nativeRuntime;

  const voiceLanguage = project => project.runConfig?.targetLanguage ?? project.targetLanguage ?? getSettings().targetLanguage;

  const voiceContext = unit => unit?.voiceSourceContext ?? unit?.context?.sourceContext;
  const voiceResourceReads = new Map();
  const unchangedVoiceRevisions = new WeakMap();
  function voiceUnitOptions(projectId, targetLanguage, unitById = textSnapshot(projectId).context.unitById) {
    const { cards } = readVoiceMemory(requiredProject(projectId), targetLanguage);
    const unchangedRevisionSpans = new Map(), missing = new Map();
    for (const card of cards) for (const evidence of card.evidence ?? []) {
      const unit = unitById(evidence.unitId);
      if (!unit || !Number.isSafeInteger(evidence.revision) || evidence.revision < 0 || evidence.revision >= unit.revision) continue;
      const known = unchangedVoiceRevisions.get(unit);
      if (known) unchangedRevisionSpans.set(unit.id, known);
      else missing.set(unit.id, unit);
    }
    if (missing.size) for (const [id, span] of store.unchangedRevisionSpans(projectId, [...missing.values()])) {
      unchangedVoiceRevisions.set(missing.get(id), span);
      unchangedRevisionSpans.set(id, span);
    }
    return { unitById, targetLanguage, unchangedRevisionSpans };
  }
  async function voiceFileMatches(root, resource, expected) {
    try {
      const file = await checkedAdapterPath(root, resource);
      const before = await stat(file, { bigint: true });
      const stamp = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      const version = stamp(before), previous = voiceResourceReads.get(file);
      if (previous?.version === version && previous.expected === expected) return previous.fresh;
      const fresh = (async () => {
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(file)) digest.update(chunk);
        return digest.digest('hex') === expected && version === stamp(await stat(file, { bigint: true }));
      })().catch(() => false);
      voiceResourceReads.set(file, { version, expected, fresh });
      return fresh;
    } catch { return false; }
  }

  async function voiceSourceFresh(project, unit, { openRecord = false } = {}) {
    const context = voiceContext(unit), origin = confirmedSourceFact(context, 'origin');
    if (!origin) return false;
    const { carrier, engine } = context.origin;
    const roots = technicalReadRoots(project);
    const record = origin.basis === 'host-record-resource';
    const digest = engine === 'ZIP' && record ? origin.locator.carrierHash : origin.resourceHash;
    const resourceMatches = async (resource, hash) => {
      for (const root of roots) if (await voiceFileMatches(root, resource, hash)) return true;
      return false;
    };
    if (!await resourceMatches(carrier, digest)) return false;
    if (record && openRecord && !await readRecordEvidence(project, unit)) return false;
    const authority = confirmedSourceFact(context, 'speaker');
    return authority?.basis !== 'rpgmaker-actor-library'
      || resourceMatches(authority.locator.actorFile, authority.locator.actorHash);
  }

  async function verifyVoiceUnits(project, unitIds, options) {
    const { unitById } = textSnapshot(project.id).context;
    const resources = new Map();
    const entries = await Promise.all([...new Set(unitIds)].map(async id => {
      const unit = unitById(id), context = voiceContext(unit), actor = context?.facts?.speaker?.locator;
      const key = options?.openRecord ? id : sha256([context?.origin?.carrier, context?.facts?.origin?.resourceHash,
        context?.facts?.origin?.locator?.carrierHash, actor?.actorFile, actor?.actorHash]);
      if (!resources.has(key)) resources.set(key, voiceSourceFresh(project, unit, options));
      return [id, { unit, fresh: await resources.get(key) }];
    }));
    return new Map(entries);
  }

  async function refreshProjectVoice(projectId, targetLanguage, { includeCandidates = false } = {}) {
    const project = requiredProject(projectId);
    if (!project.voiceMemory) return;
    targetLanguage ??= voiceLanguage(project);
    const { cards } = readVoiceMemory(project, targetLanguage);
    if (!cards.length) return;
    const unitIds = cards.filter(card => ['confirmed', 'locked'].includes(card.state) || includeCandidates && card.state === 'candidate')
      .flatMap(card => card.evidence.map(evidence => evidence.unitId));
    const checked = unitIds.length ? await verifyVoiceUnits(project, unitIds) : new Map();
    if (lifecycle.closed || cleaning.has(projectId)) return;
    store.transaction(projectId, () => {
      const current = requiredProject(projectId);
      const voiceMemory = refreshVoiceMemory(current, { ...voiceUnitOptions(projectId, targetLanguage),
        verifyEvidence: unit => {
          const result = checked.get(unit.id);
          return !result || result.fresh || sha256(voiceContext(unit)) !== sha256(voiceContext(result.unit));
        } });
      if (voiceMemory !== current.voiceMemory) updateProject(projectId, { voiceMemory });
    });
  }

  function acceptVoiceCandidates(projectId, committed, targetLanguage) {
    if (!committed.length) return;
    const project = requiredProject(projectId);
    const voiceMemory = recordVoiceCandidates(project, committed, voiceUnitOptions(projectId, targetLanguage));
    if (voiceMemory !== project.voiceMemory) updateProject(projectId, { voiceMemory });
  }

  function voicePromptOptions(project, targets, targetLanguage = voiceLanguage(project)) {
    // Including an empty plan lets a staged receipt detect a newly applicable card.
    if (!targets.some(unit => voiceContext(unit)?.facts?.recordLocator?.state === 'confirmed' || confirmedSourceFact(voiceContext(unit), 'speaker'))) return {};
    return { voiceCards: project.voiceMemory ? voiceMemoryChoices(project, targets, voiceUnitOptions(project.id, targetLanguage)) : [] };
  }

  function voiceSelector(projectId, targetLanguage) {
    return (ids, plan) => {
      const project = requiredProject(projectId);
      if (!project.voiceMemory) return [];
      const { unitById } = textSnapshot(projectId).context;
      const targets = ids.map(unitById).filter(Boolean);
      return selectVoiceCards(voiceMemoryChoices(project, targets, voiceUnitOptions(projectId, targetLanguage, unitById)),
        plan ?? { targetRefs: ids.map((id, index) => [id, `u${index + 1}`]) }).recheckCards;
    };
  }

  async function openVoiceRecord(project, unit) {
    const sourceContext = unit?.context?.sourceContext;
    const origin = confirmedSourceFact(sourceContext, 'origin');
    if (origin?.basis !== 'host-record-resource' || !confirmedSourceFact(sourceContext, 'recordLocator')) return undefined;
    const { carrier, member, engine } = sourceContext.origin;
    const { carrierHash } = origin.locator;
    for (const gameDir of technicalReadRoots(project)) {
      let bytes;
      try {
        bytes = engine === 'ZIP' ? (await nativeTools.readVerifiedArchiveMembers({
          gameDir, workDir: path.join(project.workspaceDir, 'record-evidence'),
          sourceView: { container: { file: carrier, format: 'zip' }, archiveHash: carrierHash }, files: [member],
        })).get(member) : await readFile(await checkedAdapterPath(gameDir, member));
      } catch { continue; }
      if (!bytes || sha256(bytes) !== origin.resourceHash) continue;
      const input = { bytes, file: member, carrier, carrierHash, engine, projectId: project.id };
      const reader = createRecordSourceReader(input), evidence = reader?.readEvidence(sourceContext);
      if (evidence !== undefined) return { input, shapeHash: reader.shapeHash, evidence };
    }
  }

  async function readRecordEvidence(project, unit) {
    return (await openVoiceRecord(project, unit))?.evidence;
  }

  function roleFields(evidence, kind) {
    if (evidence === undefined) return [];
    const usable = value => typeof value === 'number' && Number.isFinite(value) || typeof value === 'string' && Boolean(value.trim());
    if (kind === 'table') return evidence.filter(({ value }) => usable(value))
      .map(({ header, value }) => ({ kind: 'column', key: header, value }));
    const fields = [], pending = [['', evidence]];
    while (pending.length) {
      const [key, value] = pending.pop();
      if (key && usable(value)) fields.push({ kind: 'pointer', key, value });
      if (value && typeof value === 'object') for (const [field, child] of Object.entries(value).reverse()) {
        pending.push([`${key}/${field.replaceAll('~', '~0').replaceAll('/', '~1')}`, child]);
      }
    }
    return fields;
  }

  const voiceConflict = message => Object.assign(new Error(message), { code: 'VOICE_MEMORY_CONFLICT' });
  const invalidRoleFields = () => voiceConflict('请选择当前记录中已核实的角色列或字段');
  const changedVoiceRecord = () => voiceConflict('当前记录依据已变化，请重新选择原句');
  const voiceRecordKinds = new Set(['table-display', 'text', 'dialogue']);

  async function prepareRecordRoleMap(project, claim) {
    const unit = typeof claim?.unitId === 'string' ? store.unit(project.id, claim.unitId) : undefined;
    if (!voiceRecordKinds.has(unit?.kind)) throw invalidRoleFields();
    if (claim.expectedUnitRevision !== undefined && claim.expectedUnitRevision !== unit.revision) throw changedVoiceRecord();
    const record = await openVoiceRecord(project, unit);
    if (!record) throw changedVoiceRecord();
    const { input, shapeHash, evidence } = record;
    const { carrier, carrierHash, file: member } = input;
    const fields = roleFields(evidence, unit.context.sourceContext.recordLocator.kind);
    const selectors = Object.entries(claim.roles ?? {});
    if (!selectors.some(([role]) => role === 'speaker')) throw invalidRoleFields();
    const roles = Object.fromEntries(selectors.map(([role, selected]) => {
      if (!['speaker', 'addressee', 'block', 'branch'].includes(role) || !selected || Object.keys(selected).length !== 1) throw invalidRoleFields();
      const field = fields.find(({ kind, key }) => selected[kind] === key);
      if (!field) throw invalidRoleFields();
      return [role, { [field.kind]: field.key }];
    }));
    const map = { version: 1, projectId: project.id, carrier, carrierHash, member, shapeHash, roles, anchorUnitId: unit.id,
      confirmation: { kind: 'human', actor: 'human:local', source: 'workbench' } };
    const reader = createRecordSourceReader({ ...input, roleMaps: [map] });
    const snapshot = textSnapshot(project.id), records = [];
    for (const row of snapshot.units) {
      const context = row.context?.sourceContext, locator = confirmedSourceFact(context, 'recordLocator');
      if (!locator || locator.locator.carrier !== carrier || locator.locator.carrierHash !== carrierHash || locator.locator.member !== member
        || !voiceRecordKinds.has(row.kind) || !row.context.adaptationLocator) continue;
      const projected = reader.contextFor({ locator: row.context.adaptationLocator, source: voiceSourceText(row) });
      if (projected?.facts.recordLocator?.proofHash === locator.proofHash && confirmedSourceFact(projected, 'speaker')) {
        records.push([row.id, { sourceHash: row.sourceHash, locatorProof: locator.proofHash, context: projected }]);
      }
    }
    const bindings = Object.fromEntries(records);
    if (!Object.hasOwn(bindings, unit.id)) throw invalidRoleFields();
    return { map: { ...map, records: bindings }, unit, structureVersion: snapshot.structureVersion };
  }

  function voiceMemoryView(project, targetLanguage) {
    const partition = readVoiceMemory(project, targetLanguage);
    return clone({ ...partition, targetLanguage, roleMaps: partition.roleMaps.map(({ records: _records, ...map }) => map) });
  }

  const commands = {
    async readVoiceMemory({ projectId, targetLanguage }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      await refreshProjectVoice(projectId, targetLanguage, { includeCandidates: true });
      return voiceMemoryView(requiredProject(projectId), targetLanguage);
    },
    async readVoiceSource({ projectId, unitId, targetLanguage }) {
      const project = availableProject(projectId), unit = store.unit(projectId, unitId);
      if (!unit) return undefined;
      targetLanguage ??= voiceLanguage(project);
      const picked = describeVoiceSource(project, unit, targetLanguage), context = unit.context?.sourceContext;
      if (!voiceRecordKinds.has(unit.kind) || !confirmedSourceFact(context, 'recordLocator')) return picked;
      const record = await openVoiceRecord(project, unit);
      const { roleMaps } = readVoiceMemory(project, targetLanguage), map = recordVoiceMap(roleMaps, unit);
      const fresh = record !== undefined;
      const roleMap = map && { id: map.id, revision: map.revision, roles: map.roles,
        state: fresh && voiceSourceContext(unit, roleMaps) !== context ? 'confirmed' : 'stale' };
      return { ...picked, ...(!fresh ? { speaker: undefined, addressee: undefined, scopes: { speaker: [], relationship: [] } } : {}),
        record: { carrier: context.origin.carrier, member: context.origin.member, fresh,
          fields: roleFields(record?.evidence, context.recordLocator.kind), ...(roleMap ? { roleMap } : {}) } };
    },
    async readVoiceEvidence({ projectId, targetLanguage, cardId, evidenceIndex = 0 }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      const card = readVoiceMemory(project, targetLanguage).cards.find(item => item.id === cardId);
      const evidence = card?.evidence[evidenceIndex];
      if (!evidence) return undefined;
      const unit = store.unit(projectId, evidence.unitId);
      const fresh = await voiceSourceFresh(project, unit, { openRecord: true });
      const current = requiredProject(projectId);
      const unchanged = readVoiceMemory(current, targetLanguage).cards.find(item => item.id === cardId)?.revision === card.revision;
      return { evidence: clone(evidence), fresh: fresh && unchanged && voiceEvidenceFresh(current,
        { cardId, evidenceIndex, targetLanguage }, voiceUnitOptions(projectId, targetLanguage)) };
    },
    async changeVoiceMemory({ projectId, targetLanguage, expectedRevision, action, cardId, claim }) {
      const project = availableProject(projectId);
      targetLanguage ??= voiceLanguage(project);
      const partition = readVoiceMemory(project, targetLanguage);
      const prior = partition.cards.find(card => card.id === cardId);
      const evidence = action === 'revoke' ? [] : claim?.bindings ?? claim?.evidence ?? prior?.evidence ?? [];
      const unitIds = Array.isArray(evidence) ? evidence.flatMap(item => typeof item?.unitId === 'string' ? [item.unitId] : []) : [];
      const verifiedRoleMap = action === 'confirmRoleMap' ? await prepareRecordRoleMap(project, claim) : undefined;
      const checked = unitIds.length ? await verifyVoiceUnits(project, unitIds, { openRecord: true }) : new Map();
      const result = store.transaction(projectId, () => {
        const current = availableProject(projectId);
        if (verifiedRoleMap && (store.unit(projectId, verifiedRoleMap.unit.id)?.revision !== verifiedRoleMap.unit.revision
          || textSnapshot(projectId).structureVersion !== verifiedRoleMap.structureVersion)) throw changedVoiceRecord();
        const unitOptions = voiceUnitOptions(projectId, targetLanguage);
        const voiceMemory = changeVoiceMemory(current, { targetLanguage, expectedRevision, action, cardId, claim, actor: 'human:local' },
          { ...unitOptions, verifiedRoleMap: verifiedRoleMap?.map, verifyEvidence: unit => {
            const result = checked.get(unit.id);
            return result?.fresh && unit.revision === result.unit.revision && unit.sourceHash === result.unit.sourceHash
              && sha256(voiceContext(unit)) === sha256(voiceContext(result.unit));
          } });
        const next = verifiedRoleMap ? refreshVoiceMemory({ ...current, voiceMemory }, unitOptions) : voiceMemory;
        return voiceMemoryView(updateProject(projectId, { voiceMemory: next }), targetLanguage);
      });
      wake();
      return result;
    },
  };

  return {
    voiceLanguage, refreshProjectVoice, acceptVoiceCandidates, voicePromptOptions,
    voiceSelector, readRecordEvidence, commands, clear: () => voiceResourceReads.clear(),
  };
}
