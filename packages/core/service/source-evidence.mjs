import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../../exchange/index.mjs';
import { checkedPath as checkedAdapterPath } from '../../technical/adaptation/paths.mjs';
import { supplementalUnitContext } from '../adaptation-results.mjs';
import { buildNativeSourceContext } from '../../exchange/source-context.mjs';

function withoutSourceContext(context) {
  const { sourceContext, native_source_context, ...legacy } = context ?? {};
  return legacy;
}

const rpgVoiceActorToken = /^\\N\[([1-9]\d*)\]$/i;

async function nativeVoiceActors(workbenchDir, manifest) {
  const files = Object.keys(manifest.files ?? {}).filter(file => /(?:^|\/)Actors\.json$/.test(file));
  if (files.length !== 1) return new Map();
  const [actorFile] = files, actorHash = manifest.files[actorFile].sha256;
  const bytes = await checkedAdapterPath(path.join(workbenchDir, 'baseline'), actorFile).then(file => readFile(file)).catch(() => undefined);
  if (!bytes) return new Map();
  if (sha256(bytes) !== actorHash) return new Map();
  const rows = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) return new Map();
  const counts = new Map();
  for (const row of rows) if (Number.isSafeInteger(row?.id)) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  return new Map(rows.flatMap((row, actorId) => actorId > 0 && row?.id === actorId && counts.get(actorId) === 1
    && typeof row.name === 'string' && row.name.trim()
    ? [[actorId, { actorId, actorFile, actorHash, label: row.name }]] : []));
}

function nativeVoiceSourceContext(row, manifest, actors) {
  if (row.kind !== 'dialogue' || row.contexts?.length !== 1) return undefined;
  const context = row.contexts[0];
  const { speaker } = context;
  if (context.speaker_basis !== 'explicit-name-field' || typeof speaker !== 'string' || !speaker.trim()
      || !context.storyBlockRef || !Array.isArray(context.branch_path)) return undefined;
  const actor = rpgVoiceActorToken.exec(speaker);
  const authority = actor && actors.get(Number(actor[1]));
  if (!authority && (actor || /[\\\u0000-\u001f]/u.test(speaker))) return undefined;
  const { file, targets } = row;
  const origin = { engine: 'rpgmaker', carrier: file, member: file, objectKey: context.storyBlockRef };
  const locator = { file, command: context.command, targets };
  const position = { basis: 'rpgmaker-event-command', locator };
  const identity = authority ? { namespace: 'rpgmaker.actor', key: String(authority.actorId), label: authority.label, scope: 'project' }
    : { namespace: 'rpgmaker.explicit-speaker', key: speaker, label: speaker, scope: 'block' };
  const speakerProof = { basis: authority ? 'rpgmaker-actor-library' : 'rpgmaker-explicit-speaker',
    locator: { ...locator, slot: 'speaker', ...(authority ? { actorId: authority.actorId, actorFile: authority.actorFile, actorHash: authority.actorHash } : {}) } };
  const branchPath = context.branch_path;
  return buildNativeSourceContext({ origin, blockKey: context.storyBlockRef, recordKey: row.id,
    speaker: identity,
    ...(branchPath.length ? { branchPath } : {}), facts: { origin: position, blockKey: position, recordKey: position,
      ...(branchPath.length ? { branchPath: position } : {}),
      speaker: speakerProof } },
  manifest.files?.[file]?.sha256);
}

export function extractedUnit(projectId, raw, recordContexts) {
  const legacyId = raw.legacyId ?? raw.id;
  if (typeof legacyId !== 'string' || typeof raw.source !== 'string') throw new Error('适配器需要稳定 ID 与有效源文');
  return { id: `u-${sha256(`${projectId}:${legacyId}`).slice(0, 24)}`, legacyId, kind: raw.kind ?? 'text', source: raw.source,
    translation: typeof raw.translation === 'string' ? raw.translation : raw.source, notes: typeof raw.notes === 'string' ? raw.notes : '', tokens: raw.tokens ?? [],
    context: { ...(raw.file ? { file: raw.file } : {}), ...(recordContexts
      ? supplementalUnitContext(raw, recordContexts.get(raw.id)) : withoutSourceContext(raw.context)),
      ...(raw.locator ? { adaptationLocator: raw.locator, adaptationSourceHash: sha256(raw.rawSource ?? raw.source) } : {}),
      ...(raw.controls ? { controlFingerprint: sha256(raw.controls) } : {}), protectedControlSyntax: 'rpgmaker-v1' },
    sourceHash: sha256(raw.source), revision: 0, status: 'pending' };
}

export async function withControlEvidence(units, workbenchDir, scriptBinding, engine, { admitSourceContext = true } = {}) {
  let manifest;
  if (workbenchDir) {
    try { manifest = JSON.parse(await readFile(path.join(workbenchDir, 'manifest.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const nativeUnits = manifest?.units ?? {};
  const rpgVoice = admitSourceContext && ['MV', 'MZ'].includes(engine) && manifest?.engine === engine && manifest.backend === 'json';
  const actors = rpgVoice && Object.values(nativeUnits).some(row => row.kind === 'dialogue' && rpgVoiceActorToken.test(row.contexts?.[0]?.speaker))
    ? await nativeVoiceActors(workbenchDir, manifest) : new Map();
  const contextEngine = admitSourceContext && manifest?.engine === engine && ['Godot', 'Unity'].includes(engine) ? engine.toLowerCase() : undefined;
  let sourceFiles = {};
  if (contextEngine && Object.values(nativeUnits).some(unit => unit.contexts?.[0]?.native_source_context)) {
    try { sourceFiles = JSON.parse(await readFile(path.join(workbenchDir, 'technical', 'product-source.json'), 'utf8')).sourceFiles ?? {}; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const overlappingTargets = new Set();
  const spanKey = (file, target) => JSON.stringify([file, target.start, target.end]);
  if (engine === 'Godot' && Object.values(nativeUnits).some(unit => unit.button_equivalence_proof)) {
    const files = new Map();
    for (const unit of Object.values(nativeUnits)) for (const target of unit.targets ?? []) {
      if (!Number.isSafeInteger(target?.start) || !Number.isSafeInteger(target?.end)) continue;
      const spans = files.get(unit.file) ?? [];
      spans.push(target); files.set(unit.file, spans);
    }
    for (const [file, spans] of files) {
      let longest;
      for (const target of spans.sort((left, right) => left.start - right.start || right.end - left.end)) {
        if (longest?.end > target.start) {
          overlappingTargets.add(spanKey(file, longest)); overlappingTargets.add(spanKey(file, target));
        }
        if (!longest || target.end > longest.end) longest = target;
      }
    }
  }
  const scriptControls = new Map((scriptBinding?.files ?? []).flatMap((file) => file.candidates.map((candidate) => [candidate.id, candidate.controls])));
  return units.map((unit) => {
    const nativeUnit = nativeUnits[unit.legacyId ?? unit.id];
    const controls = scriptControls.get(unit.legacyId ?? unit.id) ?? nativeUnit?.controls;
    const fingerprint = controls && typeof controls === 'object' ? sha256(Object.fromEntries(Object.entries(controls).sort(([a], [b]) => a.localeCompare(b)))) : unit.context?.controlFingerprint ?? ((unit.tokens?.length ?? 0) ? undefined : sha256({}));
    const proof = engine === 'Godot' ? nativeUnit?.button_equivalence_proof : undefined;
    const target = proof && nativeUnit.targets?.[0];
    const verifiedButton = proof?.locator && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind
      && nativeUnit.file === proof.locator.file && nativeUnit.file === unit.context?.file
      && !nativeUnit.sync_group && !nativeUnit.shared_value && nativeUnit.targets?.length === 1
      && target?.render === 'quoted' && sha256(target) === sha256(proof.locator.target) && !overlappingTargets.has(spanKey(nativeUnit.file, target));
    // Accept a descriptor only for its matching native row. The resource digest comes from the host's native inventory.
    const descriptor = contextEngine && nativeUnit?.contexts?.length === 1 && nativeUnit.id === (unit.legacyId ?? unit.id)
      && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind && nativeUnit.file === unit.context?.file
      ? nativeUnit.contexts[0].native_source_context : undefined;
    const carrier = descriptor?.origin?.carrier;
    const resourceHash = carrier && (Object.hasOwn(sourceFiles, carrier) ? sourceFiles[carrier]
      : carrier === nativeUnit.file ? manifest?.files?.[carrier]?.sha256 : undefined);
    const sourceContext = descriptor && descriptor.origin?.engine === contextEngine ? buildNativeSourceContext(descriptor, resourceHash) : undefined;
    const voiceSourceContext = rpgVoice && nativeUnit?.id === (unit.legacyId ?? unit.id)
      && nativeUnit.source === unit.source && nativeUnit.kind === unit.kind && nativeUnit.file === unit.context?.file
      ? nativeVoiceSourceContext(nativeUnit, manifest, actors) : undefined;
    const reading = unit.context?.reading;
    return { ...unit, ...(verifiedButton ? { nativeButtonProof: proof } : {}), ...(voiceSourceContext ? { voiceSourceContext } : {}),
      context: { ...unit.context, ...(fingerprint ? { controlFingerprint: fingerprint } : {}), ...(controls ? { controlBindings: controls } : {}),
        ...(nativeUnit?.sync_group ? { syncGroup: nativeUnit.sync_group } : {}), ...(sourceContext ? { sourceContext,
          reading: [...(reading == null ? [] : Array.isArray(reading) ? reading : [reading]), { sourceContext }] } : {}) } };
  });
}
