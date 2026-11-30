"""WOLF native adapter using the MIT-licensed WolfTL command-line codec."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import rpgmaker as native
import text_formats
from native_cleanup import temporary_directory
import wolf_encoding
from rgss_archive import destination


def executable(root):
    configured = os.environ.get('PINHAO_WOLFTL')
    paths = [Path(configured)] if configured else []
    paths.extend((Path(root) / 'local' / 'dependencies' / 'wolftl' / 'WolfTL.exe',
                  Path(__file__).parent / 'vendor' / 'wolftl' / 'WolfTL.exe'))
    return next((path.resolve() for path in paths if path.is_file()), None)


def archive_executable(root):
    configured = os.environ.get('PINHAO_UBERWOLF')
    paths = [Path(configured)] if configured else []
    paths.extend((Path(root) / 'local' / 'dependencies' / 'uberwolf' / 'UberWolfCli.exe',
                  Path(__file__).parent / 'vendor' / 'uberwolf' / 'UberWolfCli.exe'))
    return next((path.resolve() for path in paths if path.is_file()), None)


def archives(game):
    result = []
    for folder in (Path(game), Path(game) / 'Data'):
        for path in sorted(folder.glob('*.wolf')):
            if path.is_file():
                result.append(path)
    return result


def unpack_source(game, output, exe, helpers):
    output.mkdir(parents=True)
    packed = archives(game)
    # UberWolf skips a whole archive when its target directory already exists.
    # Decode the main archives first, then Data subarchives in a fresh directory.
    for parent in (game, game / 'Data'):
        group = [path for path in packed if path.parent == parent]
        if not group:
            continue
        with temporary_directory(prefix='wolf-archives-', dir=output.parent) as scratch:
            stage = Path(scratch)
            for name in ('Game.exe', 'GamePro.exe'):
                if (game / name).is_file():
                    shutil.copyfile(game / name, stage / name)
            inputs = []
            for path in group:
                target = stage / path.relative_to(game)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
                inputs.append(target)
            # Keep argv[0] ASCII for the codec's subprocess on Windows.
            result = subprocess.run([exe.name, *map(str, inputs)], executable=str(exe), cwd=stage,
                                    capture_output=True, timeout=900,
                                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            if result.returncode:
                detail = (result.stderr or result.stdout).decode('utf-8', errors='replace')[-1200:]
                raise ValueError('UberWolf archive decoding failed: ' + detail)
            for archive in inputs:
                decoded = archive.with_suffix('')
                if not decoded.is_dir() or helpers.linked(decoded):
                    raise ValueError('UberWolf did not decode archive: ' + archive.name)
                for _, path in helpers.files_in(decoded):
                    target = destination(output, path.relative_to(stage).as_posix())
                    target.parent.mkdir(parents=True, exist_ok=True)
                    path.replace(target)
    # Existing loose overrides remain authoritative in a previously unpacked edition.
    if (game / 'Data').is_dir():
        for rel, path in helpers.files_in(game / 'Data'):
            if path.suffix.lower() == '.wolf' or helpers.excluded(rel):
                continue
            target = destination(output / 'Data', rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
    for _ in helpers.files_in(output):
        pass
    if not (output / 'Data' / 'BasicData' / 'Game.dat').is_file():
        raise ValueError('WOLF archive did not produce Data/BasicData/Game.dat')
    return output


def tool(exe, data, output, mode):
    help_result = subprocess.run([str(exe), '--help'], capture_output=True, timeout=30)
    modern = b'--create' in help_result.stdout
    command = ([str(exe), str(data), str(output), '--' + mode] if modern
               else [str(exe), str(data), str(output), mode])
    result = subprocess.run(command, capture_output=True, timeout=900,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        detail = (result.stderr or result.stdout).decode('utf-8', errors='replace')[-1500:]
        raise ValueError('WolfTL native ' + mode + ' failed: ' + detail)
    if mode == 'create' and not (output / 'dump').is_dir():
        raise ValueError('WolfTL did not create the native export tree')
    if mode == 'patch' and not (output / 'patched' / 'data').is_dir():
        raise ValueError('WolfTL did not produce native patched Data')


def resources(data, helpers):
    if data.is_dir():
        for rel, path in helpers.files_in(data):
            if helpers.excluded('Data/' + rel):
                continue
            if path.suffix.lower() == '.mps' or (path.parent == data / 'BasicData'
                                                  and path.suffix.lower() in ('.dat', '.project')):
                yield 'Data/' + rel, path


def map_projection(exe, data, output, mode, helpers, selected=None):
    """WolfTL reads maps recursively, but identifies map JSON only by basename."""
    inputs = list(resources(data, helpers))
    if selected is not None:
        inputs = [(rel, path) for rel, path in inputs if rel in selected
                  or rel in ('Data/BasicData/Game.dat', 'Data/BasicData/CommonEvent.dat')]
    maps = sorted(path.relative_to(data) for _, path in inputs if path.suffix.lower() == '.mps')
    # In the codec view, every map has an independent name regardless of its original folder.
    with temporary_directory(prefix='wolf-map-view-', dir=output.parent) as scratch:
        root = Path(scratch)
        view, codec_work = root / 'Data', root / 'codec'
        (view / 'BasicData').mkdir(parents=True)
        for _, path in inputs:
            if path.suffix.lower() != '.mps':
                shutil.copyfile(path, view / 'BasicData' / path.name)
        aliases = {rel: f'map-{index}.mps' for index, rel in enumerate(maps)}
        (view / 'MapData').mkdir()
        omitted = set()
        if mode == 'patch':
            source = output / 'dump'
            dump = codec_work / 'dump'
            shutil.copytree(source, dump, ignore=lambda folder, _: ['mps'] if Path(folder) == source else [])
            for section in ('db', 'common', 'mps'):
                (dump / section).mkdir(parents=True, exist_ok=True)
            for rel, alias in aliases.items():
                projected = source / 'mps' / rel.with_suffix('.json')
                if projected.is_file():
                    shutil.copyfile(projected, dump / 'mps' / Path(alias).with_suffix('.json'))
                else:
                    omitted.add(rel)
        for rel, alias in aliases.items():
            if rel not in omitted:
                shutil.copyfile(data / rel, view / 'MapData' / alias)
        tool(exe, view, codec_work, mode)
        if mode == 'create':
            dump = codec_work / 'dump'
            indexed = root / 'indexed'
            # Keep the map's stable physical path in the workbench, never the private codec id.
            if (dump / 'mps').is_dir():
                (dump / 'mps').rename(indexed)
            for rel, alias in aliases.items():
                original = indexed / Path(alias).with_suffix('.json')
                if not original.is_file():
                    # The codec can skip an unreadable map while reporting success.
                    omitted.add(rel)
                    continue
                target = dump / 'mps' / rel.with_suffix('.json')
                target.parent.mkdir(parents=True, exist_ok=True)
                original.replace(target)
            output.mkdir(parents=True, exist_ok=True)
            dump.rename(output / 'dump')
        else:
            patched = codec_work / 'patched' / 'data'
            indexed = root / 'indexed'
            if (patched / 'MapData').is_dir():
                (patched / 'MapData').rename(indexed)
            for rel, alias in aliases.items():
                target = patched / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                if rel in omitted:
                    shutil.copyfile(data / rel, target)
                else:
                    (indexed / alias).replace(target)
            (output / 'patched').mkdir(parents=True)
            shutil.move(str(patched), str(output / 'patched' / 'data'))
        return sorted('Data/' + rel.as_posix() for rel in omitted)


def add_database(collector, file, doc):
    # Only fields whose schema explicitly labels display names/descriptions/messages
    # are writable. Editor labels, resources, variable keys and expressions stay fixed.
    display = re.compile(r'(?:名前|名称|説明|文章|メッセージ|表示名|^name$|^description$|^message$)', re.I)
    excluded = re.compile(r'(?:ファイル|画像|音声|パス|変数|コモン|filename|path|variable|script)', re.I)
    for type_index, category in enumerate(doc.get('types', [])):
        if not isinstance(category, dict):
            continue
        for row_index, row in enumerate(category.get('data', [])):
            if not isinstance(row, dict):
                continue
            for field_index, field in enumerate(row.get('data', [])):
                if not isinstance(field, dict):
                    continue
                label = field.get('name', '')
                value = field.get('value')
                if isinstance(value, str) and display.search(label) and (label.lower() == 'description' or not excluded.search(label)):
                    collector.add(file, ['types', type_index, 'data', row_index, 'data', field_index, 'value'],
                                  value, 'database_display', {'type_index': type_index, 'record': row_index,
                                                              'field': field_index, 'field_label': label}, 'wolf')


def extract(game, work, exe, helpers, batch_size=120):
    game, work = Path(game), Path(work)
    source_files = {rel: helpers.digest_file(path) for rel, path in resources(game / 'Data', helpers)}
    packed = archives(game)
    for path in packed:
        source_files[path.relative_to(game).as_posix()] = helpers.digest_file(path)
    if not source_files:
        raise ValueError('WOLF native Data must be unpacked before extraction')
    with temporary_directory(prefix='pinhao-wolf-export-', dir=work.parent) as temp:
        source = game
        if packed:
            unpacker = archive_executable(helpers.ROOT)
            if not unpacker:
                raise ValueError('UberWolf archive codec is required')
            source = unpack_source(game, Path(temp) / 'native-source', unpacker, helpers)
        exported = Path(temp) / 'export'
        missing_maps = map_projection(exe, source / 'Data', exported, 'create', helpers)
        collector = text_formats.Collector(exported / 'dump', 'WOLF', 'json', batch_size)
        collector.review.extend({'file': rel, 'kind': 'wolf_map_unreadable',
                                 'message': 'WOLF 地图未能解析，需继续检查地图事件中的对白。'}
                                for rel in missing_maps)
        for path in sorted((exported / 'dump').rglob('*.json')):
            file, doc = collector.document(path)
            text_formats.wolf_entries(doc, collector, file)
            if file.startswith('db/') and isinstance(doc, dict):
                add_database(collector, file, doc)
            elif file == 'Game.json' and isinstance(doc, dict):
                for key in ('TitlePlus', 'StartUpMsg', 'TitleMsg'):
                    if isinstance(doc.get(key), str):
                        collector.add(file, [key], doc[key], 'system_text', {'field': key}, 'wolf')
                collector.review.append({'file': file, 'field': 'Title', 'kind': 'game_title_save_identity', 'editable': False})
        report = collector.finish(work, allow_empty=bool(missing_maps))
        if packed:
            saved_source = work / 'native-source'
            if not source.resolve().is_relative_to(Path(temp).resolve()) or not saved_source.resolve().is_relative_to(work.resolve()):
                raise ValueError('Invalid native staging move')
            shutil.move(str(source), str(saved_source))
            source = saved_source
    native_files = {}
    for rel, path in resources(source / 'Data', helpers):
        dest = destination(work / 'native-baseline', rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
        native_files[rel] = helpers.digest_file(dest)
    fingerprint = native.sha(native.serialized(source_files))
    metadata = {'schema': 'pinhao-native-source-v1', 'engine': 'WOLF', 'root': '.',
                'sourceFiles': source_files, 'sourceFingerprint': fingerprint, 'packed': bool(packed),
                'nativeFiles': native_files, 'nativeSource': str(source) if packed else None,
                'additionalSourceRoots': [str((work / 'baseline').resolve())],
                'archives': [path.relative_to(game).as_posix() for path in packed],
                'codec': 'WolfTL', 'codecSha256': helpers.digest_file(exe)}
    manifest, sheets = native.load_work(work)
    metadata['wolfResources'] = resource_records(work, native_files, metadata['codecSha256'], manifest)
    helpers.json_write(work / 'technical' / 'product-source.json', metadata)
    images = [{'file': rel, 'status': 'unreviewed_image'} for rel, path in helpers.files_in(source)
              if path.suffix.lower() in ('.png', '.jpg', '.bmp', '.webp') and not helpers.excluded(rel)]
    helpers.json_write(work / 'image-inventory.json', images)
    helpers.json_write(work / 'dynamic-candidates.json', [])
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file'],
             'targets': manifest['units'][row['id']]['targets']}
            for sheet in sheets.values() for row in sheet['units']]
    return {**report, 'engine': 'WOLF', 'workDir': str(work), 'workspaceDir': str(work),
            'manifestPath': str(work / 'manifest.json'), 'sourceFingerprint': fingerprint,
            'units': rows, 'reviewItems': native.read(work / 'review-required.json'),
            'dynamicCandidates': [], 'images': images,
            'capabilities': {'extract': True, 'nativeBuild': True, 'assemble': True, 'font': True,
                             'oldDefaultNames': False, 'dynamicCandidates': False, 'runtimeVerified': False}}


def resource_records(work, hashes, codec_sha, manifest):
    projection = native.verified_baseline(work, manifest).get('Game.json')
    settings = native.parse_json(projection) if projection is not None else None
    return wolf_encoding.registry(work / 'native-baseline', hashes, codec_sha, manifest['files'], settings)


def check_native_baseline(work, exe, helpers, game=None):
    path = work / 'technical' / 'product-source.json'
    metadata = native.read(path)
    if metadata['engine'] != 'WOLF' or not exe or helpers.digest_file(exe) != metadata['codecSha256']:
        raise ValueError('WOLF native codec identity changed')
    if game:
        helpers.source_unchanged(game, metadata)
        current = {rel for rel, _ in resources(game / 'Data', helpers)}
        current.update(p.relative_to(game).as_posix() for p in archives(game))
        if current != set(metadata['sourceFiles']):
            raise ValueError('WOLF original native resource set changed')
    baseline = work / 'native-baseline'
    hashes = metadata.get('nativeFiles', metadata['sourceFiles'])
    if set(hashes) != {rel for rel, _ in resources(baseline / 'Data', helpers)}:
        raise ValueError('WOLF frozen native resource set changed')
    for rel, expected in hashes.items():
        if helpers.digest_file(destination(baseline, rel)) != expected:
            raise ValueError('WOLF native baseline changed: ' + rel)
    manifest, _ = native.load_work(work)
    records = resource_records(work, hashes, metadata['codecSha256'], manifest)
    if 'wolfResources' in metadata:
        if metadata['wolfResources'] == records:
            return metadata
        rel = wolf_encoding.LEGACY_GAME_DAT
        legacy = records.get(rel, {})
        previous = dict(legacy)
        if (not previous.pop('legacyGameDat', False)
                or metadata['wolfResources'] != {**records, rel: {**previous, 'encoding': None}}):
            raise ValueError('WOLF frozen resource encoding evidence changed')
    # Only the exact old registry or an absent registry can be upgraded.
    metadata['wolfResources'] = records
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(native.serialized(metadata))
            tmp.close()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    return metadata


def verify_dump(expected, actual):
    expected_names = {path.relative_to(expected).as_posix() for path in expected.rglob('*.json')}
    actual_names = {path.relative_to(actual).as_posix() for path in actual.rglob('*.json')}
    if expected_names != actual_names:
        raise ValueError('WOLF native re-export files differ from the accepted display projection')
    for rel in sorted(expected_names):
        before, after = native.read(expected / rel), native.read(actual / rel)
        if json.dumps(before, sort_keys=True) != json.dumps(after, sort_keys=True):
            raise ValueError('WOLF native re-export changed protected structure: ' + rel)


def projection_hashes(dump):
    return {p.relative_to(dump).as_posix(): native.sha(json.dumps(native.read(p), sort_keys=True).encode('utf-8'))
            for p in dump.rglob('*.json')}


def check_decisions(translations, manifest, records):
    for change in translations or ():
        if 'wolfExportDecision' not in change:
            continue
        ident = change.get('legacyId', change.get('id'))
        unit = manifest['units'][ident]
        decision = change['wolfExportDecision']
        binding = wolf_encoding.binding(unit, records)
        keys = ['file', 'targets', 'resourceSha256', 'codecSha256']
        if 'pairSha256' in binding:
            keys.append('pairSha256')
        if (not isinstance(decision, dict) or any(decision.get(k) != binding[k] for k in keys)
                or decision.get('sourceHash') != native.sha(unit['source'].encode('utf-8'))
                or change['translation'] != unit['source']):
            raise ValueError('WOLF export decision no longer matches the source or resource: ' + ident)


def inspect_edits(manifest, editable, dump, records, helpers):
    changed, issues, documents, rejected_files = set(), [], {}, set()
    for name in manifest['sheets']:
        for row in native.read(editable / name)['units']:
            unit = manifest['units'][row['id']]
            if row['translation'] == unit['source']:
                continue
            bound = wolf_encoding.binding(unit, records)
            changed.add(bound['physicalFile'])
            file = unit['file']
            if file not in documents:
                documents[file] = native.read(dump / file)
            doc = documents[file]
            for index, target in enumerate(unit['targets']):
                # native.build has already restored every protected token here.
                loss = wolf_encoding.losses(native.at(doc, target), bound['encoding'], bound['codecSha256'])
                if not loss:
                    continue
                positions = wolf_encoding.editor_positions(row['translation'], unit['controls'])
                for char in loss:
                    char['editorOffset'] = positions[char['offset']]
                issues.append({**bound, 'legacyId': row['id'], 'pointer': wolf_encoding.pointer(target),
                               'location': wolf_encoding.location(doc, target, unit), 'context': unit['contexts'][0],
                               'characters': loss, 'reason': '该资源编码无法原样保存所列字符'})
                # Never submit a lossy string to WolfTL. Use the original only in
                # the private structural check; any issue prevents delivery.
                native.put(doc, target, native.restore(unit['source'], unit)[index])
                rejected_files.add(file)
    for file in rejected_files:
        helpers.json_write(dump / file, documents[file])
    return changed, issues


def patch_group(exe, baseline, dump, stage, selected, helpers):
    stage.mkdir()
    shutil.copytree(dump, stage / 'dump')
    map_projection(exe, baseline, stage, 'patch', helpers, selected)
    return stage / 'patched' / 'data'


def reseal_game_dat(physical, record, dump, baseline):
    wolf_encoding.reseal_legacy_game_dat(physical, record, native.read(dump / 'Game.json'),
                                       baseline / 'BasicData' / 'Game.dat')


def native_projection(work, editable, folder, exe, helpers, records, font=None):
    projected = folder / 'projection'
    report = native.build(work, editable, projected)
    native.verify(work, editable, projected)
    patch_root = folder / 'patch'
    dump = patch_root / 'dump'
    dump.mkdir(parents=True)
    manifest, _ = native.load_work(work)
    for rel in manifest['files']:
        dest = destination(dump, rel)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(projected / rel, dest)
    if font:
        game = native.read(dump / 'Game.json')
        family = helpers.font_family(font)
        if game.get('MainFont') != family:
            _, record = wolf_encoding.capability('Game.json', records)
            if wolf_encoding.losses(family, record['encoding'], record['codecSha256']):
                raise ValueError('WOLF Game.dat cannot represent the selected font family')
            game['MainFont'] = family
            helpers.json_write(dump / 'Game.json', game)
    changed, issues = inspect_edits(manifest, editable, dump, records, helpers)
    if font and native.read(work / 'baseline/Game.json').get('MainFont') != family:
        changed.add(wolf_encoding.LEGACY_GAME_DAT)
    baseline = work / 'native-baseline/Data'
    original_view = folder / 'source-view'
    map_projection(exe, baseline, original_view, 'create', helpers)
    verify_dump(work / 'baseline', original_view / 'dump')
    patched = folder / 'Data'
    shutil.copytree(baseline, patched)
    # The fixed codec stores its writer encoding in a process-global flag.
    # Process each edited encoding in a separate view and accept only its
    # authorized physical resources. Every other file stays at its frozen bytes.
    game_dat = wolf_encoding.LEGACY_GAME_DAT
    legacy = records.get(game_dat, {}).get('legacyGameDat')
    encodings = {records[rel]['encoding'] for rel in changed}
    if legacy:
        encodings.add('cp932')
    for encoding in sorted(encodings):
        selected = {rel for rel, entry in records.items() if entry['encoding'] == encoding}
        edited = changed & selected
        if encoding == 'cp932':
            if not edited:
                selected = {game_dat}
            control = patch_group(exe, baseline, original_view / 'dump', folder / 'legacy-control', selected, helpers)
            compare = edited | {records[rel]['pairedFile'] for rel in edited if 'pairedFile' in records[rel]}
            if legacy:
                reseal_game_dat(control / game_dat[5:], records[game_dat], original_view / 'dump', baseline)
                compare.add(game_dat)
            for rel in sorted(compare):
                if helpers.digest_file(control / rel[5:]) != records[rel]['sha256']:
                    raise ValueError('WOLF legacy source does not round-trip byte-for-byte: ' + rel)
            if legacy and game_dat not in edited:
                shutil.copyfile(control / game_dat[5:], patched / game_dat[5:])
        if not edited:
            continue
        candidate = patch_group(exe, baseline, dump, folder / encoding, selected, helpers)
        for rel in sorted(edited):
            physical = candidate / rel[5:]
            if rel == game_dat and legacy:
                reseal_game_dat(physical, records[rel], dump, baseline)
            elif wolf_encoding.header_evidence(physical)['encoding'] != encoding:
                raise ValueError('WOLF native writer changed the resource encoding: ' + rel)
            shutil.copyfile(physical, patched / rel[5:])
    verified = folder / 'verified'
    map_projection(exe, patched, verified, 'create', helpers)
    verify_dump(dump, verified / 'dump')
    if issues:
        error = ValueError('WOLF 译文包含当前资源编码无法原样写回的字符。')
        error.code, error.rejectedTranslations = 'WOLF_TEXT_ENCODING', issues
        raise error
    return patched, report, projection_hashes(dump)


def roundtrip(work, exe, helpers):
    metadata = check_native_baseline(work, exe, helpers)
    with temporary_directory(prefix='pinhao-wolf-roundtrip-', dir=work.parent) as temp:
        native_projection(work, work / 'technical' / 'row-baseline', Path(temp), exe, helpers, metadata['wolfResources'])
    manifest, _ = native.load_work(work)
    # WolfTL decrypts and recompresses native resources. Equality is proved by a full
    # native re-export; unchanged delivery still uses the original bytes verbatim.
    return {'engine': 'WOLF', 'units': len(manifest['units']), 'files': len(metadata.get('nativeFiles', metadata['sourceFiles'])),
            'nativeSemanticRoundtrip': True, 'byteIdentical': False,
            'status': 'native_roundtrip_structurally_equal', 'runtimeVerified': False}


def build(work, editable, output, exe, helpers, font=None, game=None, translations=None):
    metadata = check_native_baseline(work, exe, helpers, game)
    manifest, _, validation = native.validate(work, editable)
    check_decisions(translations, manifest, metadata['wolfResources'])
    with temporary_directory(prefix='pinhao-wolf-build-', dir=work.parent) as temp:
        patched, _, projection = native_projection(work, editable, Path(temp), exe, helpers, metadata['wolfResources'], font)
        check_native_baseline(work, exe, helpers, game)
        shutil.copytree(patched, output / 'Data')
    files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(output)}
    report = {**validation, 'engine': 'WOLF', 'files': len(files), 'files_sha256': files,
              'manifest_sha256': helpers.digest_file(work / 'manifest.json'),
              'status': 'native_built_and_reexport_verified', 'runtimeVerified': False,
              'nativeSemanticRoundtrip': True, 'wolfProjection': projection}
    if font:
        report['font'] = {'family': helpers.font_family(font), 'file': 'PinHaoChinese' + font.suffix.lower()}
    helpers.json_write(output / 'build-report.json', report)
    return {**report, 'buildDir': str(output), 'outputDir': str(output)}


def patch_font(game_root, exe, family, helpers):
    # Direct assemble callers can supply a font for a font-free build.
    with temporary_directory(prefix='pinhao-wolf-font-', dir=game_root.parent) as temp:
        patch_root = Path(temp) / 'patch'
        map_projection(exe, game_root / 'Data', patch_root, 'create', helpers)
        game = native.read(patch_root / 'dump' / 'Game.json')
        if game['MainFont'] != family:
            # Write through the same header-isolated view as the text builder.
            rel = wolf_encoding.LEGACY_GAME_DAT
            source, codec_sha = game_root / rel, helpers.digest_file(exe)
            source_sha = helpers.digest_file(source)
            info = wolf_encoding.registry(game_root, {rel: source_sha}, codec_sha, ['Game.json'], game)[rel]
            legacy = info.get('legacyGameDat')
            if not info['encoding'] or wolf_encoding.losses(family, info['encoding'], codec_sha):
                raise ValueError('WOLF Game.dat cannot represent the selected font family')
            selected = {p for p, path in resources(game_root / 'Data', helpers)
                        if wolf_encoding.header_evidence(path)['encoding'] == info['encoding']}
            selected.add(rel)
            if info['encoding'] == 'cp932':
                control = patch_group(exe, game_root / 'Data', patch_root / 'dump', Path(temp) / 'control', selected, helpers)
                if legacy:
                    reseal_game_dat(control / rel[5:], info, patch_root / 'dump', game_root / 'Data')
                if helpers.digest_file(control / rel[5:]) != source_sha:
                    raise ValueError('WOLF legacy Game.dat does not round-trip byte-for-byte')
            game['MainFont'] = family
            helpers.json_write(patch_root / 'dump' / 'Game.json', game)
            patched = patch_group(exe, game_root / 'Data', patch_root / 'dump', Path(temp) / 'font', selected, helpers)
            if legacy:
                reseal_game_dat(patched / rel[5:], info, patch_root / 'dump', game_root / 'Data')
            elif wolf_encoding.header_evidence(patched / rel[5:]) != wolf_encoding.header_evidence(source):
                raise ValueError('WOLF font writer changed Game.dat encoding')
            shutil.copyfile(patched / rel[5:], game_root / rel)
            verified = Path(temp) / 'verified'
            map_projection(exe, game_root / 'Data', verified, 'create', helpers)
            verify_dump(patch_root / 'dump', verified / 'dump')


def install_font(game_root, built, exe, font, helpers, inventory):
    family = helpers.font_family(font)
    report = native.read(built / 'build-report.json')
    if (report.get('font') or {}).get('family') == family:
        # The build already verified the font patch with WolfTL. Avoid another
        # deep temporary codec tree below the output path before delivery checks.
        rel = wolf_encoding.LEGACY_GAME_DAT
        if helpers.digest_file(game_root / rel) != report['files_sha256'].get(rel):
            raise ValueError('WOLF assembled Game.dat differs from the accepted font build')
    else:
        patch_font(game_root, exe, family, helpers)
    target = game_root / ('PinHaoChinese' + font.suffix.lower())
    shutil.copyfile(font, target)
    inventory['font'] = {'family': family, 'file': target.name, 'sha256': helpers.digest_file(target)}


def verify_delivery(work, built, output, exe, helpers, game=None, font=None):
    metadata = check_native_baseline(work, exe, helpers, game)
    report = native.read(built / 'build-report.json')
    if report['manifest_sha256'] != helpers.digest_file(work / 'manifest.json') or not report.get('wolfProjection'):
        raise ValueError('WOLF build is missing the approved projection for this workspace')
    expected_files = report['files_sha256']
    current = dict(resources(output / 'Data', helpers))
    if current.keys() != expected_files.keys():
        raise ValueError('WOLF assembled resource set changed')
    separate_font = font and not report.get('font')
    game_dat = wolf_encoding.LEGACY_GAME_DAT
    record = metadata['wolfResources'].get(game_dat, {})
    for rel, path in current.items():
        if rel == game_dat and separate_font:
            continue
        if helpers.digest_file(path) != expected_files[rel]:
            raise ValueError('WOLF assembled native resource differs from the accepted build: ' + rel)
    with temporary_directory(prefix='wolf-delivery-', dir=work.parent) as scratch:
        root = Path(scratch)
        expected = dict(report['wolfProjection'])
        if separate_font:
            map_projection(exe, built / 'Data', root / 'build', 'create', helpers)
            settings = native.read(root / 'build/dump/Game.json')
            settings['MainFont'] = helpers.font_family(font)
            expected['Game.json'] = native.sha(json.dumps(settings, sort_keys=True).encode('utf-8'))
        map_projection(exe, output / 'Data', root / 'actual', 'create', helpers)
        actual = root / 'actual/dump'
        if projection_hashes(actual) != expected:
            raise ValueError('WOLF assembled native re-export differs from the approved projection')
        if font or record.get('legacyGameDat'):
            settings = native.read(actual / 'Game.json')
            if font and settings['MainFont'] != helpers.font_family(font):
                raise ValueError('WOLF assembled Game.dat does not match the selected font family')
            if record.get('legacyGameDat'):
                wolf_encoding.verify_legacy_game_dat(output / game_dat, record, settings,
                                                    work / 'native-baseline' / game_dat)
    return {'files': len(current), 'nativeSemanticRoundtrip': True, 'runtimeVerified': False}
