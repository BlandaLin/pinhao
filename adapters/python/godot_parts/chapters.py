"""Resolve mounted chapter packs, recover their scenes and route edits to their original owners."""
from __future__ import annotations

import hashlib
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import godot_chapter_scene_build
import godot_direct_scene
from godot_scene_bindings import CHAPTER_CALL, nested_pack_name, translation_scenes
import godot_source_trace
from rgss_archive import destination
import text_formats as formats

from .dialogue import IMPORTED_DIALOGUE_RESOURCE
from .literals import DISPLAY, DISPLAY_CALLS, script_literals, value_at
from .pack import exact, pack_index, packed_sha256, unpack_entry


def chapter_loads(text, *, nested=False, root_names=False):
    literals, code = script_literals(text)
    at = {start: value for start, _, value in literals}
    if nested:
        if re.search(r'\b(?:var|const|class|func)\s+(?:OS|ProjectSettings)\b', code):
            return
        # Only a directly reached load in a mounted startup callback can select a nested physical pack.
        code = ''.join(char if char in '\r\n' else masked for char, masked in zip(text, code))
        callback, indent = False, ''
        for line in re.finditer(r'[^\n]+', code):
            value = line[0].strip()
            if not value:
                continue
            prefix = line[0][:len(line[0]) - len(line[0].lstrip())]
            if not prefix:
                callback = bool(re.fullmatch(r'func\s+(?:_init|_enter_tree|_ready)\s*\(\s*\)\s*(?:->\s*void\s*)?:', value))
                indent = ''
                continue
            if not callback:
                continue
            if not indent:
                indent = prefix
            if indent != prefix:
                continue
            if re.match(r'return\b', value):
                callback = False
                continue
            match = CHAPTER_CALL.search(line[0])
            if not match or not match['join']:
                continue
            before, after = line[0][:match.start()].strip(), line[0][match.end():].strip()
            if not ((not before and not after) or (after == ':' and re.fullmatch(r'if(?:\s+not|\s*!)?', before))):
                continue
            value = at[line.start() + match.start('name')].removeprefix('./')
            name = nested_pack_name(value)
            if root_names and not name and re.fullmatch(r'[^/\\:\x00]+[.]pck', value, re.I):
                name = value
            if name:
                yield name
        return
    for match in CHAPTER_CALL.finditer(code):
        name = at[match.start('name')].removeprefix('./')
        if '/' not in name and '\\' not in name:
            yield name


def chapter_scene_target(raw, helpers):
    if len(raw) > 65536:
        raise ValueError('Oversized scene remap')
    lines = [line.strip() for line in raw.decode('utf-8-sig').splitlines()
             if line.strip() and not line.lstrip().startswith((';', '#'))]
    if not lines or lines[0] != '[remap]':
        raise ValueError('Missing scene remap section')
    fields = {}
    for line in lines[1:]:
        field = re.fullmatch(r'(path|type|uid)\s*=\s*"([^"\\]+)"', line)
        if not field or field[1] in fields:
            raise ValueError('Scene remap needs a single unconditional target')
        fields[field[1]] = field[2]
    target = fields.get('path', '')
    if not target.startswith('res://') or not target.endswith('.scn'):
        raise ValueError('Scene remap does not target a binary scene')
    return helpers.safe_member(target[6:])


def recover_chapter_scenes(pack, source, index, eligible, unresolved, helpers, *, executable, run, unpack):
    """Recover only same-pack remap/binary pairs. Keep every other exported asset out of the recovery job."""
    entries = {row['file']: row for row in index['entries']}
    remaps = [name for name in unresolved if name.endswith('.tscn.remap') and entries[name]['bytes'] <= 65536
              and eligible(name) and eligible(name.removesuffix('.remap'))]
    if not remaps or index['version'][0] != 4:
        return {}
    with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
        root = Path(scratch)
        view, recovered = root / 'input', root / 'recovered'
        unpack(pack, view, helpers, names=remaps)
        scene_targets = {}
        for remap in remaps:
            try:
                target = chapter_scene_target((view / remap).read_bytes(), helpers)
            except ValueError:
                (view / remap).unlink()
                continue
            if target not in entries or target not in unresolved or not eligible(target, internal=True):
                (view / remap).unlink()
                continue
            scene_targets[remap] = target
        if not scene_targets:
            return {}
        binaries = root / 'binaries'
        unpack(pack, binaries, helpers, names=set(scene_targets.values()))
        for target in set(scene_targets.values()):
            output = view / target
            output.parent.mkdir(parents=True, exist_ok=True)
            (binaries / target).rename(output)
        detail = run(executable(helpers.ROOT), ['--recover=' + str(view), '--output=' + str(recovered)])
        if re.search(r'(?:Failed conversions|Not converted|Lossy):\s+[1-9]', detail):
            raise ValueError('Unverified scene conversion')
        outputs = dict(helpers.files_in(recovered))
        result = {}
        for remap, target in scene_targets.items():
            logical = remap.removesuffix('.remap')
            converted = outputs.get(logical)
            if not converted:
                continue
            text, _, _ = formats.decode_source(converted.read_bytes())
            if not re.match(r'^\[gd_scene[\s\]]', text):
                continue
            result[logical] = {'target': target, 'remapSha256': helpers.digest_file(view / remap),
                               'targetSha256': helpers.digest_file(view / target),
                               'sourceSha256': helpers.digest_file(converted)}
        for logical in result:
            path = source / logical
            path.parent.mkdir(parents=True, exist_ok=True)
            outputs[logical].rename(path)
        return result


def chapter_sources(game, source, main, archives, helpers, *, unpack, recover_chapter_scenes,
                   game_files=(), direct_members=None, csv_sources=None):
    """Mount directly readable, unambiguous chapter members at their original res:// paths."""
    occupied, directories = {}, {}

    def register(name):
        key = name.casefold()
        keys = [key, key.rsplit('.', 1)[0]] if key.endswith(('.remap', '.import')) else [key]
        for resource in keys:
            occupied[resource] = occupied.get(resource, 0) + 1
        for parent in Path(name).parents:
            spelling = parent.as_posix()
            folded = spelling.casefold()
            if directories.setdefault(folded, spelling) != spelling:
                directories[folded] = None

    # Validate the recovered filesystem even for games that have no external chapters.
    direct_members = direct_members or {}
    archives = sorted(set(archives) | direct_members.keys())
    loads, nested_scripts, scripts, button_packs = set(direct_members), {}, {}, {}
    button_candidates = False
    csv_scripts, csv_loaders, csv_confirmed = {}, set(), set()
    check_csv_mounts = bool(csv_sources and csv_sources.archives - {csv_sources.main})
    # The game fingerprint already contains physical paths. Only inspect packs named by the recovered script.
    nested_packs = {rel for rel in game_files if '/' in rel and rel.lower().endswith('.pck')
                    and not helpers.excluded(rel)} if main.get('entries') and main['version'][0] == 4 else set()
    source_paths = dict(helpers.files_in(source))
    for rel, path in source_paths.items():
        if archives or nested_packs or check_csv_mounts:
            register(rel)
            if path.suffix.lower() == '.gd' and not rel.startswith('.') and not helpers.excluded(rel):
                script = formats.decode_source(path.read_bytes())[0]
                if archives:
                    loads.update(chapter_loads(script))
                if check_csv_mounts:
                    scripts[rel] = script
                    if 'load_resource_pack' in script:
                        csv_loaders.add(rel)
                    names = set(chapter_loads(script, nested=True, root_names=True)) & (nested_packs | set(archives))
                    if names:
                        csv_scripts[rel] = names
                if nested_packs:
                    scripts[rel] = script
                    if 'load_resource_pack' in script and 'change_scene_to_file' in script:
                        button_candidates = True
                    names = set(chapter_loads(script, nested=True)) & nested_packs
                    if names:
                        nested_scripts[rel] = names
    if (nested_scripts or button_candidates or csv_loaders) and 'project.godot' in source_paths:
        documents = {rel: formats.decode_source(path.read_bytes())[0]
                     for rel, path in source_paths.items() if rel.endswith(('.tscn', '.gd.uid'))
                     and not rel.startswith('.') and not helpers.excluded(rel)}
        documents.update(scripts)
        trace = None
        if button_candidates:
            navigation = [(source_paths[file], file, text) for file, text in scripts.items() if 'change_scene_to_' in text]
            trace = godot_source_trace.analyze(navigation, script_literals, value_at, DISPLAY, DISPLAY_CALLS)
        mounted = translation_scenes(source_paths['project.godot'].read_text(encoding='utf-8-sig'),
                                     documents, trace, pack_requests=button_packs)[0]
        confirmed = {archive for script in mounted & nested_scripts.keys() for archive in nested_scripts[script]}
        button_packs = {archive: scenes for archive, scenes in button_packs.items()
                        if archive in nested_packs and archive not in confirmed}
        csv_confirmed = {archive for script in mounted & csv_scripts.keys() for archive in csv_scripts[script]}
        csv_confirmed.update(button_packs)
        for script in csv_loaders & mounted:
            csv_sources.mount_hints(scripts[script], script_literals, CHAPTER_CALL)
        confirmed.update(button_packs)
        archives = sorted(set(archives) | confirmed)
        loads.update(confirmed)
    if not archives:
        return {}, {}, [], [], {}
    for name in [row['file'] for row in main['entries']] + main['removed']:
        register(name)

    def eligible(name, internal=False, unmounted_copies=0):
        key = name.casefold()
        imported_dialogue = bool(IMPORTED_DIALOGUE_RESOURCE.match(name))
        hidden_target = (internal and key.startswith('.godot/exported/')) or imported_dialogue
        return ((not key.startswith('.') or hidden_target)
                and not helpers.excluded(name) and occupied[key] == 1 + unmounted_copies and key not in directories
                and all(parent.as_posix().casefold() not in occupied
                        and directories[parent.as_posix().casefold()] == parent.as_posix()
                        for parent in Path(name).parents))

    issues, indexes, members, remapped, catalogs = [], {}, {}, {}, {}
    plain_extensions = ('.tscn', '.tres', '.gd', '.json')
    unmounted_counts = {}

    def pending(archive, message, names=()):
        issues.append({'kind': 'godot_additional_packs', 'file': archive, 'message': message,
                       **({'memberCount': len(names), 'members': sorted(names)[:8]} if names else {})})

    for archive in archives:
        try:
            index = pack_index(game / archive, helpers.safe_member)
        except ValueError as error:
            pending(archive, '无法读取章节包目录：' + str(error))
            continue
        if csv_sources is not None:
            csv_sources.observe(archive, index)
        unmounted_godot3_pack = (direct_members and archive not in loads and main['version'][0] == index['version'][0] == 3
                                 and not index['offset'] and not index['removed'])
        for name in [row['file'] for row in index['entries']] + index['removed']:
            register(name)
            if unmounted_godot3_pack and name.lower().endswith(plain_extensions):
                unmounted_counts[name] = 1 + unmounted_counts.get(name, 0)
        if archive not in loads:
            pending(archive, '未能从主包脚本确认这个附加包的加载路径，需要核对后再接入。')
        elif index['offset'] or index['removed'] or index['version'][0] != main['version'][0]:
            pending(archive, '章节包的位置、删除操作或引擎版本需要单独核对。')
        else:
            indexes[archive] = index

    for archive, index in indexes.items():
        if archive in button_packs:
            paths = {entry['file'] for entry in index['entries']}
            if not any((scene in paths or scene + '.remap' in paths) and eligible(scene)
                       for scene in button_packs[archive]):
                pending(archive, '按钮指定的场景未能唯一定位到这个章节包。', button_packs[archive])
                continue
        if csv_sources and archive in csv_confirmed:
            csv_sources.mounted.add(archive)
        selected, unresolved = [], []
        for entry in index['entries']:
            name = entry['file']
            extension = Path(name).suffix.lower()
            if name in direct_members.get(archive, ()):
                continue
            if helpers.excluded(name) or extension in ('.wav', '.ogg', '.mp3', '.flac', '.ttf', '.otf',
                                                       '.woff', '.woff2', '.gdshader', '.shader', '.glsl', '.uid'):
                continue
            if index['version'][0] == 4 and extension in ('.mo', '.po', '.translation') and eligible(name):
                # The scene that registers the language table may itself live in this chapter.
                catalogs[name] = (archive, entry)
            # An edit to an ordinary member stays in its proven physical chapter. An
            # unmounted namesake still needs investigation but does not own that edit.
            elif extension in plain_extensions and eligible(
                    name, unmounted_copies=unmounted_counts.get(name, 0) if archive in direct_members else 0):
                selected.append(name)
            else:
                unresolved.append(name)
        if selected:
            with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
                stage = Path(scratch) / 'members'
                try:
                    unpack(game / archive, stage, helpers, names=selected)
                except ValueError as error:
                    pending(archive, '章节资源校验失败：' + str(error), selected + unresolved)
                    continue
                accepted = []
                for name in selected:
                    staged = stage / name
                    try:
                        formats.decode_source(staged.read_bytes())
                    except UnicodeError:
                        unresolved.append(name)
                        continue
                    target = source / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    staged.rename(target)
                    accepted.append(name)
                if accepted:
                    members[archive] = sorted(accepted)
        reason = '这些成员的格式、编码或装载归属需要单独核对，尚未接入自动提取。'
        unresolved = set(unresolved)
        try:
            scenes = recover_chapter_scenes(game / archive, source, index, eligible, unresolved, helpers)
        except (ValueError, subprocess.TimeoutExpired):
            scenes = {}
            reason = '编译场景未能通过还原与校验，剩余成员需要技术核对。'
        if scenes:
            remapped[archive] = scenes
            members[archive] = sorted([*members.get(archive, []), *scenes])
            for name, scene in scenes.items():
                unresolved.discard(name + '.remap')
                unresolved.discard(scene['target'])
        if unresolved:
            pending(archive, reason, unresolved)
            if csv_sources and archive in csv_sources.mounted:
                csv_sources.chapter_reviews.append((issues[-1], unresolved))
    return members, remapped, issues, archives, catalogs


def final_direct_scene(args, helpers):
    """Read the editable scene from the published pack, including a compiled replacement."""
    archive = helpers.clean_path(helpers.path_arg(args, 'archive'))
    reference = helpers.clean_path(helpers.path_arg(args, 'originalArchive'))
    output = helpers.fresh(helpers.path_arg(args, 'outputDir'), (archive, reference))
    scene = args['binding']
    owner = helpers.safe_member(scene['archive'])
    original, editable = (helpers.safe_member(scene[key]) for key in ('original', 'editable'))
    if (not original.lower().endswith('.scn') or archive.name != Path(owner).name
            or reference.name != archive.name or editable != godot_direct_scene._editable_name(original, owner)
            or helpers.excluded(original)):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品场景与提取记录的资源路径不一致。')
    def entries(pack):
        index = pack_index(pack, helpers.safe_member)
        if index['version'][0] != 3 or index['removed']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '资源包不符合提取时的 Godot 场景格式。')
        return {row['file']: row for row in index['entries']}

    source_entries, final_entries = entries(reference), entries(archive)
    if original not in source_entries or original not in final_entries:
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原版或成品缺少对应的二进制场景。')
    with reference.open('rb') as stream:
        if packed_sha256(stream, source_entries[original]) != scene['originalSha256']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原版场景与这个翻译条目的来源不一致。')
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch, archive.open('rb') as stream:
        temp = Path(scratch)
        remap = final_entries.get(original + '.remap')
        if any(name in final_entries for name in (original + '.import', editable + '.remap', editable + '.import')):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品包含未经确认的场景重映射。')
        if remap:
            expected = godot_direct_scene._remap(editable).encode('utf-8')
            stream.seek(remap['offset'])
            if (scene.get('binaryOverride') or editable not in final_entries or remap['bytes'] > 65536
                    or exact(stream, remap['bytes']).replace(b'\r\n', b'\n') != expected
                    or packed_sha256(stream, final_entries[original]) != scene['originalSha256']):
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品的实际场景映射与译入方式不符。')
            visible = temp / 'final.tscn'
            unpack_entry(stream, final_entries[editable], visible)
        else:
            if editable in final_entries:
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品含有未绑定到游戏入口的译入场景。')
            binary = temp / 'final.scn'
            unpack_entry(stream, final_entries[original], binary)
            visible = godot_chapter_scene_build.read_binary_scene(binary, original, editable, temp / 'readback', helpers)
        target = destination(output, editable)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(visible, target)
    return {'outputDir': str(output), 'archiveHash': helpers.digest_file(archive), 'files': 1}


def check_chapter_remap(stream, rel, baseline_sha, binding, entries, original_names, helpers):
    remap = entries.get(rel + '.remap')
    target = entries.get(binding.get('target'))
    if (rel.casefold() in original_names or (rel + '.import').casefold() in original_names
            or not rel.lower().endswith('.tscn') or not remap or not target
            or remap['bytes'] > 65536 or binding.get('sourceSha256') != baseline_sha):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter scene remap layout differs: ' + rel)
    stream.seek(remap['offset'])
    raw = exact(stream, remap['bytes'])
    if (hashlib.sha256(raw).hexdigest() != binding.get('remapSha256')
            or chapter_scene_target(raw, helpers) != target['file']
            or packed_sha256(stream, target) != binding.get('targetSha256')):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter scene remap source differs: ' + rel)


def take_chapter_edits(game, stage, scratch, changed, main_index, metadata, manifest, helpers):
    """Move edited logical resources out of the main pack and back to their verified owners."""
    edits = {}
    touched = {name.removeprefix('res://') for name in changed}
    godot = metadata['godot']
    if not touched or not godot.get('chapterPacks'):
        return edits
    occupied = {row['file'].casefold() for row in main_index['entries']} | {
        rel.casefold() for rel in main_index.get('removed', ())}
    occupied.update(name.rsplit('.', 1)[0] for name in list(occupied) if name.endswith(('.remap', '.import')))
    for archive, members in godot['chapterPacks'].items():
        selected = sorted(touched.intersection(members))
        if not selected:
            continue
        if (archive not in godot['additionalArchives'] or archive not in metadata['sourceFiles']
                or archive in metadata['archives'] or not archive.lower().endswith('.pck')):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter pack source is unverified: ' + archive)
        original = destination(game, archive)
        index = pack_index(original, helpers.safe_member)
        if index['offset'] or index['removed']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter needs a standalone resource pack: ' + archive)
        entries = {row['file']: row for row in index['entries']}
        original_names = {name.casefold() for name in entries}
        bindings = godot.get('chapterRemaps', {}).get(archive, {})
        changes, omitted = destination(scratch, archive), []
        with original.open('rb') as stream:
            for rel in selected:
                if rel.casefold() in occupied or rel not in manifest['files']:
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter resource ownership differs: ' + rel)
                baseline = manifest['files'][rel]['sha256']
                if rel in bindings and index['version'][0] == 4:
                    check_chapter_remap(stream, rel, baseline, bindings[rel], entries, original_names, helpers)
                elif (rel in bindings or rel not in entries or (rel + '.remap').casefold() in original_names
                      or packed_sha256(stream, entries[rel]) != baseline):
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter resource ownership differs: ' + rel)
                occupied.add(rel.casefold())
                staged = destination(stage, rel)
                if helpers.digest_file(staged) == baseline:
                    staged.unlink()
                    continue
                if rel in bindings:
                    omitted.append(rel + '.remap')
                target = destination(changes, rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                staged.replace(target)
        if changes.is_dir():
            edits[archive] = (changes, omitted)
    return edits
