"""Extract verified display entries and snapshot the resources that produced them."""
from __future__ import annotations

import copy
import hashlib
import posixpath
import shutil

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination
import private_paths
import unity_semantics
import unity_textasset_review
import unity_textasset_consumers
import unity_textasset_delimited
import unity_loose_chapters
from native_attempt import filesystem_path

from .carriers import ENGINE, UNITYPY_VERSION, carrier_kind
from .fields import PREFILTERED_NO_TEXT
from .review import collect_code_display_entries, collect_display_entry
from .schema import MissingMonoScript, TYPE_TREE_VERSION


def bundled_chapters(game, roots, sites, issues, helpers, attempt):
    owners = {}
    for site in sites:
        root, anchor, literal = site['dataRoot'], site.get('anchor'), site.get('relativePath')
        if root not in roots:
            continue
        relative = ''
        if isinstance(literal, str) and literal and anchor in ('dataPath', 'streamingAssetsPath'):
            name = literal.replace('\\', '/')
            if not name.startswith('/') and ':' not in name and '\0' not in name:
                base = root if anchor == 'dataPath' else root + '/StreamingAssets'
                relative = posixpath.normpath(posixpath.join(base, name))
        detail = None
        if not relative or relative in ('.', '..') or relative.startswith('../') or private_paths.excluded(relative):
            detail = '章节加载位置需要运行时确认。'
        else:
            try:
                path = helpers.clean_path(destination(game, relative))
                if path.is_file() and carrier_kind(path) == 'UnityFS':
                    actual = path.resolve().relative_to(game.resolve())
                    if actual.parts[0] in roots and actual.parts[0] != root:
                        detail = '章节位置属于其他 Unity 玩家目录。'
                    else:
                        owners.setdefault(actual.as_posix(), set()).add(root)
                else:
                    detail = '该位置缺少可读取的本地 UnityFS 章节包。'
            except (ValueError, OSError):
                detail = '该位置未能确认为可独立读取的游戏内常规文件。'
        if detail:
            message = f"{site['method']}（{relative or '动态路径'}）：{detail}"
            issues.append({'file': site['assemblyFile'], 'kind': 'unity_local_bundle_load', 'category': 'extraction-failure',
                           'detail': message})
            key = f"{site['assemblyFile']}:{site['method']}:{site['offset']}"
            attempt.resource(key, file=site['assemblyFile'], phase='locate_bundle', status='failed',
                             error={'code': 'UNITY_LOCAL_BUNDLE_UNRESOLVED', 'message': message})
    return {rel: sorted(values) for rel, values in owners.items()}


def _extract(game, work, info, helpers, args, attempt, *,
             schema_files, load_carrier, objects, native_entries, resolve_script):
    source = helpers.fresh(work.parent / (work.name + '-native-source'), (game, work))
    source.mkdir(parents=True)
    loaded, issues, native_hashes = {}, [], {}
    assemblies = {}
    roots = info.get('dataRoots', [])
    for root in roots:
        for path in schema_files(game, root, info):
            name = path.relative_to(game).as_posix()
            path = helpers.clean_path(path)
            target = destination(source, name)
            filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
            shutil.copyfile(filesystem_path(path), filesystem_path(target))
            assemblies[name] = helpers.digest_file(path)
    reader_report = unity_textasset_consumers.discover(source, assemblies)
    chapter_roots = bundled_chapters(game, roots, reader_report.get('bundleLoads', []), issues, helpers, attempt)
    carriers = dict.fromkeys([*info['carriers'], *sorted(chapter_roots)])
    for rel in carriers:
        attempt.resource(rel, file=rel, phase='load_carrier', status='unexamined')
    for rel in carriers:
        path = helpers.clean_path(destination(game, rel))
        input_hash = helpers.digest_file(path)
        try:
            loaded[rel] = load_carrier(path)
        except Exception as error:
            issues.append({'file': rel, 'kind': 'unity_carrier_adapter_required', 'detail': str(error)[:300]})
            attempt.resource(rel, phase='load_carrier', status='failed', inputSha256=input_hash,
                             error={'code': 'UNITY_CARRIER_UNREADABLE', 'message': str(error)})
            continue
        target = destination(source, rel)
        filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
        shutil.copyfile(filesystem_path(path), filesystem_path(target))
        native_hashes[rel] = input_hash
        attempt.resource(rel, phase='load_carrier', status='extracted_unverified', inputSha256=input_hash,
                         originalPreserved=True)
    collector = formats.Collector(source, ENGINE, 'json', int(args.get('batchSize', 120)))
    records, fonts, prefiltered_groups = {}, [], {}
    published_tables = set()
    reader_bindings = unity_textasset_delimited.resource_bindings(loaded, reader_report, info.get('dataRoots', []), game,
                                                                  published_tables=published_tables, issues=issues,
                                                                  bundle_roots=chapter_roots)
    schema_context = {'playerSourceRoot': game, 'dataRoots': roots, 'bundleDataRoots': chapter_roots, 'assemblyFilesSha256': assemblies, 'sourceLanguage': args.get('sourceLanguage'),
                      'textAssetContracts': reader_bindings, 'publishedTextAssets': published_tables}
    objectless = []
    for rel, (_, top) in sorted(loaded.items()):
        indexed = objects(top)
        if not indexed:
            objectless.append(rel)
        for key, obj in indexed.items():
            if obj.type.name == 'Font':
                try:
                    tree = obj.parse_as_dict()
                    if tree.get('m_FontData') and tree.get('m_FontSize') == 0:
                        fonts.append({'carrier': rel, 'object': key})
                    else:
                        issues.append({'file': rel, 'object': key, 'kind': 'static_or_external_font_requires_adapter'})
                except Exception:
                    issues.append({'file': rel, 'object': key, 'kind': 'font_typetree_required'})
                continue
            if obj.type.name not in ('TextAsset', 'TextMesh', 'MonoBehaviour'):
                continue
            element_contexts = {}
            try:
                tree, binding, entries, issue = native_entries(obj, rel, loaded, source, schema_context=schema_context,
                                                              location=(rel, key), element_contexts=element_contexts)
            except MissingMonoScript as error:
                issues.append({'file': rel, 'object': key, 'kind': 'unity_missing_script_reference', 'category': 'info',
                               'detail': str(error), 'originalBytesRetained': True, 'textContentsVerified': False})
                attempt.resource(rel + ':' + key, file=rel, object=key, phase='read_object', status='failed',
                                 error={'code': 'UNITY_SCRIPT_REFERENCE_MISSING', 'message': str(error)})
                continue
            except Exception as error:
                issues.append({'file': rel, 'object': key, 'kind': 'unity_typetree_adapter_required', 'detail': str(error)[:300]})
                attempt.resource(rel + ':' + key, file=rel, object=key, phase='read_object', status='failed',
                                 error={'code': 'UNITY_TYPETREE_REQUIRED', 'message': str(error)})
                continue
            if issue == PREFILTERED_NO_TEXT:
                # One auditable record per class family: it keeps the carrier, the reason and the
                # object count, so a skipped group is never silently dropped from coverage.
                script = resolve_script(obj, tree, rel, loaded) or {}
                signature = (rel, script.get('m_Namespace', ''), script.get('m_ClassName', ''), binding['prefiltered'])
                entry = prefiltered_groups.setdefault(signature, {
                    'file': rel, 'object': key, 'name': tree.get('m_Name', ''), 'kind': PREFILTERED_NO_TEXT,
                    'prefiltered': binding['prefiltered'], 'count': 0,
                    'script': {'assembly': script.get('m_AssemblyName', ''), 'namespace': signature[1], 'className': signature[2]}})
                entry['count'] += 1
                if binding.get('metadataFields'):
                    entry['metadataFields'] = binding['metadataFields']
                continue
            if issue:
                item = {'file': rel, 'object': key, 'name': tree.get('m_Name', ''), 'kind': issue}
                if issue in unity_textasset_review.KINDS:
                    if next(unity_textasset_review.language_fields(tree), None):
                        item.update(category='native-schema', detail=unity_textasset_review.REVIEW_GUIDANCE)
                    else:
                        item.update(kind='unity_language_table_values_unresolved', category='extraction-failure',
                                    detail='表中有语言列，未找到可供原生语言选择提交的正文。')
                if binding and binding.get('unresolvedSmartEntries'):
                    item.update(category='extraction-failure', entries=binding['unresolvedSmartEntries'],
                                detail='Check the original StringTable entry and its SmartFormat formatter.')
                if obj.type.name == 'TextAsset' and reader_report['contracts']:
                    item['readerEvidence'] = {'metadataKey': 'textAssetReaderEvidence',
                                              'contracts': len(reader_report['contracts']),
                                              'qualified': sum(item.get('displayQualified') is True for item in reader_report['contracts'])}
                if issue == 'custom_monobehaviour_display_schema_required':
                    script = resolve_script(obj, tree, rel, loaded)
                    if script:
                        item['script'] = {'assembly': script.get('m_AssemblyName', ''),
                                          'namespace': script.get('m_Namespace', ''), 'className': script.get('m_ClassName', '')}
                issues.append(item)
            if not entries:
                continue
            virtual = '__unity_text__/' + hashlib.sha256((rel + '\0' + key).encode()).hexdigest()[:24] + '.json'
            target = destination(source, virtual)
            core.write(target, {'entries': entries})
            file, _ = collector.document(target)
            records[file] = {'carrier': rel, 'object': key, 'type': obj.type.name, 'binding': binding}
            for index, entry in enumerate(entries):
                display = entry.get('displayBinding') or entry['kind'] in ('ui_text', 'dialogue', 'localized_string')
                syntax = entry.get('syntax') or ('unity_display' if display else 'formatted')
                collect_display_entry(collector, file, index, entry,
                              {'carrier': rel, 'object': key, 'asset': tree.get('m_Name', ''), 'field': entry['path'], 'type': obj.type.name,
                               **{name: entry[name] for name in ('language', 'key', 'branch') if name in entry}}, syntax, issues,
                              storage=binding['format'], element=element_contexts.get(tuple(entry['path'])))
    issues.extend(sorted(prefiltered_groups.values(), key=lambda item: (item['file'], item['script']['className'])))
    streaming = reader_report.get('streamingTables', [])
    loose_hashes = unity_loose_chapters.collect(
        game, collector, records, streaming, roots, assemblies, helpers, issues, collect_display_entry)
    for rel, digest in loose_hashes.items():
        attempt.resource(rel, file=rel, phase='read_chapter', status='extracted_unverified',
                         inputSha256=digest, originalPreserved=True)
    for issue in issues:
        if issue.get('kind') == 'unity_streaming_table_requires_review':
            rel = issue['file']
            attempt.resource(rel, file=rel, phase='read_chapter', status='failed',
                             error={'code': 'UNITY_CHAPTER_TABLE_UNRESOLVED', 'message': issue['detail']})
    handoff = args.get('allowEmpty') is True and (streaming or reader_report.get('bundleLoads'))
    if len(objectless) == len(loaded) and not loose_hashes and not handoff:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Unity resources contain no readable serialized object records')
    source_hashes = {**native_hashes, **assemblies, **loose_hashes}
    fingerprint = core.sha(core.serialized(source_hashes))
    metadata = {'schema': 'pinhao-native-unity-v1', 'engine': ENGINE, 'root': '.', 'sourceFiles': source_hashes,
                'sourceFingerprint': fingerprint, 'nativeSource': str(source), 'recordMap': records,
                'nativeFilesSha256': native_hashes, 'assemblyFilesSha256': assemblies, 'dataRoots': roots, 'bundleDataRoots': chapter_roots,
                'objectlessCarriers': objectless, 'streamingFilesSha256': loose_hashes,
                'fonts': fonts, 'issues': issues, 'unityPyVersion': UNITYPY_VERSION, 'typeTreeVersion': TYPE_TREE_VERSION}
    metadata['textAssetReaderEvidence'] = reader_report
    managed = unity_semantics.code_groups(source, metadata, helpers)
    metadata['issues'] = unity_semantics.code_issues(metadata, managed)
    collect_code_display_entries(collector, metadata, managed, helpers)
    metadata['nativeReviewCatalog'] = copy.deepcopy(metadata['issues'])
    import native_review
    metadata['issues'] = native_review.coverage_issues(metadata, managed)
    issues = metadata['issues']
    if not collector.units and args.get('allowEmpty') is not True:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Unity resources need a display-data schema; inspect TextAsset formats and typetree fields')
    collector.review.extend(issues)
    report = collector.finish(work, allow_empty=args.get('allowEmpty') is True)
    report['review_items'] = len(issues)
    helpers.json_write(work / 'review-required.json', issues)
    helpers.json_write(work / 'extraction-report.json', report)
    helpers.json_write(work / 'technical/product-source.json', metadata)
    helpers.json_write(work / 'image-inventory.json', [])
    helpers.json_write(work / 'dynamic-candidates.json', [])
    manifest, sheets = core.load_work(work)
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file']} for sheet in sheets.values() for row in sheet['units']]
    return {**report, 'engine': ENGINE, 'workDir': str(work), 'workspaceDir': str(work), 'manifestPath': str(work / 'manifest.json'),
            'sourceFingerprint': fingerprint, 'units': rows, 'reviewItems': issues, 'dynamicCandidates': [], 'images': [],
            'capabilities': helpers.capabilities(ENGINE)}
