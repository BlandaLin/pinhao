"""Plan, cache and verify rebuilt main and chapter packs."""
from __future__ import annotations

from pathlib import Path
import shutil
import tempfile

from rgss_archive import destination

from .pack import pack_index, packed_sha256

_ADAPTER_DIR = Path(__file__).parents[1]


def carrier_text_plan(files, manifest):
    # Built SHA-256 commits to all effective strings in each edited resource.
    # Retain the verified baseline and physical spans as separate dependencies.
    bindings = {rel: [] for rel in files}
    for ident, unit in manifest['units'].items():
        if unit['file'] in bindings:
            bindings[unit['file']].append([ident, unit['targets'], unit.get('contexts', ())])
    return {rel: [sha, manifest['files'][rel], bindings[rel]] for rel, sha in files.items()}


def carrier_codec(exe):
    # Cache eligibility is tied to the Windows GDRE 2.7.4 build qualified by
    # the byte-parity fixtures and pinned by scripts/prepare-godot-tools.mjs.
    return {
        'gdre': (exe, 'dbcda88ded28b4c9cd0252ba5a4e9af416f91766d9067ca930876e7d4e07215a'),
        'gdreData': (exe.with_suffix('.pck'), '150c5f4d585e88d113d71c3e479cc1cf8c56d563a03ac36dd011204558609150'),
        'gdreManaged': (exe.with_name('GodotMonoDecompNativeAOT.dll'),
                        '9e5325bdb219331048b3ae7a6fc7e4737e00157383095d73f141bf4ecfb2c54d'),
    }


def pack_preserves_members(original, original_index, members, targets):
    source = {row['file']: row for row in original_index['entries']}
    if (set(source) ^ set(members)) - targets:
        return False
    with original.open('rb') as stream:
        return all(members[rel] == packed_sha256(stream, row) for rel, row in source.items() if rel not in targets)


def carrier_pack_layout(index):
    members = [(row['file'], row['offset'], row['bytes'], row['md5']) for row in index['entries']]
    return [index['format'], index['version'], index['offset'], members]


def copy_pack_edits(built, stage, files, helpers):
    changed = set()
    for rel, digest in files.items():
        target = destination(stage, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(destination(built, rel), target)
        if helpers.digest_file(target) != digest:
            raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot resource changed: ' + rel)
        Path(str(target) + '.remap').unlink(missing_ok=True)
        changed.add('res://' + rel)
    return changed


def main_carrier_entry(cache, pack, exe, config, font, built, files, manifest, metadata, args, helpers):
    # A simple Godot 4 PCK can be encoded deterministically. Adapter overlays and
    # compiled-scene rewrites need their own complete write plan before reuse.
    godot = metadata['godot']
    if (not cache.enabled or not pack or godot['version'][0] != 4 or godot['format'] != 2
            or args.get('adapterOverlayFiles') or args.get('assetOverlayFiles')):
        return None, None
    original_sha = metadata['sourceFiles'].get(pack.name)
    if not original_sha:
        return None, None
    scenes = [godot.get('directMainScene'), *godot.get('directScenes', ())]
    index = pack_index(pack, helpers.safe_member)
    chapters = {rel for members in godot.get('chapterPacks', {}).values() for rel in members}
    if (index['removed'] or any(scene and scene['editable'] in files for scene in scenes)
            or chapters.intersection((config.name, godot['messageCatalog']))
            or (built / config.name).is_file() and config.name not in manifest['files']):
        return None, None
    main_files = {rel: digest for rel, digest in files.items() if rel not in chapters}
    sources = {**carrier_codec(exe), 'original': (pack, original_sha),
               'configuration': (config, godot['configurationSha256']),
               'copyPolicy': _ADAPTER_DIR / 'private-paths.json'}
    if args.get('assistEnabled') is True:
        from assist_script import TEMPLATES
        sources.update(assistTemplate=TEMPLATES / 'assist_script.gd',
                       assistRenderer=_ADAPTER_DIR / 'assist_script.py')
    if font:
        sources['font'] = font
    for rel, digest in main_files.items():
        # For an unchanged catalog the baseline proof is checked by the worker;
        # the intermediate file can be a workspace hardlink.
        if digest != manifest['files'][rel]['sha256']:
            sources['built:' + rel] = (destination(built, rel), digest)
    entry = cache.entry('main/' + pack.name, sources=sources, inputs={
        'recipe': 'godot4-pack-v1', 'physicalLayout': carrier_pack_layout(index),
        'godot': godot, 'mainFiles': carrier_text_plan(main_files, manifest),
        'builtConfiguration': manifest['files'].get(config.name),
        'fontSuffix': font.suffix.lower() if font else None})
    return entry, index


def install_chapter_packs(cache, chapter_edits, game, output, exe, metadata, manifest, cacheable, helpers):
    # Keep tool receipts private and publish only fully read-back chapter packs.
    with tempfile.TemporaryDirectory(prefix='.pinhao-chapters-', dir=output) as checked:
        for archive, (changes, omitted) in chapter_edits.items():
            original = destination(game, archive)
            rebuilt = destination(Path(checked), archive)
            entry = None
            index = pack_index(original, helpers.safe_member) if cacheable else None
            if index and index['format'] == 2 and index['version'][0] == 4:
                files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(changes)}
                sources = {**carrier_codec(exe), 'original': (original, metadata['sourceFiles'][archive]),
                           **{'built:' + rel: (destination(changes, rel), digest) for rel, digest in files.items()}}
                entry = cache.entry('chapter/' + archive, sources=sources, inputs={
                    'recipe': 'godot4-chapter-v1', 'repack': helpers.archive_tools.VERSION,
                    'physicalLayout': carrier_pack_layout(index), 'files': carrier_text_plan(files, manifest),
                    'remaps': metadata['godot'].get('chapterRemaps', {}).get(archive, {}), 'omitted': sorted(omitted)})
            if entry is None or entry.restore(rebuilt) is None:
                result = helpers.archive_tools.repack({'inputDir': str(changes), 'format': 'pck',
                                                       'originalArchive': str(original),
                                                       'outputFile': str(rebuilt)}, helpers, omit_pck_remaps=omitted)
                if entry is not None and entry.key:
                    members = {row['path']: row['sha256'] for row in result['members']}
                    if (result['memberReadback'] and all(members.get(rel) == digest for rel, digest in files.items())
                            and all(rel not in members for rel in omitted)
                            and pack_preserves_members(original, index, members, set(files) | set(omitted))):
                        entry.seal(rebuilt, {'members': members}, expected_sha256=result['sha256'])
            chapter_output = destination(output, archive)
            chapter_output.parent.mkdir(parents=True, exist_ok=True)
            rebuilt.replace(chapter_output)
