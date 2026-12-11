"""SGB/Bakin native catalog codecs and independently runnable resource builds."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import struct
import subprocess
import tempfile
import zipfile
import zlib

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination
import yukar_archive as containers
import asset_overlay
import adapter_overlay
import font_inspection
import release_notes

ENGINES = ('SMILE GAME BUILDER', 'RPG Developer Bakin')
READY = 'native_yukar_catalog_roundtrip'
FONT_SUFFIXES = {'.ttf', '.otf', '.ttc'}


def probe(game):
    game = Path(game)
    for rel, engine in (('data.sgbpack', ENGINES[0]), ('data.rbpack', ENGINES[1]), ('data/data.rbpack', ENGINES[1])):
        if (game / rel).is_file():
            return {'engine': engine, 'root': '.', 'support': READY, 'packed': True, 'archives': [rel]}
    if (game / 'common.dll').is_file() and (game / 'sgb_rpgplayer.exe').is_file() and any(game.rglob('*.sgr')):
        return {'engine': ENGINES[0], 'root': '.', 'support': READY, 'packed': False, 'archives': []}
    if (game / 'data' / 'common.dll').is_file() and any((game / 'data').rglob('*.rbr')):
        return {'engine': ENGINES[1], 'root': '.', 'support': READY, 'packed': False, 'archives': []}
    return None


def assembly_arch(path):
    raw = Path(path).read_bytes()
    if raw[:2] != b'MZ' or len(raw) < 64:
        raise ValueError('Native catalog codec is not a managed PE assembly')
    offset = struct.unpack_from('<I', raw, 60)[0]
    machine = struct.unpack_from('<H', raw, offset + 4)[0]
    if machine == 0x8664:
        return 'x64'
    sections, optional_size = struct.unpack_from('<H', raw, offset + 6)[0], struct.unpack_from('<H', raw, offset + 20)[0]
    optional = offset + 24
    directories = optional + (112 if struct.unpack_from('<H', raw, optional)[0] == 0x20b else 96)
    cli_rva = struct.unpack_from('<I', raw, directories + 14 * 8)[0]
    for index in range(sections):
        section = optional + optional_size + index * 40
        virtual_size, rva, size, pointer = struct.unpack_from('<IIII', raw, section + 8)
        if rva <= cli_rva < rva + max(virtual_size, size):
            flags = struct.unpack_from('<I', raw, pointer + cli_rva - rva + 16)[0]
            return 'x86' if flags & 2 else 'x64'
    raise ValueError('Native catalog codec has no CLR header')


def helper(cache, assembly):
    if os.name != 'nt':
        raise ValueError('SGB/Bakin catalog codecs require the Windows .NET Framework runtime')
    template = Path(__file__).parent / 'templates' / 'YukarResources.cs'
    arch = assembly_arch(assembly)
    digest = hashlib.sha256(template.read_bytes()).hexdigest()[:16]
    output = cache / ('YukarResources-' + arch + '-' + digest + '.exe')
    if output.is_file():
        return output
    compiler = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'Microsoft.NET' / 'Framework64' / 'v4.0.30319' / 'csc.exe'
    if not compiler.is_file():
        compiler = compiler.parent.parent.parent / 'Framework' / 'v4.0.30319' / 'csc.exe'
    if not compiler.is_file():
        raise ValueError('Windows .NET Framework C# compiler is unavailable')
    cache.mkdir(parents=True, exist_ok=True)
    result = subprocess.run([str(compiler), '/nologo', '/platform:' + arch, '/reference:System.Web.Extensions.dll',
                             '/out:' + str(output), str(template)], capture_output=True, timeout=90,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise ValueError('Native catalog helper compilation failed: ' + result.stdout.decode(errors='replace')[-1600:])
    return output


def catalog_job(cache, assembly, resources):
    runner = helper(cache, assembly)
    with tempfile.TemporaryDirectory(prefix='catalog-', dir=cache) as folder:
        input_path, output_path = Path(folder) / 'input.json', Path(folder) / 'output.json'
        input_path.write_text(json.dumps({'assembly': str(assembly), 'resources': resources}, ensure_ascii=False), encoding='utf-8')
        # Native Catalog.load discovers the format from its cwd. Keep that discovery
        # beside common.dll, not recursively scanning the application's working tree.
        result = subprocess.run([str(runner), str(input_path), str(output_path)], cwd=assembly.parent,
                                capture_output=True, timeout=300,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode or not output_path.is_file():
            raise ValueError('Native catalog serialization failed: ' + (result.stderr or result.stdout).decode(errors='replace')[-1800:])
        return json.loads(output_path.read_text(encoding='utf-8'))['resources']


def read_archive(raw, engine):
    return containers.sgb_read(raw) if engine == ENGINES[0] else containers.bakin_read(raw)


def write_archive(layout, entries, engine):
    return containers.sgb_write(layout, entries) if engine == ENGINES[0] else containers.bakin_write(layout, entries)


def verify_archive_file(path, engine, layout, expected, helpers):
    try:
        actual_layout, actual = read_archive(path.read_bytes(), engine)
        containers.verify_repack(layout, expected, actual_layout, actual)
    except (ValueError, zipfile.BadZipFile, struct.error, zlib.error) as error:
        raise helpers.WorkerError('NATIVE_READBACK', 'Repacked resource readback mismatch: ' + str(error)) from error


def member_spelling(layout, name, zip_info):
    return zip_info.orig_filename if zip_info else layout.get('tableNames', {}).get(name, name)


def inspect_font_slot(file, raw, archive=None, member=None, section='loose'):
    slot = {'file': file, 'archive': archive, 'member': member, 'section': section,
            'sha256': hashlib.sha256(raw).hexdigest(), 'status': 'preserved'}
    if raw.startswith(b'ttcf'):
        try:
            slot.update(faces=font_inspection.inspect_collection(raw), reason='collection-face-unverified')
        except ValueError as error:
            slot.update(reason='invalid-collection-header', detail=str(error))
    elif Path(file).suffix.lower() == '.ttc':
        slot['reason'] = 'invalid-collection-header'
    else:
        try:
            parsed = font_inspection.Font.from_bytes(raw)
            family = parsed.family()
            slot.update(family=family, flavor=parsed.flavor)
            if re.search(r'icon|symbol|dingbat|wingding|webding|pictogram|awesome|pua', file + ' ' + family, re.I):
                slot['reason'] = 'icon-or-symbol-font'
            elif not parsed.has_text_glyphs():
                slot['reason'] = 'unproven-text-glyphs'
        except (ValueError, struct.error) as error:
            slot.update(reason='invalid-font', detail=str(error))
    return slot


def bind_font_slots(slots, bindings, codec_root):
    """Only a native display field's unique resource path or the legacy slot authorizes a write."""
    by_name = {}
    for slot in slots:
        by_name.setdefault(PurePosixPath(slot['file']).name.casefold(), []).append(slot)
    possible = sum(slot.get('reason') not in ('invalid-font', 'invalid-collection-header', 'icon-or-symbol-font')
                   for slot in slots)
    for candidates in by_name.values():
        if len(candidates) > 1:
            for slot in candidates:
                slot.setdefault('reason', 'ambiguous-name')
    for binding in bindings:
        value = binding['value'].replace('\\', '/')
        path = PurePosixPath(value)
        if binding['kind'] != 'path' or path.is_absolute() or ':' in value or '..' in path.parts:
            continue
        # A catalog-local path and an engine-root path can resolve differently.
        # Never glob the edition for an approximate or basename-only match.
        roots = (PurePosixPath(binding['resource']).parent, codec_root, PurePosixPath('.'))
        matches = {(root / path).as_posix().casefold() for root in roots}
        for slot in by_name.get(path.name.casefold(), []):
            if slot['file'].casefold() in matches:
                slot.setdefault('bindings', []).append(binding)
    for slot in slots:
        if 'reason' in slot:
            continue
        if any(ref['kind'] == 'family' and ref['value'].casefold() == slot['family'].casefold()
               for ref in bindings):
            slot['reason'] = 'family-binding-may-break' if slot.get('bindings') else 'family-only-reference'
        elif slot.get('bindings'):
            slot.update(status='eligible', reason='verified-catalog-path')
        elif bindings:
            slot['reason'] = ('family-only-reference' if all(ref['kind'] == 'family' for ref in bindings)
                              else 'unbound-display-slot')
        elif possible == 1 and PurePosixPath(slot['file']).name.casefold() == 'font.ttf':
            slot.update(status='eligible', reason='legacy-font-slot')
        else:
            slot['reason'] = 'ambiguous-display-slot' if possible > 1 else 'unbound-display-slot'


def final_members(args, helpers):
    archive = helpers.path_arg(args, 'archive')
    engine = {'data.sgbpack': ENGINES[0], 'data.rbpack': ENGINES[1]}.get(archive.name.lower())
    files = args.get('files')
    if not engine or not isinstance(files, list) or not files:
        raise helpers.WorkerError('INVALID_ARGUMENT', 'Choose a native Yukar edition and its requested members')
    selected = {helpers.safe_member(name) for name in files}
    if len(selected) != len(files) or any(helpers.excluded(name) for name in selected):
        raise helpers.WorkerError('INVALID_ARGUMENT', 'Final chapter members must be unique public resources')
    output = helpers.fresh(helpers.path_arg(args, 'outputDir'), (archive,))
    raw = archive.read_bytes()
    _, members = read_archive(raw, engine)
    picked = {name: data for name, data, _ in members if name in selected}
    if selected != picked.keys():
        raise helpers.WorkerError('ARCHIVE_MEMBER_MISSING', 'Final native archive has no such member')
    for name, data in picked.items():
        path = destination(output, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return {'outputDir': str(output), 'archiveHash': hashlib.sha256(raw).hexdigest(), 'files': len(picked)}


def extract(game, work, info, helpers, args):
    source = helpers.fresh(work.parent / (work.name + '-native-source'), (game, work))
    source.mkdir(parents=True)
    font_slots = []
    extracted_hashes = {}
    for rel, path in helpers.files_in(game):
        if helpers.excluded(rel):
            continue
        if path.suffix.lower() in FONT_SUFFIXES:
            font_slots.append(inspect_font_slot(rel, path.read_bytes()))
        elif path.suffix.lower() in ('.dll', '.config'):
            target = destination(source, rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
            if path.suffix.lower() == '.dll':
                extracted_hashes[rel] = helpers.digest_file(target)
    resources = []
    archive_members = []
    for archive in info['archives']:
        archive_bytes = (game / archive).read_bytes()
        extracted_hashes[archive] = hashlib.sha256(archive_bytes).hexdigest()
        layout, members = read_archive(archive_bytes, info['engine'])
        del archive_bytes
        prefix = str(Path(archive).parent).replace('\\', '/')
        for name, raw, zip_info in members:
            rel = str(Path(prefix) / name).replace('\\', '/')
            helpers.safe_member(rel)
            archive_members.append(rel)
            if Path(name).suffix.lower() in FONT_SUFFIXES and not (helpers.excluded(name) or helpers.excluded(rel)):
                slot = inspect_font_slot(rel, raw, archive, name, 'zip' if zip_info else 'resource-table')
                original = member_spelling(layout, name, zip_info)
                if original != name:
                    slot['originalMember'] = original
                font_slots.append(slot)
            path = destination(source, rel)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(raw)
    if not info['packed']:
        for rel, path in helpers.files_in(game):
            if path.suffix.lower() in ('.sgr', '.rbr') and not helpers.excluded(rel):
                target = destination(source, rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, target)
                extracted_hashes[rel] = helpers.digest_file(target)
    codecs = [path for rel, path in helpers.files_in(source) if path.name.lower() == 'common.dll']
    if len(codecs) != 1:
        raise helpers.WorkerError('NATIVE_CODEC_MISSING', 'Choose a complete game containing one native common.dll catalog codec')
    assembly = codecs[0]
    for rel, path in helpers.files_in(source):
        if path.suffix.lower() in ('.sgr', '.rbr') and 'resourceitem' not in path.stem.lower() and not helpers.excluded(rel):
            resources.append({'name': rel, 'file': str(path)})
    if not resources:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Resource archive contains no native catalog records')
    cache = work.parent / (work.name + '-native-tools')
    records = catalog_job(cache, assembly, resources)
    if not records:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Native catalog contains no readable resource records')
    collector = formats.Collector(source, info['engine'], 'json', int(args.get('batchSize', 120)))
    record_map = {}
    review_items = []
    font_bindings = []
    for record in records:
        if record.get('readError'):
            review_items.append({'kind': 'native_catalog_unreadable', 'category': 'extraction-failure',
                                 'file': record['file'], 'detail': record['readError'], 'status': 'pending',
                                 'originalPreserved': True})
            continue
        for pending in record.get('unsupportedRecords', []):
            review_items.append({'kind': 'native_record_roundtrip_failed', 'category': 'extraction-failure',
                                 'file': record['file'], 'object': pending['item'], 'status': 'pending',
                                 'detail': pending['reason'], 'candidateCount': pending['candidateCount'],
                                 'fields': pending['paths'], 'originalPreserved': True})
        font_bindings.extend({**binding, 'resource': record['file']} for binding in record.get('fontBindings', []))
        document = {'entries': record['entries']}
        virtual = 'native-text/' + record['file'] + '.json'
        target = destination(source, virtual)
        core.write(target, document)
        file, document = collector.document(target)
        record_map[file] = record['file']
        for index, entry in enumerate(document['entries']):
            protected, _, _ = formats.protected(entry['source'], 'yukar')
            if not core.TOKEN.sub('', protected).strip():
                continue
            collector.add(file, ['entries', index, 'source'], entry['source'], entry['kind'],
                          {'resource': record['file'], 'item': entry['item'], 'field': entry['path'], 'command': entry['command']}, 'yukar')
    if not collector.units and args.get('allowEmpty') is not True:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Native catalog contains no supported display fields')
    files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(game)
             if rel in info['archives'] or path.suffix.lower() in ('.dll', '.rbr', '.sgr') and not helpers.excluded(rel)}
    for rel, expected in extracted_hashes.items():
        if files.get(rel) != expected:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Original native resources changed during extraction: ' + rel)
    files.update({slot['file']: slot['sha256'] for slot in font_slots if slot['archive'] is None})
    collector.review.extend(review_items)
    report = collector.finish(work, allow_empty=args.get('allowEmpty') is True)
    manifest, sheets = core.load_work(work)
    bind_font_slots(font_slots, font_bindings, PurePosixPath(assembly.relative_to(source).as_posix()).parent)
    fingerprint = core.sha(core.serialized(files))
    metadata = {'schema': 'pinhao-native-yukar-v1', 'engine': info['engine'], 'root': '.',
                'sourceFiles': files, 'sourceFingerprint': fingerprint, 'packed': info['packed'],
                'nativeSource': str(source), 'archives': info['archives'], 'recordMap': record_map,
                'assembly': assembly.relative_to(source).as_posix(), 'cache': str(cache),
                'nochangeNativeFiles': len(record_map), 'archiveMembers': archive_members,
                'fontSlots': font_slots, 'fontBindings': font_bindings,
                'reviewItems': review_items,
                'nativeFilesSha256': {rel: helpers.digest_file(path) for rel, path in helpers.files_in(source)
                                      if path.suffix.lower() in ('.dll', '.sgr', '.rbr')}}
    helpers.json_write(work / 'technical' / 'product-source.json', metadata)
    images = [{'file': rel, 'kind': 'image_candidate', 'writable': False} for rel, path in helpers.files_in(source)
              if path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp') and not helpers.excluded(rel)]
    helpers.json_write(work / 'image-inventory.json', images)
    helpers.json_write(work / 'dynamic-candidates.json', [])
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file']} for sheet in sheets.values() for row in sheet['units']]
    return {**report, 'engine': info['engine'], 'workDir': str(work), 'workspaceDir': str(work),
            'manifestPath': str(work / 'manifest.json'), 'sourceFingerprint': fingerprint, 'units': rows,
            'reviewItems': review_items, 'fontSlots': font_slots, 'dynamicCandidates': [], 'images': images,
            'capabilities': helpers.capabilities(info['engine'])}


def build(work, editable, output, helpers):
    report = core.build(work, editable, output)
    core.verify(work, editable, output)
    metadata = core.read(work / 'technical' / 'product-source.json')
    source = Path(metadata['nativeSource'])
    for rel, expected in metadata['nativeFilesSha256'].items():
        if helpers.digest_file(destination(source, rel)) != expected:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Native catalog source or codec changed: ' + rel)
    resources = []
    for virtual, rel in metadata['recordMap'].items():
        original = core.read(work / 'baseline' / virtual)['entries']
        translated = core.read(output / virtual)['entries']
        updates = {entry['path']: entry['source'] for before, entry in zip(original, translated) if entry['source'] != before['source']}
        resources.append({'name': rel, 'file': str(source / rel), 'output': str(output / rel), 'updates': updates})
    catalog_job(Path(metadata['cache']), source / metadata['assembly'], resources)
    hashes = {rel: helpers.digest_file(output / rel) for rel in metadata['recordMap'].values()}
    report['files_sha256'].update(hashes)
    report['nativeFiles'] = len(hashes)
    helpers.json_write(output / 'build-report.json', report)
    return {**report, 'engine': metadata['engine'], 'buildDir': str(output), 'outputDir': str(output), 'runtimeVerified': False}


def prepare_font(game, metadata, args, inventory, helpers):
    slots = metadata.get('fontSlots', [])
    inventory['fontSlots'] = slots
    inventory['fontBindings'] = metadata.get('fontBindings', [])
    if not args.get('fontPath'):
        return None, None
    font = helpers.path_arg(args, 'fontPath')
    payload = font.read_bytes()
    selected = inspect_font_slot(font.name, payload)
    if 'reason' in selected:
        raise helpers.WorkerError('FONT_FORMAT', 'Selected display font: ' + selected.get('detail', selected['reason']))
    if 'fontSlots' not in metadata:
        inventory['warnings'].append('Re-extract this edition to verify the original font slots before replacement.')
        return None, None
    original_loose = {slot['file'] for slot in slots if slot['archive'] is None}
    current_loose = {rel for rel, path in helpers.files_in(game)
                     if path.suffix.lower() in FONT_SUFFIXES and not helpers.excluded(rel)}
    if original_loose != current_loose:
        raise helpers.WorkerError('SOURCE_CHANGED', 'Loose font candidates changed after extraction')
    for slot in slots:
        if slot['status'] == 'eligible' and slot['flavor'] != selected['flavor']:
            slot.update(status='preserved', reason='incompatible-outline-format')
        if slot['status'] == 'preserved':
            location = f"{slot['archive']}!{slot['member']}" if slot['archive'] else slot['file']
            inventory['warnings'].append(f"Preserved font candidate {location}: {slot['reason']}")
    if not slots:
        inventory['warnings'].append('No native font file was found in this edition.')
    return selected, payload


def assemble(args, helpers):
    game = helpers.path_arg(args, 'gameDir')
    work = helpers.path_arg(args, 'workspaceDir', 'workDir')
    built = helpers.path_arg(args, 'buildDir')
    output = helpers.fresh(helpers.path_arg(args, 'outputDir', 'outDir'), (game, work, built))
    metadata = core.read(work / 'technical' / 'product-source.json')
    helpers.source_unchanged(game, metadata)
    report = core.read(built / 'build-report.json')
    if report['manifest_sha256'] != helpers.digest_file(work / 'manifest.json'):
        raise helpers.WorkerError('WRONG_BUILD', 'Native build belongs to another revision')
    for rel, expected in report['files_sha256'].items():
        if helpers.digest_file(destination(built, rel)) != expected:
            raise helpers.WorkerError('BUILD_CHANGED', 'Native build changed: ' + rel)
    inventory = {'copied': 0, 'excluded': [], 'warnings': [], 'runtimeVerified': False,
                 'sourceFingerprint': metadata['sourceFingerprint'], 'engine': metadata['engine']}
    selected_font, font_payload = prepare_font(game, metadata, args, inventory, helpers)
    archived_slots = {(slot['archive'], slot['member']): slot for slot in inventory['fontSlots'] if slot['archive']}
    output.mkdir(parents=True)
    helpers.copy_tree(game, output, inventory)
    overlays = dict(asset_overlay.entries(args, helpers))
    applied_images = set()
    # An unreadable catalog can be an edition's own JSON chapter. Bind the
    # exception to the original native resource, never to the extension alone.
    suffix = '.sgr' if metadata['engine'] == ENGINES[0] else '.rbr'
    sealed = metadata['nativeFilesSha256']
    members = set(metadata['archiveMembers'])
    json_chapters = {name: (destination(Path(metadata['nativeSource']), name), sealed[name])
                     for item in metadata.get('reviewItems', []) if item.get('kind') == 'native_catalog_unreadable'
                     and item.get('originalPreserved') and (name := item['file']) in sealed
                     and Path(name).suffix.lower() == suffix and (not metadata['packed'] or name in members)}
    text_overlays = dict(adapter_overlay.entries(args, helpers, json_sources=json_chapters))
    applied_text = set()
    for archive in metadata['archives']:
        raw = (game / archive).read_bytes()
        if hashlib.sha256(raw).hexdigest() != metadata['sourceFiles'][archive]:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Original native archive changed: ' + archive)
        layout, entries = read_archive(raw, metadata['engine'])
        prefix = Path(archive).parent
        updated, changed = [], False
        directories = layout.get('zipDirectories', {})
        for name in list(directories):
            rel = (prefix / name).as_posix()
            if helpers.excluded(name) or helpers.excluded(rel):
                inventory['excluded'].append(rel + '/')
                del directories[name]
                changed = True
        if changed:
            if directories:
                layout['zipOrder'] = [name for name in layout['zipOrder'] if not name.endswith('/') or name in directories]
            else:
                del layout['zipDirectories'], layout['zipOrder']
        for name, value, zip_info in entries:
            rel = (prefix / name).as_posix()
            if helpers.excluded(name) or helpers.excluded(rel):
                inventory['excluded'].append(rel)
                changed = True
                continue
            replacement = built / rel
            new = replacement.read_bytes() if rel in metadata['recordMap'].values() else value
            if rel in overlays:
                asset_overlay.check_baseline(args, rel, hashlib.sha256(value).hexdigest(), helpers)
                new = overlays[rel].read_bytes()
                applied_images.add(rel)
            if rel in text_overlays:
                adapter_overlay.check_baseline(args, rel, hashlib.sha256(new).hexdigest(), helpers)
                new = text_overlays[rel].read_bytes()
                applied_text.add(rel)
            slot = archived_slots.get((archive, name))
            if selected_font and slot:
                section = 'zip' if zip_info else 'resource-table'
                if (slot['section'] != section or slot.get('originalMember', name) != member_spelling(layout, name, zip_info)
                        or slot['sha256'] != hashlib.sha256(value).hexdigest()):
                    raise helpers.WorkerError('SOURCE_CHANGED', 'Original font slot changed: ' + rel)
                if slot['status'] == 'eligible':
                    new = font_payload
                    slot['status'] = 'replaced'
            changed = changed or new != value
            updated.append((name, new, zip_info))
        delivered = destination(output, archive)
        if changed:
            with tempfile.TemporaryDirectory(dir=delivered.parent) as folder:
                candidate = Path(folder) / delivered.name
                candidate.write_bytes(write_archive(layout, updated, metadata['engine']))
                verify_archive_file(candidate, metadata['engine'], layout, updated, helpers)
                candidate.replace(delivered)
        else:
            verify_archive_file(delivered, metadata['engine'], layout, updated, helpers)
    if not metadata['packed']:
        for rel in metadata['recordMap'].values():
            target = destination(output, rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(built / rel, target)
    if selected_font:
        for slot in inventory['fontSlots']:
            if slot['archive']:
                continue
            target = destination(output, slot['file'])
            if helpers.digest_file(target) != slot['sha256']:
                raise helpers.WorkerError('SOURCE_CHANGED', 'Original loose font changed: ' + slot['file'])
            if slot['status'] == 'eligible':
                target.write_bytes(font_payload)
                if helpers.digest_file(target) != selected_font['sha256']:
                    raise helpers.WorkerError('NATIVE_READBACK', 'Loose font readback mismatch: ' + slot['file'])
                slot['status'] = 'replaced'
        replaced = [slot['file'] for slot in inventory['fontSlots'] if slot['status'] == 'replaced']
        if replaced:
            inventory['font'] = {'family': selected_font['family'], 'files': replaced, 'sha256': selected_font['sha256']}
    remaining = [row for row in args.get('assetOverlayFiles', []) if row['file'] not in applied_images]
    if remaining:
        asset_overlay.apply(output, {**args, 'assetOverlayFiles': remaining}, helpers, inventory)
    if overlays:
        inventory['imageFiles'] = len(overlays)
    remaining_text = [row for row in args.get('adapterOverlayFiles', [])
                      if helpers.safe_member(row['file']) not in applied_text]
    if remaining_text:
        adapter_overlay.apply(output, {**args, 'adapterOverlayFiles': remaining_text}, helpers, inventory,
                              baseline_root=built, json_sources=json_chapters)
    if text_overlays:
        inventory['adapterFiles'] = len(text_overlays)
    launchers = [rel for rel, _ in helpers.files_in(output) if rel.lower().endswith('.exe') and '/' not in rel]
    launch = next((rel for rel in launchers if rel.lower() == 'sgb_rpgplayer.exe'), None)
    launch = launch or next((rel for rel in launchers if not any(word in rel.lower() for word in ('systeminfo', 'crash', 'setup', 'config'))), None)
    inventory.update(status='assembled_structurally_checked', nativeFiles=len(metadata['recordMap']), launchers=launchers)
    helpers.json_write(output / 'PinHao-build-report.json', inventory)
    if args.get('share', True):
        release_notes.write_instructions(output, release_notes.SHARING_NOTICE,
                                         '启动原游戏程序即可游玩，汉化文字已回写原生资源。', release_notes.NATIVE_CREDITS)
    return {**inventory, 'outputDir': str(output), 'reportPath': str(output / 'PinHao-build-report.json'),
            'launchPath': str(output / launch) if launch else None}
