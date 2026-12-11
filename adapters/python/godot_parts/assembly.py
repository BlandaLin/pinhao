"""Stage localized resources, build and verify the playable game and write release instructions."""
from __future__ import annotations

from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from time import perf_counter_ns

import adapter_overlay
import asset_overlay
from assist_transaction import InstallTransaction
from carrier_cache import CarrierCache
import godot_canvas_lines
import godot_chapter_scene_build
import godot_direct_scene
import release_notes
from rgss_archive import destination
import rpgmaker as core

from .carriers import copy_pack_edits, install_chapter_packs, main_carrier_entry, pack_preserves_members
from .chapters import take_chapter_edits
from .localization import config_setting, runtime_script, stage_fallback_messages
from .pack import embed_pack, verify_staged_pack


class AssemblyTiming:
    def __init__(self):
        self.phases = {phase: {'ns': 0, 'bytes': 0}
                       for phase in ('extract', 'write', 'gdre', 'verify', 'copy_tree')}
        self.phases['gdre']['calls'] = 0

    def record(self, phase, start, size=0):
        row = self.phases[phase]
        row['ns'] += perf_counter_ns() - start
        row['bytes'] += size

    @contextmanager
    def measure(self, phase, size=0):
        start = perf_counter_ns()
        try:
            yield self.phases[phase]
        finally:
            self.record(phase, start, size)

    def report(self):
        return {phase: {'ms': round(row['ns'] / 1_000_000, 3),
                        **{key: value for key, value in row.items() if key != 'ns'}}
                for phase, row in self.phases.items()}


def copy_bypass(game, output, inventory, timing, helpers, **options):
    with timing.measure('copy_tree') as phase:
        helpers.copy_tree(game, output, inventory, **options)
        copied = list(helpers.files_in(output))
        for rel, path in copied:
            key = 'packBytes' if rel.lower().endswith('.pck') else 'bytes'
            phase[key] = phase.get(key, 0) + path.stat().st_size
    return copied


def pack_stage(stage, candidate, pack, godot, exe, timing, helpers, *, run):
    files = list(helpers.files_in(stage))
    size = sum(path.stat().st_size for _, path in files)
    embedded = pack and godot['embedded']
    packed = candidate.with_suffix('.pck') if embedded else candidate
    candidate.unlink(missing_ok=True)
    if embedded:
        packed.unlink(missing_ok=True)
    with timing.measure('gdre', size) as phase:
        phase['calls'] += 1
        run(exe, ['--pck-create=' + str(stage), '--output=' + str(packed),
                  '--pck-version=' + str(godot['format']),
                  '--pck-engine-version=' + '.'.join(map(str, godot['version']))])
    with timing.measure('verify', size * 2):
        if embedded:
            embed_pack(pack, packed, candidate)
            packed.unlink()
        return verify_staged_pack(candidate, files, helpers)


def assist_readback(expected, receipt, config):
    return {'engine': 'Godot', 'verified': True, 'enabled': False, 'supported': False,
            'templateSha256': None, **receipt,
            'memberReadback': {rel: expected[rel] for rel in (config, 'project.binary', 'engine.cfb') if rel in expected}}


def pack_with_assist(stage, config, major, build_pack, timing, helpers):
    from assist_script import godot_source, stage_godot_assist

    template_sha, expected = None, None

    def install(transaction):
        nonlocal template_sha, expected
        with timing.measure('write') as phase:
            script = godot_source(major).encode('utf-8')
            template_sha = hashlib.sha256(script).hexdigest()
            try:
                members = stage_godot_assist(stage, major, config, script, transaction)
            finally:
                phase['bytes'] += sum(path.stat().st_size for path in transaction.files if path.is_file())
        expected = build_pack()
        if (any(expected.get(rel) != digest for rel, digest in members.items())
                or ('engine.cfb' if major == 2 else 'project.binary') in expected):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot staged assistance differs from the verified pack')
        return {'engine': 'Godot', 'enabled': True, 'requested': True, 'verified': True,
                'supported': True, 'transport': 'file', 'templateSha256': template_sha, 'memberReadback': members,
                'detail': '游玩辅助已随 Godot 游戏打包。'}

    receipt = InstallTransaction(stage, helpers).run(install, scratch=stage.parent)
    if receipt['status'] == 'install_failed':
        expected = build_pack()
        if '.pinhao/assist.gd' in expected:
            raise helpers.WorkerError('ASSIST_INSTALL_RECOVERY_REQUIRED', 'Godot baseline already contains the assistance script')
        receipt = assist_readback(expected, {**receipt, 'requested': True, 'templateSha256': template_sha}, config.name)
    return expected, receipt


def assemble_staged(args, helpers, game, work, built, output, *, executable, unpack, convert_image, pack_stage):
    timing = AssemblyTiming()
    extract_start = perf_counter_ns()
    manifest, _ = core.load_work(work)
    metadata = core.read(work / 'technical/product-source.json')
    helpers.source_unchanged(game, metadata)
    report = core.read(built / 'build-report.json')
    if report['manifest_sha256'] != helpers.digest_file(work / 'manifest.json'):
        raise helpers.WorkerError('WRONG_BUILD', 'Build belongs to another workbench revision')
    files = report['files_sha256']
    if set(files) != set(manifest['files']):
        raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot file inventory differs from the manifest')
    for rel, digest in files.items():
        if helpers.digest_file(destination(built, rel)) != digest:
            raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot resource changed: ' + rel)
    source = helpers.clean_path(Path(metadata['nativeSource']))
    config = source / metadata['godot'].get('configuration', 'project.godot')
    if helpers.digest_file(config) != metadata['godot']['configurationSha256']:
        raise helpers.WorkerError('SOURCE_CHANGED', 'Recovered Godot configuration changed')
    # Logical payload bytes for original/built validation and verified extraction.
    extract_bytes = (sum(destination(game, rel).stat().st_size for rel in metadata['sourceFiles'])
                     + sum(destination(built, rel).stat().st_size for rel in files)
                     + (work / 'manifest.json').stat().st_size + config.stat().st_size)
    exe = executable(helpers.ROOT)
    if not exe:
        raise helpers.WorkerError('CODEC_MISSING', 'GDRETools is required for Godot resources')
    font = helpers.path_arg(args, 'fontSnapshotPath', 'fontPath') if args.get('fontPath') else None
    if font:
        helpers.font_family(font)
    inventory = {'engine': 'Godot', 'copied': 0, 'excluded': [], 'warnings': [], 'runtimeVerified': False,
                 'sourceFingerprint': metadata['sourceFingerprint'], 'nativeFiles': len(manifest['files'])}
    godot = metadata['godot']
    for item in core.read(work / 'review-required.json'):
        if item.get('kind') == 'godot_additional_packs':
            inventory['warnings'].append(item['file'] + ': ' + item['message'])
        elif item.get('kind') in ('godot_managed_code', 'godot_recovery_partial'):
            inventory['warnings'].append(item['message'])
    pack = game / metadata['archives'][0] if metadata['packed'] else None
    configured_runtime = os.environ.get('PINHAO_GODOT_RUNTIME') if not pack else None
    if not pack and (not configured_runtime or not Path(configured_runtime).is_file()):
        raise helpers.WorkerError('GODOT_RUNTIME_MISSING', 'A matching Godot runtime is required for source-only projects')
    edits = {rel: files[rel] for rel, meta in manifest['files'].items()
             if files[rel] != meta['sha256'] or rel == godot['messageCatalog']}
    cache = CarrierCache(args.get('carrierCache'), 'godot')
    entry, original_index = main_carrier_entry(cache, pack, exe, config, font, built, edits,
                                               manifest, metadata, args, helpers)
    assist = args.get('assistEnabled')
    assist_receipt = None
    with tempfile.TemporaryDirectory(prefix='pinhao-godot-', dir=work.parent) as temp:
        temp = Path(temp)
        stage, reused = temp / 'pack', temp / 'reused-pack'
        timing.record('extract', extract_start, extract_bytes)
        main_proof = None
        if entry is not None:
            with timing.measure('verify') as phase:
                main_proof = entry.restore(reused)
                if main_proof is not None:
                    phase['bytes'] += reused.stat().st_size
        if main_proof is not None:
            write_start = perf_counter_ns()
            touched = set()
            chapter_members = {rel for members in godot.get('chapterPacks', {}).values() for rel in members}
            changed = copy_pack_edits(built, stage, {rel: digest for rel, digest in edits.items()
                                                     if rel in chapter_members}, helpers)
            chapter_edits = take_chapter_edits(game, stage, temp / 'chapters', changed,
                                               original_index, metadata, manifest, helpers)
            if main_proof.get('font'):
                inventory['font'] = {key: main_proof['font'][key] for key in ('family', 'file', 'sha256')}
            if main_proof.get('runtime'):
                inventory['runtime'] = main_proof['runtime']
        else:
            main_index = {'entries': []}
            if pack:
                with timing.measure('extract') as phase:
                    main_index = unpack(pack, stage, helpers)
                    phase['bytes'] += sum(row['bytes'] for row in main_index['entries'])
            else:
                stage.mkdir()
                copy_bypass(game, stage, inventory, timing, helpers)
            # Only edited source resources replace their compiled/remapped counterparts.
            write_start = perf_counter_ns()
            changed = copy_pack_edits(built, stage, edits, helpers)
            touched = {name for rel in edits for name in (rel, rel + '.remap')}
            line_targets = {row['file'] for row in args.get('adapterOverlayFiles', ())
                            if isinstance(row, dict) and 'allowedLineSpans' in row and isinstance(row.get('file'), str)}
            line_sources = godot_canvas_lines.verified_sources(work, manifest, helpers, line_targets) if line_targets else {}
            adapted = adapter_overlay.apply(stage, args, helpers, inventory, baseline_root=built,
                                            allow_recovered_source=True, line_sources=line_sources)
            for rel in adapted:
                Path(str(destination(stage, rel)) + '.remap').unlink(missing_ok=True)
                changed.add('res://' + rel)
                touched.add(rel)
            scenes = [godot.get('directMainScene'), *(scene for scene in godot.get('directScenes', ())
                                                    if not scene.get('binaryOverride'))]
            for scene in scenes:
                godot_direct_scene.stage_remap(stage, scene, changed, manifest, helpers)
                if scene and 'res://' + scene.get('editable', '') in changed:
                    touched.add(scene['original'] + '.remap')
            chapter_edits = take_chapter_edits(game, stage, Path(temp) / 'chapters', changed,
                                               main_index, metadata, manifest, helpers)
            godot_chapter_scene_build.stage_scene_edits(
                game, stage, Path(temp) / 'chapters', changed, metadata, manifest, chapter_edits, helpers)
            catalog = godot['messageCatalog']
            fallback_locales = godot.get('fallbackLocales', ())
            if godot['version'][0] == 4 and fallback_locales and catalog:
                if stage_fallback_messages(destination(work / 'baseline', catalog), destination(stage, catalog),
                                           manifest['files'][catalog]['sha256']):
                    touched.add('.pinhao/fallback-messages.json')
                else:
                    catalog = None
            needs_runtime = bool(catalog or font)
            configuration_file = (stage / config.name if config.name in adapted
                                  else built / config.name if (built / config.name).is_file() else config)
            configuration = configuration_file.read_text(encoding='utf-8-sig')
            if godot['version'][0] == 2:
                for key, remaps in godot.get('legacyRemaps', {}).items():
                    pairs = [value for index in range(0, len(remaps), 2) if remaps[index] not in changed
                             for value in remaps[index:index + 2]]
                    configuration = config_setting(configuration, 'remap', key, json.dumps(pairs, ensure_ascii=False))
            if needs_runtime:
                support = stage / '.pinhao'
                support.mkdir(exist_ok=True)
                font_name = 'font' + font.suffix.lower() if font else None
                if font:
                    shutil.copyfile(font, support / font_name)
                    inventory['font'] = {'family': helpers.font_family(font), 'file': '.pinhao/' + font_name,
                                         'sha256': helpers.digest_file(font)}
                    touched.add(inventory['font']['file'])
                (support / 'startup.gd').write_text(runtime_script(godot['version'][0], catalog, font_name,
                                                                   godot.get('hasNativeMessages', False),
                                                                   fallback_locales), encoding='utf-8')
                configuration = config_setting(configuration, 'autoload', 'PinHaoLocalization', '"*res://.pinhao/startup.gd"', first=True)
                inventory['runtime'] = '.pinhao/startup.gd'
                touched.add(inventory['runtime'])
            overlays = asset_overlay.entries(args, helpers)
            for rel, _ in overlays:
                target = destination(stage, rel)
                restored = source / rel
                if restored.is_file():
                    record = next(row for row in args['assetOverlayFiles'] if row['file'] == rel)
                    if record.get('sourceHash') and helpers.digest_file(restored) != record['sourceHash']:
                        raise helpers.WorkerError('ASSET_OVERLAY', 'Recovered Godot image baseline changed: ' + rel)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(restored, target)
            asset_overlay.apply(stage, args, helpers, inventory)
            for rel, png in overlays:
                texture = '.pinhao/images/' + hashlib.sha256(rel.encode('utf-8')).hexdigest()[:20] + '.tres'
                convert_image(exe, png, destination(stage, texture), godot['version'][0], Path(temp))
                touched.update((rel, texture, rel + '.remap'))
                if godot['version'][0] == 2:
                    original = godot.get('legacyRemaps', {}).get('all', [])
                    pairs = [value for index in range(0, len(original), 2) if original[index] not in changed
                             and original[index] not in ['res://' + name for name, _ in overlays]
                             for value in original[index:index + 2]]
                    for name, _ in overlays:
                        resource = '.pinhao/images/' + hashlib.sha256(name.encode('utf-8')).hexdigest()[:20] + '.tres'
                        pairs.extend(('res://' + name, 'res://' + resource))
                    configuration = config_setting(configuration, 'remap', 'all', json.dumps(pairs, ensure_ascii=False))
                else:
                    Path(str(destination(stage, rel)) + '.remap').write_text('[remap]\npath=' + json.dumps('res://' + texture) + '\n', encoding='utf-8')
            if needs_runtime or godot['version'][0] == 2 and overlays or helpers.digest_file(configuration_file) != helpers.digest_file(config):
                (stage / config.name).write_text(configuration, encoding='utf-8')
                (stage / ('engine.cfb' if godot['version'][0] == 2 else 'project.binary')).unlink(missing_ok=True)
                touched.update((config.name, 'project.binary'))
        timing.record('write', write_start, sum(path.stat().st_size for rel in touched
                                               if (path := destination(stage, rel)).is_file())
                      + sum(path.stat().st_size for changes, _ in chapter_edits.values()
                            for _, path in helpers.files_in(changes)))
        output.mkdir(parents=True)
        copied = copy_bypass(game, output, inventory, timing, helpers,
                             omitted=metadata['archives'], replacement_files=chapter_edits)
        launchers = [rel for rel, _ in copied if '/' not in rel and rel.lower().endswith('.exe')
                     and not re.search(r'console|crash|install|unins|setup|redist', rel, re.I)]
        if pack and godot['embedded']:
            target = output / pack.name
            launch = target
        elif pack:
            target = output / pack.name
            matching = next((name for name in launchers if Path(name).stem.casefold() == pack.stem.casefold()), None)
            launch = output / (matching or launchers[0]) if matching or launchers else None
        else:
            target = output / 'PinHaoGame.pck'
            launch = output / 'PinHaoGame.exe'
            with timing.measure('copy_tree', Path(configured_runtime).stat().st_size):
                shutil.copyfile(configured_runtime, launch)
        if launch is None:
            raise helpers.WorkerError('GODOT_RUNTIME_MISSING', 'Godot pack has no Windows game executable')
        if main_proof is not None:
            try:
                reused.replace(target)
            except OSError as error:
                if error.errno != errno.EXDEV:
                    raise
                shutil.copyfile(reused, target)
                if helpers.digest_file(target) != main_proof['sha256']:
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Copied cached Godot pack differs from verified bytes')
            inventory['excluded'].extend(main_proof['excluded'])
            expected = main_proof['members']
            assist_receipt = main_proof.get('assist') if assist is True else None
        else:
            with timing.measure('write'):
                packed_excluded = []
                for rel, path in helpers.files_in(stage):
                    if helpers.excluded(rel):
                        path.unlink()
                        packed_excluded.append(rel)
            inventory['excluded'].extend(packed_excluded)
            with tempfile.TemporaryDirectory(prefix='.pinhao-pack-', dir=output) as pending:
                candidate = Path(pending) / target.name

                def build_pack():
                    return pack_stage(stage, candidate, pack, godot, exe, timing, helpers)

                if assist is True:
                    expected, assist_receipt = pack_with_assist(stage, config, godot['version'][0], build_pack, timing, helpers)
                else:
                    expected = build_pack()
                candidate.replace(target)
            if assist_receipt and assist_receipt['enabled']:
                touched.update((*assist_receipt['memberReadback'], 'project.binary'))
            if (entry is not None and entry.key and (not assist_receipt or assist_receipt['enabled'])
                    and pack_preserves_members(pack, original_index, expected, touched)):
                packed_sha = helpers.digest_file(target)
                entry.seal(target, {'members': expected, 'excluded': packed_excluded, 'assist': assist_receipt,
                                    'font': inventory.get('font'), 'runtime': inventory.get('runtime'),
                                    'sha256': packed_sha}, expected_sha256=packed_sha)
        if chapter_edits:
            install_chapter_packs(cache, chapter_edits, game, output, exe, metadata, manifest, entry is not None, helpers)
            inventory['localizedChapterPacks'] = sorted(chapter_edits)
    inventory.update(status='assembled_structurally_checked', launchers=[launch.name],
                     pack=target.name, packFormat=godot['format'], godotVersion=godot['version'],
                     sourceOnly=False, packagedFiles=len(expected))
    if assist is False:
        assist_receipt = assist_readback(expected, {'status': 'disabled', 'requested': False,
                                                   'detail': '本次生成未开启游玩辅助。'}, config.name)
    if assist_receipt:
        inventory['godotAssistReceipt'] = assist_receipt
    inventory['godotAssemblyTiming'] = timing.report()
    helpers.json_write(output / 'PinHao-build-report.json', inventory)
    if args.get('share', True):
        release_notes.write_instructions(output, '本汉化成果由拼好汉化免费分享。',
                                         '切勿付费购买；如已付款，请联系交易平台申请退款。', f'启动 {launch.name} 即可游玩。')
    return {**inventory, 'carrierCacheReceipts': cache.receipts}
