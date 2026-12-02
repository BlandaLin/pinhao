import { randomUUID } from 'node:crypto';
import { mkdir, readFile, copyFile, rename, unlink, rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { checkedPath, ensureRoot, independentRoot, listFiles, readJson } from './paths.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { composeTable } from './table-format.mjs';
import { hash, appendRecord, archiveHash } from './adapter-records.mjs';
import { unitsFromValidation, rawTranslations } from './adapter-units.mjs';

export function createContainerBuilds({
  archiveResolver, executionContext, storageRoot, fileFor, jointTableReceipt, readBuildBinding,
  buildFingerprintsMatch, lab,
}) {
  return {
    async applyContainerBuild({ outputDir, signal, ...build }) {
      return lab.applyContainerBuilds({ builds: [build], outputDir, signal });
    },
    async applyContainerBuilds({ builds, outputDir, signal, mergeMembers, rgssArchive }) {
      const conflict = message => formatFailure('FORMAT_SCOPE_CONFLICT', message);
      if (!Array.isArray(builds) || !builds.length) throw conflict('缺少容器构建批次');
      const joint = builds.length > 1;
      if (joint && !rgssArchive && typeof mergeMembers !== 'function') throw conflict('归档的多批文字需要先合并到同一成员视图');
      const checked = [], writers = new Map();
      for (const item of builds) {
        signal?.throwIfAborted();
        const state = await readBuildBinding(item.workspaceDir, signal);
        if (!state?.binding.sourceView || !isDeepStrictEqual(state.binding.sourceView, item.sourceView)) {
          throw formatFailure('FORMAT_SOURCE_STALE', '容器补充绑定与已验证成员视图不一致');
        }
        const { binding } = state, view = binding.sourceView;
        await independentRoot(view.originalGameDir, outputDir);
        const { workspaceDir, buildDir, buildReceiptId } = item;
        if (!buildDir) throw formatFailure('FORMAT_BUILD_PROOF_REQUIRED', '缺少实际构建的成员目录');
        const proofInput = { workspaceDir, buildDir, buildReceiptId, signal };
        const fresh = await lab.assertBuildOutputFresh(proofInput);
        if (!joint && !rgssArchive) {
          checked.push({ proofInput, sourceView: view, buildDir });
          continue;
        }
        const first = checked[0]?.sourceView;
        if (rgssArchive) {
          if (!['rgss', 'rgss3a'].includes(view.container.format) || view.container.file !== rgssArchive.file || view.archiveHash !== rgssArchive.sha256) {
            throw conflict('补充配方绑定的 RGSS3A 与本次导入的原包不同');
          }
        } else if (view.container.format !== 'zip' || first && (view.container.file !== first.container.file || view.archiveHash !== first.archiveHash)) {
          throw conflict('共同封包需要同一原版 ZIP 和物理路径');
        }
        const context = { ...executionContext.getStore(), recordRoot: binding.recordNamespace?.root ?? storageRoot() };
        const [validation, receipt] = await executionContext.run(context, () => Promise.all([
          readJson(fileFor('validations', binding.validationId)), readJson(fileFor('build-artifacts', buildReceiptId)),
        ]));
        if (!isDeepStrictEqual(validation.sourceView, view) || !isDeepStrictEqual(binding.units, unitsFromValidation(validation))) {
          throw formatFailure('FORMAT_SOURCE_STALE', '成员归属与已验证的工作台不一致');
        }
        const unitIds = item.unitIds ?? binding.units.map(unit => unit.id);
        const selected = new Set(unitIds), units = binding.units.filter(unit => selected.has(unit.id));
        const translations = Array.isArray(item.translations) ? item.translations : Object.entries(item.translations ?? {}).map(([id, translation]) => ({ id, translation }));
        const rawTargets = rawTranslations(units, translations);
        if (!units.length || units.length !== unitIds.length || selected.size !== unitIds.length ||
            hash(rawTargets) !== fresh.targetSetHash) throw conflict('归档批次与实际构建的文字或译文不符');
        const groups = receipt.verificationPlan?.writeGroups ?? [];
        if (groups.some(group => group.unitIds.some(id => !selected.has(id)))) throw conflict('格式写入组不能按部分文字封包');
        const groupFiles = new Set(groups.flatMap(group => group.writeSet));
        const memberFiles = new Set([...units.map(unit => unit.locator.file), ...groupFiles]);
        for (const [file, outputHash] of Object.entries(receipt.resourceHashes)) {
          if (!memberFiles.has(file) && outputHash !== validation.resourceHashes[file]) throw conflict(`归档构建改动了本批未登记的成员：${file}`);
        }
        const files = [...memberFiles];
        for (const file of files) {
          if (!Object.hasOwn(validation.resourceHashes, file) || !Object.hasOwn(receipt.resourceHashes, file)) throw conflict('归档成员超出已验证的读写范围');
          const fields = units.filter(unit => unit.locator.file === file);
          const group = groups.find(group => group.writeSet.includes(file));
          if (group && fields.some(unit => !group.unitIds.includes(unit.id))) throw conflict('独占成员的格式写入组与其他文字范围重叠');
          const kind = group?.capabilityId === 'builtin-table-cells' && fields.length && fields.every(unit => unit.locator.format === 'table-cell')
            ? 'table' : !group && fields.every(unit => typeof unit.locator.pointer === 'string' && !unit.locator.segment) ? 'json' : 'exclusive';
          const positions = fields.map(unit => kind === 'table' ? unit.locator.byteStart : unit.locator.pointer);
          const previous = writers.get(file);
          if (rgssArchive && previous) throw conflict(`多个补充配方写入同一 RGSS3A 成员：${file}`);
          if (previous && (kind === 'exclusive' || previous.kind !== kind || positions.some(position => previous.positions.has(position)))) throw conflict('同一归档成员的写入范围重叠，需要联合修正配方');
          const claims = previous ?? { kind, positions: new Set(), count: 0 };
          claims.count++;
          for (const position of positions) claims.positions.add(position);
          writers.set(file, claims);
        }
        checked.push({ proofInput: { ...proofInput, unitIds }, sourceView: view, buildDir, units, files,
          translations, rawTargets, context, baselineDir: validation.gameDir, baselineHashes: validation.resourceHashes,
          buildHashes: receipt.resourceHashes, representationContracts: receipt.representationContracts });
      }
      const { sourceView: view, buildDir } = checked[0], { container, originalGameDir, archiveHash: baseline } = view, carrier = container.file;
      if (rgssArchive) {
        const members = new Map(rgssArchive.members.map(member => [member.file, member]));
        for (const batch of checked) {
          for (const file of batch.files) {
            signal?.throwIfAborted();
            const member = members.get(file);
            if (!member || !['archive', 'shadowed-script'].includes(member.origin) || member.sha256 !== batch.baselineHashes[file]) {
              throw conflict(`RGSS3A 补充写入缺少明确的原包成员归属：${file}`);
            }
            if (batch.buildHashes[file] === member.sha256) continue;
            const target = await checkedPath(outputDir, file), temporary = `${target}.${randomUUID()}.tmp`;
            try {
              await copyFile(await checkedPath(batch.buildDir, file), temporary);
              if (hash(await readFile(temporary, { signal })) !== batch.buildHashes[file]) throw formatFailure('FORMAT_SOURCE_STALE', '补充构建资源在暂存期间变化');
              if (await archiveHash(outputDir, file, signal) !== member.sha256) throw conflict(`原生或辅助已写入同一 RGSS3A 成员：${file}`);
              signal?.throwIfAborted();
              await rename(temporary, target);
            } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
          }
        }
        return { carrier, stagedMembers: [...writers.keys()] };
      }
      if (await archiveHash(outputDir, carrier, signal) !== baseline) throw conflict('成品容器已有其他写入，请联合适配，不能覆盖原生改动');
      if (!archiveResolver?.repackArchive || !archiveResolver.resolveArchive) throw formatFailure('FORMAT_INTEGRATION_UNSUPPORTED', '容器缺少成熟封包和回读能力');
      const staging = await ensureRoot(path.join(storageRoot(), 'runs', `supplement-repack-${randomUUID()}`));
      try {
        const packedRoot = await ensureRoot(path.join(staging, 'packed'));
        let inputDir = buildDir, hashes;
        const tableHashes = Object.create(null);
        if (joint) {
          const mergeRoot = await ensureRoot(path.join(staging, 'merge'));
          const tables = new Map();
          for (const [file, claims] of writers) {
            if (claims.kind !== 'table' || claims.count === 1) continue;
            const batches = checked.filter(batch => batch.files.includes(file));
            const before = await readFile(await checkedPath(batches[0].baselineDir, file), { signal });
            const baselineHash = hash(before);
            if (batches.some(batch => batch.baselineHashes[file] !== baselineHash)) throw conflict('共同写回的表格需要同一份已验证成员基线');
            const units = batches.flatMap(batch => batch.units.filter(unit => unit.locator.file === file));
            if (new Set(units.map(unit => unit.id)).size !== units.length) throw conflict('共同写回的表格文字 ID 重复');
            const translations = Object.fromEntries(batches.flatMap(batch => batch.units
              .filter(unit => unit.locator.file === file && Object.hasOwn(batch.rawTargets, unit.id))
              .map(unit => [unit.id, batch.rawTargets[unit.id]])));
            const bytes = composeTable({ before, units, translations });
            tableHashes[file] = hash(bytes);
            tables.set(file, bytes);
          }
          const merged = await mergeMembers(checked, mergeRoot, signal, tables);
          inputDir = await checkedPath(mergeRoot, path.relative(mergeRoot, merged.inputDir).split(path.sep).join('/'), { directory: true });
          hashes = merged.hashes;
          const expectedFiles = [...writers.keys()].sort(), actual = await listFiles(inputDir, '', expectedFiles.length + 1);
          if (actual.truncated || !isDeepStrictEqual(actual.files.map(row => row.path).sort(), expectedFiles)
              || !isDeepStrictEqual(Object.keys(hashes).sort(), expectedFiles)) throw conflict('合并输出与已登记成员范围不一致');
          await buildFingerprintsMatch(inputDir, hashes, signal);
          await buildFingerprintsMatch(inputDir, tableHashes, signal);
        }
        const outputFile = await checkedPath(packedRoot, carrier, { write: true });
        await mkdir(path.dirname(outputFile), { recursive: true });
        await archiveResolver.repackArchive({ gameDir: originalGameDir, container, inputDir, outputFile, originalSha256: baseline, signal });
        const reopened = await archiveResolver.resolveArchive({ gameDir: packedRoot, container, workDir: path.join(staging, 'readback'), signal });
        if (joint) await buildFingerprintsMatch(reopened.sourceDir, hashes, signal);
        await buildFingerprintsMatch(reopened.sourceDir, tableHashes, signal);
        for (const batch of checked) {
          const shared = Object.fromEntries((batch.files ?? []).filter(file => Object.hasOwn(tableHashes, file)).map(file => [file, tableHashes[file]]));
          let mergedArtifact;
          if (Object.keys(shared).length) {
            await executionContext.run(batch.context, () => appendRecord(jointTableReceipt(batch.proofInput.buildReceiptId, reopened.archiveHash), shared));
            mergedArtifact = { artifactDir: packedRoot, artifactFiles: [carrier], expectedArtifactHashes: { [carrier]: reopened.archiveHash } };
          }
          await lab.assertBuildOutputFresh({ ...batch.proofInput, outputDir: reopened.sourceDir, strictResourceHashes: !joint,
            ...mergedArtifact });
        }
        const target = await checkedPath(outputDir, carrier, { write: true }), temporary = `${target}.${randomUUID()}.tmp`;
        try {
          await copyFile(outputFile, temporary);
          if (await archiveHash(outputDir, path.relative(outputDir, temporary).split(path.sep).join('/'), signal) !== reopened.archiveHash ||
              await archiveHash(outputDir, carrier, signal) !== baseline) throw formatFailure('FORMAT_SOURCE_STALE', '容器在发布前发生变化');
          signal?.throwIfAborted();
          await rename(temporary, target);
        } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
        return { carrier, archiveHash: reopened.archiveHash, readback: 'passed' };
      } finally { await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {}); }
    },
  };
}
