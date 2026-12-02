"""Recover project sources and record translation units, provenance and coverage."""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import tempfile

import godot_canvas_lines
import godot_canvas_text
import godot_csv_chapters
import godot_csv_sources
import godot_dialogue_context as source_context
import godot_direct_scene
import godot_gettext
from godot_scene_bindings import translation_scenes
import godot_source_trace
import godot_spreadsheet
from rgss_archive import destination
import rpgmaker as core
import text_formats as formats

from .chapters import chapter_scene_target
from .dialogue import dialogue_resource_candidate, dialogue_resource_entries, native_text_document
from .literals import DISPLAY, DISPLAY_CALLS, call_arguments, script_literals, value_at
from .localization import message_catalog, translation_tables
from .pack import is_managed, legacy_remaps, pack_index, unpack_entry
from .scenes import configuration_entries, remove_instanced_button_proofs, scene_entries
from .scripts import display_wrappers, json_display_entries, script_entries


def extract_project(game, work, info, helpers, args, attempt, *, exe, run, chapter_sources):
    if not exe:
        raise helpers.WorkerError('CODEC_MISSING', 'GDRETools is required for Godot resources')
    source = helpers.fresh(work.parent / (work.name + '-native-source'), (game, work))
    source_files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(game) if not helpers.excluded(rel)}
    attempt.document['inputs'] = source_files
    attempt.save()
    pack = game / info['archives'][0] if info.get('packed') else None
    if pack:
        index = pack_index(pack, helpers.safe_member)
        for entry in index['entries']:
            attempt.resource(entry['file'], file=entry['file'], archive=info['archives'][0],
                             phase='recover', status='unexamined')
        try:
            detail = run(exe, ['--recover=' + str(pack), '--output=' + str(source)], attempt=attempt)
        finally:
            log = source / 'gdre_export.log'
            if log.is_file():
                attempt.log('gdre_export.log', helpers.clean_path(log).read_bytes())
            attempt.recovered_files(source)
        for entry in index['entries']:
            rel = entry['file']
            aliases = [rel]
            if Path(rel).suffix.lower() in ('.gdc', '.gde'):
                aliases.append(str(Path(rel).with_suffix('.gd')).replace('\\', '/'))
            elif Path(rel).suffix.lower() in ('.scn', '.res'):
                aliases.append(str(Path(rel).with_suffix('.tscn' if rel.endswith('.scn') else '.tres')).replace('\\', '/'))
            recovered = next((name for name in aliases if (source / name).is_file()), None)
            attempt.resource(rel, status='extracted_unverified' if recovered else 'not_recovered',
                             recoveredFile=recovered, originalPreserved=True)
        configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
        if not configuration.is_file():
            raise helpers.WorkerError('GODOT_RECOVERY_FAILED', 'Godot project configuration was not recovered')
        (source / 'gdre_export.log').unlink(missing_ok=True)
    else:
        shutil.copytree(game, source)
        legacy = not (source / 'project.godot').is_file()
        config = (source / ('engine.cfg' if legacy else 'project.godot')).read_text(encoding='utf-8-sig')
        feature = re.search(r'config/features\s*=\s*(?:PackedStringArray|PoolStringArray)\("(\d+)\.(\d+)', config)
        major, minor = map(int, feature.groups()) if feature else (2, 1) if legacy else (4, 0) if 'config_version=5' in config else (3, 0)
        index = {'format': 2 if major == 4 else 1 if major == 3 else 0, 'version': [major, minor, 0]}
        detail = ''
    collector = formats.Collector(source, 'Godot', 'spans', int(args.get('batchSize', 120)))
    configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
    config_file, config_text = collector.document(configuration)
    configuration_entries(config_text, collector, config_file)
    direct_scenes = godot_direct_scene.recover_main(
        pack, index, source, config_text, collector, helpers, exe, run, unpack_entry,
        additional_archives=(rel for rel in source_files if rel.lower().endswith('.pck')
                             and rel not in info.get('archives', ())),
        read_index=pack_index, script_literals=script_literals)
    scene_by_editable = {scene['editable']: scene for scene in direct_scenes}
    direct_members = {}
    for scene in direct_scenes:
        if scene['archive'] not in info['archives']:
            direct_members.setdefault(scene['archive'], set()).add(scene['original'])
    csv_sources = godot_csv_sources.TableSources(
        game, source, pack, index, helpers, source_files, pack_index) if index['version'][0] == 4 else None
    chapters, chapter_remaps, chapter_issues, chapter_archives, chapter_catalogs = chapter_sources(
        game, source, index, info.get('additionalArchives', []), helpers,
        game_files=source_files, direct_members=direct_members, csv_sources=csv_sources)
    chapter_by_member = {name: archive for archive, names in chapters.items() for name in names}
    messages, documents, candidates = {}, [], []
    dialogue_resources = set()
    for path in sorted(source.rglob('*')):
        if not path.is_file():
            continue
        rel = path.relative_to(source).as_posix()
        if not native_text_document(rel) or helpers.excluded(rel):
            continue
        declared = False
        if rel.startswith('.godot/'):
            try:
                preview = formats.decode_source(path.read_bytes())[0]
            except UnicodeError:
                continue
            if not dialogue_resource_candidate(preview):
                continue
            declared = True
        file, text = collector.document(path)
        documents.append((path, file, text))
        if path.suffix.lower() == '.tres' and (declared or dialogue_resource_candidate(text)):
            dialogue_resources.add(rel)
    wrappers = display_wrappers([text for path, _, text in documents if path.suffix.lower() == '.gd'])
    provenance = godot_source_trace.analyze(documents, script_literals, value_at, DISPLAY, DISPLAY_CALLS)
    canvas_sites = {}
    if index['version'][0] == 4:
        translation_calls = any(godot_gettext.TRANSLATION_CALL.search(code) for _, code in provenance.lexed.values())
        chapter_reads = any(re.search(r'\.\s*get_csv_line\s*\(', code) for _, code in provenance.lexed.values())
        canvas_calls = any(godot_canvas_text.DRAW_METHOD.search(code) for _, code in provenance.lexed.values())
        if translation_calls or chapter_reads or canvas_calls:
            bindings = dict(provenance.documents)
            for file in provenance.lexed:
                uid_file = helpers.clean_path(source / (file + '.uid'))
                if uid_file.is_file() and uid_file.stat().st_size <= 128:
                    bindings[file + '.uid'] = uid_file.read_bytes().decode('ascii', errors='replace')
            scene_nodes = {} if canvas_calls else None
            startup, main, scenes, edges = translation_scenes(config_text, bindings, provenance, collector.review,
                                                              chapter_owners=chapter_by_member, scene_nodes=scene_nodes)
            if canvas_calls:
                canvas_sites = godot_canvas_text.sites(scene_nodes, provenance.lexed, call_arguments)
    for path, file, text in documents:
        if path.suffix.lower() == '.gd':
            candidates.extend(script_entries(text, collector, file, messages, wrappers, provenance, canvas_sites.get(file)))
        elif path.suffix.lower() == '.json':
            try:
                candidates.extend(json_display_entries(text, collector, file, provenance))
            except (ValueError, RecursionError) as error:
                collector.review.append({'file': file, 'kind': 'godot_json_resource', 'message': str(error)[:300]})
        elif path.suffix.lower() == '.tres' and file in dialogue_resources:
            try:
                dialogue_resource_entries(text, collector, file)
            except ValueError as error:
                collector.review.append({'file': file, 'kind': 'godot_dialogue_resource',
                                         'category': 'extraction-failure',
                                         'message': 'DialogueResource 结构无法安全解析，已保留原数据：' + str(error)[:240]})
        elif file.startswith('.godot/'):
            # Import-cache members that are not DialogueResource stay in their original bytes.
            continue
        else:
            scene_entries(text, collector, file, index['version'][0])
    remove_instanced_button_proofs(documents, collector.units.values())
    native_messages, fallback_locales = set(), set()
    compiled_csv = set()
    if index['version'][0] == 4:
        compiled_csv, recovered_keys = godot_spreadsheet.spreadsheet_sources(source, helpers)
        def read_table(rel):
            return csv_sources.read(rel, compiled_csv, chapters, chapter_by_member)
        if canvas_sites:
            godot_canvas_lines.record(candidates, provenance, scene_nodes, collector, read_table)
        identities = {(key, '') for key in recovered_keys} | {identity[:2] for identity in messages}
        def prepare_catalog(rel):
            if rel not in chapter_catalogs:
                return
            archive, entry = chapter_catalogs[rel]
            with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
                verified = Path(scratch) / 'catalog'
                with destination(game, archive).open('rb') as stream:
                    unpack_entry(stream, entry, verified)
                target = destination(source, rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                verified.rename(target)
            chapters.setdefault(archive, []).append(rel)
            chapter_by_member[rel] = archive

        if chapter_reads:
            import godot_csv_readers
            mounted = startup.union(*scenes.values())
            readers = godot_csv_readers.contracts(provenance, mounted)
            csv_sources.prepare(reader['relativePath'] for reader in readers if reader['displayQualified'])
            found = godot_csv_chapters.collect(collector, readers, read_table)
            csv_sources.resolve_reviews(found, chapter_by_member, chapter_issues)
            candidates = [item for item in candidates if not
                          (item['kind'] == 'godot_missing_resource' and item.get('resource') in found)]
        if translation_calls:
            native_messages, fallback_locales = godot_gettext.collect_scenes(
                config_text, collector, helpers, provenance.lexed, provenance.documents, startup, main, scenes, edges,
                messages, prepare_catalog=prepare_catalog, identities=identities)
        else:
            native_messages = godot_gettext.collect(config_text, collector, helpers,
                                                    prepare_catalog=prepare_catalog, identities=identities)
    current = translation_tables(source, messages, collector, native_messages, compiled_csv, excluded=helpers.excluded)
    # A generated Translation would mask the native resource's locale, context and plural selectors.
    messages = {k: locations for k, locations in messages.items() if k[:2] not in native_messages}
    message_catalog(source, collector, messages, current)
    recovery_summary = {name: int(match[1]) for name, pattern in (
        ('failedConversions', r'Failed conversions:\s+(\d+)'),
        ('scriptsNotDecompiled', r'Scripts not decompiled:\s+(\d+)'))
        if (match := re.search(pattern, detail))}
    attempt.document['recoverySummaryCounts'] = recovery_summary
    attempt.save()
    if re.search(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail):
        collector.review.append({'kind': 'godot_recovery_partial', 'message': 'Some compiled resources need a recovery recipe',
                                 'diagnosticArtifactId': attempt.id})
    managed = [rel for rel, path in helpers.files_in(game)
               if path.suffix.lower() in ('.cs', '.csproj') or path.suffix.lower() == '.dll' and is_managed(path)]
    if managed:
        collector.review.append({'kind': 'godot_managed_code', 'files': managed,
                                 'message': 'Scene and translation resources are writable; managed-only literals retain their assembly'})
    collector.review.extend(chapter_issues)
    for item in collector.review:
        member = item.get('file')
        if member in chapter_catalogs and item.get('kind') in (
                'godot_mo_unresolved', 'godot_po_unresolved', 'godot_compiled_translation_unresolved'):
            # Give the investigation the original physical PCK, even if recovery produced no usable file.
            item.update(file=chapter_catalogs[member][0], members=[member], memberCount=1,
                        reasonKind=item['kind'], kind='godot_additional_packs',
                        message='章节语言表需要核对：' + str(item.get('detail', member)))
    for unit in collector.units.values():
        if unit['file'] in chapter_by_member:
            for context in unit['contexts']:
                context['carrier'] = chapter_by_member[unit['file']]
        elif unit['file'] in scene_by_editable:
            scene = scene_by_editable[unit['file']]
            for context in unit['contexts']:
                context.update(carrier=scene['archive'], member=scene['original'])
    main_scene_remaps = source_context.pack_scene_origins(
        pack, index.get('entries', ()), lambda raw: chapter_scene_target(raw, helpers))
    source_context.bind_origins(collector.units.values(), source_files, pack.name if pack else None,
                                attempt.resources.values(), chapter_by_member, scene_by_editable,
                                main_scene_remaps, chapter_remaps)
    report = collector.finish(work, allow_empty=args.get('allowEmpty') is True)
    manifest, sheets = core.load_work(work)
    fingerprint = core.sha(core.serialized(source_files))
    configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
    remaps = legacy_remaps(pack, index, source) if index['version'][0] == 2 else {}
    helpers.json_write(work / 'technical/product-source.json', {
        'schema': 'pinhao-native-source-v1', 'engine': 'Godot', 'root': '.',
        'sourceFiles': source_files, 'sourceFingerprint': fingerprint, 'packed': bool(pack),
        'nativeSource': str(source), 'archives': info.get('archives', []),
        'godot': {'format': index['format'], 'version': index['version'],
                  'configuration': configuration.name,
                  'additionalArchives': chapter_archives,
                  'chapterPacks': chapters,
                  'chapterRemaps': chapter_remaps,
                  'directScenes': direct_scenes,
                  'legacyRemaps': remaps,
                  'embedded': bool(info.get('embedded')), 'configurationSha256': helpers.digest_file(configuration),
                  'messageCatalog': '.pinhao/messages.json' if messages else None,
                  'hasNativeMessages': bool(native_messages) or
                                       any(meta.get('format') in ('godot_optimized', 'godot_translation')
                                           for meta in collector.meta.values()),
                  'fallbackLocales': sorted(fallback_locales),
                  'recoverySummaryCounts': recovery_summary,
                  'recoveryWarnings': len(re.findall(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail))}})
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file']}
            for sheet in sheets.values() for row in sheet['units']]
    original_paths = {entry['file'] for entry in index.get('entries', [])}
    aliases = {path[6:] for items in remaps.values() for path in items[::2] if path.startswith('res://')}
    images = [{'file': rel, 'kind': 'image_candidate', 'writable': False}
              for rel, path in helpers.files_in(source) if path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp')
              and not rel.startswith(('.godot/', '.import/', '.autoconverted/')) and not helpers.excluded(rel)
              and (not pack or rel in original_paths or rel + '.import' in original_paths
                   or rel + '.remap' in original_paths or rel in aliases)]
    helpers.json_write(work / 'image-inventory.json', images)
    resources = []
    unresolved = [item for item in candidates
                  if item.get('classification', 'display_unresolved') in ('display_unresolved', 'adapter_required')]
    candidate_files = {item['file'] for item in unresolved}
    image_files = {item['file'] for item in images}
    direct_files = set(scene_by_editable) | {scene['original'] for scene in direct_scenes}
    for rel, path in helpers.files_in(source):
        if rel.startswith(('.import/', '.autoconverted/', '.pinhao/')) or helpers.excluded(rel):
            continue
        if rel.startswith('.godot/') and rel not in dialogue_resources:
            continue
        if rel in direct_files:
            continue
        units = collector.counts[rel]
        preserved = path.suffix.lower() in ('.wav', '.ogg', '.mp3', '.flac', '.ttf', '.otf', '.woff', '.woff2',
                                           '.gdshader', '.shader', '.glsl')
        if rel in dialogue_resources:
            status = ('display_candidates' if rel in candidate_files else
                      'extracted' if units else 'text_scanned')
        else:
            status = ('display_candidates' if rel in candidate_files else 'text_extracted' if units
                      else 'text_scanned' if rel in collector.files else 'image_candidate' if rel in image_files
                      else 'asset_preserved' if preserved else 'format_unclassified')
        resources.append({'file': rel, 'bytes': path.stat().st_size, 'status': status, 'units': units,
                          **({'dialogueResource': True} if rel in dialogue_resources else {}),
                          **({'archive': chapter_by_member[rel]} if rel in chapter_by_member else {})})
    for scene in direct_scenes:
        original, editable, archive = scene['original'], scene['editable'], scene['archive']
        units = collector.counts[editable]
        status = 'text_extracted' if units else 'text_scanned'
        key = original if archive in info['archives'] else archive + '::' + original
        attempt.resource(key, file=original, archive=archive, status=status, recoveredFile=editable, units=units)
        resources.append({'file': original, 'archive': archive, 'recoveredFile': editable,
                          'status': status, 'units': units, 'originalPreserved': True})
    recovered_paths = {row['file'] for row in resources}
    for member, (archive, entry) in chapter_catalogs.items():
        if member not in recovered_paths:
            resources.append({'file': member, 'archive': archive, 'bytes': entry['bytes'], 'units': 0,
                              'status': 'format_unclassified', 'originalPreserved': True})
    for entry in index.get('entries', []):
        if entry['file'] not in recovered_paths:
            record = attempt.resources[entry['file']]
            resources.append({'file': entry['file'], 'status': 'format_unclassified', 'units': 0,
                              'recoveryStatus': record['status'], 'recoveredFile': record.get('recoveredFile'),
                              'originalPreserved': True, 'diagnosticArtifactId': attempt.id})
    coverage = {'schema': 'pinhao-extraction-coverage-v1', 'engine': 'Godot',
                'resources': resources, 'units': len(rows), 'dynamicCandidates': len(candidates),
                'unresolvedCandidates': len(unresolved),
                'recoverySummaryCounts': recovery_summary,
                'structuralRecoveryWarnings': len(re.findall(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail))}
    helpers.json_write(work / 'extraction-coverage.json', coverage)
    helpers.json_write(work / 'dynamic-candidates.json', candidates)
    return {**report, 'engine': 'Godot', 'workDir': str(work), 'workspaceDir': str(work),
            'manifestPath': str(work / 'manifest.json'), 'sourceFingerprint': fingerprint,
            'units': rows, 'reviewItems': collector.review, 'dynamicCandidates': candidates, 'images': images,
            'coverage': coverage,
            'capabilities': helpers.capabilities('Godot')}
