"""Recover and bind a directly launched Godot 3 binary main scene."""
import hashlib
import itertools
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile

from godot3_pack_mounts import mounted_archives
from godot_scene_bindings import CONFIG, QUOTED, SECTIONS
from rgss_archive import destination


PROJECT_SETTINGS = re.compile(CONFIG.pattern + r'|^[ \t]*((?:run/main_scene|remapped_paths|translation_remaps)'
                              r'(?:\.[\w.-]+)?)[ \t]*=', CONFIG.flags)
VARIANT_TOKEN = re.compile(QUOTED + r'|;[^\n]*|PoolStringArray\s*\(|[^\s]')


def _settings(config):
    section, settings, remaps = '', [], []
    for match in PROJECT_SETTINGS.finditer(config):
        header, key, value, nonliteral = match.groups()
        if header:
            section = header
        elif key or nonliteral:
            name = (key or nonliteral).split('.')[0]
            if section == 'application' and name == 'run/main_scene':
                settings.append((key or nonliteral, value[1:-1] if value else ''))
            elif (section, name) in (('path_remap', 'remapped_paths'), ('locale', 'translation_remaps')):
                remaps.append((section, key or nonliteral, match.start(3) if value else match.end()))
    return settings, remaps


def _remap_value(config, start):
    """Read the string arrays and dictionaries used by Godot 3 ProjectSettings."""
    parts, closing = [], []
    for match in VARIANT_TOKEN.finditer(config, start):
        token = match[0]
        if token.startswith(';'):
            continue
        if token.startswith('PoolStringArray'):
            closing.append(')')
            parts.append('[')
        elif token in ('[', '{'):
            closing.append(']' if token == '[' else '}')
            parts.append(token)
        elif token in (']', ')', '}'):
            if not closing or closing.pop() != token:
                break
            parts.append(']' if token == ')' else token)
            if not closing:
                return json.loads(''.join(parts))
        elif closing and (token.startswith('"') or token in (',', ':')):
            parts.append(token)
        else:
            break
        if len(closing) > 2:
            break
    raise ValueError('项目中的资源映射格式需要确认。')


def _editable_name(original, archive=None):
    # A sibling preserves the base directory for relative scene resource paths.
    identity = archive + '\0' + original if archive else original
    suffix = hashlib.sha256(identity.encode('utf-8')).hexdigest()[:16]
    return str(PurePosixPath(original).with_name('pinhao_main_' + suffix + '.tscn'))


def _occupied(index, names):
    names = {name.casefold() for name in names}
    occupied = names | {p.as_posix() for name in names for p in PurePosixPath(name).parents}
    descendants = tuple(name + '/' for name in names)
    for entry in itertools.chain((row['file'] for row in index['entries']), index.get('removed', ())):
        name = entry.casefold()
        if name in occupied or name.startswith(descendants):
            return True
    return False


def _check_other_packs(folder, archives, names, helpers, read_index):
    for archive in archives:
        other = helpers.clean_path(destination(folder, helpers.safe_member(archive)))
        if read_index is None or _occupied(read_index(other, helpers.safe_member), names):
            raise ValueError(f'资源包 {archive} 可能覆盖启动场景或它的编辑副本。')


def _remap(target):
    return '[remap]\npath=' + json.dumps('res://' + target, ensure_ascii=False) + '\n'


def _existing_text_scene(target, index, source, helpers):
    if not target.startswith('res://') or not target.endswith('.tscn'):
        return False
    rel = target[6:]
    if (helpers.safe_member(rel) != rel or helpers.excluded(rel)
            or any(part.startswith('.') for part in PurePosixPath(rel).parts)
            or _occupied(index, (rel + '.import', rel + '.remap'))):
        return False
    entry = next((row for row in index['entries'] if row['file'] == rel), None)
    path = helpers.clean_path(destination(source, rel))
    if not entry or not path.is_file():
        return False
    with path.open('rb') as stream:
        if hashlib.file_digest(stream, 'md5').hexdigest() != entry['md5']:
            return False
    scene = path.read_text(encoding='utf-8-sig')
    return _is_scene(scene)


def _is_scene(text):
    return (bool(re.match(r'^\[gd_scene\b[^\]\n]*\bformat=2\]', text))
            and any(section[1] == 'node' for section in SECTIONS.finditer(text)))


def _project_redirect(config, remaps, original):
    targets = []
    for section, key, start in remaps:
        value = _remap_value(config, start)
        if section == 'locale' and isinstance(value, dict):
            if 'res://' + original in value:
                raise ValueError('不同语言可能指定不同的启动场景。')
        elif (section == 'path_remap' and isinstance(value, list) and len(value) % 2 == 0
              and all(isinstance(item, str) for item in value)):
            for src, dst in zip(value[::2], value[1::2]):
                if src == 'res://' + original:
                    targets.append(dst if key == 'remapped_paths' else None)
        else:
            raise ValueError('项目中的资源映射格式需要确认。')
    if not targets:
        return None
    if len(targets) == 1 and targets[0] and sum(section == 'path_remap' for section, _, _ in remaps) == 1:
        return targets[0]
    raise ValueError('项目对启动场景的映射有多个可能结果。')


def convert_scene(view, output, original, editable, codec, run, helpers):
    """Recover a real node tree from one binary scene in a private temporary project."""
    binary = destination(view, original)
    with binary.open('rb') as reader:
        if reader.read(4) not in (b'RSRC', b'RSCC'):
            raise ValueError('启动场景没有可验证的 Godot 二进制资源标记。')
    (view / 'project.godot').write_text('config_version=4\n', encoding='utf-8')
    destination(view, editable + '.remap').write_text(_remap(original), encoding='utf-8')
    detail = run(codec, ['--recover=' + str(view), '--output=' + str(output)])
    if (not re.search(r'Successfully converted:\s*1\b', detail)
            or re.search(r'(?:Failed conversions|Not converted|Lossy):\s*[1-9]', detail)):
        raise ValueError('场景未成功转换为可编辑的节点。')
    converted = helpers.clean_path(destination(output, editable))
    if not _is_scene(converted.read_text(encoding='utf-8-sig')):
        raise ValueError('恢复结果缺少完整的 Godot 3 场景节点。')
    return converted


def recover_main(pack, index, source, config_text, collector, helpers, codec, run, unpack_entry,
                 *, additional_archives=(), read_index=None, script_literals=None):
    if pack is None or index['version'][0] != 3:
        return []
    settings, remaps = _settings(config_text)
    members = [value[6:] for _, value in settings if value.startswith('res://') and value.lower().endswith('.scn')]
    if not members:
        return []
    original = members[0]
    def pending(archive, error, verified_pack=True):
        collector.review.append({'kind': 'godot_direct_scene_unresolved', 'category': 'extraction-failure',
                                 'file': archive, **({'archiveFormat': 'pck'} if verified_pack else {}),
                                 'members': members, 'memberCount': len(members),
                                 'message': '二进制启动场景的文字仍需检查。', 'detail': str(error)[:400]})

    recoverable = (OSError, ValueError, subprocess.SubprocessError)
    try:
        if len(settings) != 1 or settings[0][0] != 'run/main_scene':
            raise ValueError('启动场景有多项配置，需要确认实际生效的入口。')
        redirect = _project_redirect(config_text, remaps, original)
        if redirect:
            if not _existing_text_scene(redirect, index, source, helpers):
                raise ValueError('项目重新指定了启动场景，目的资源仍需核对。')
            logical = redirect[6:]
            _check_other_packs(pack.parent, additional_archives, (logical, logical + '.remap', logical + '.import'),
                               helpers, read_index)
            return []
        if (helpers.safe_member(original) != original or helpers.excluded(original)
                or any(part.startswith('.') for part in PurePosixPath(original).parts)):
            raise ValueError('启动场景的路径需要确认。')
        indexes = {pack.name: index}
        owners = {}
        needs_binary = False
        for name in additional_archives:
            try:
                if read_index is None:
                    raise ValueError('没有可用的资源包目录。')
                other = helpers.clean_path(destination(pack.parent, helpers.safe_member(name)))
                indexes[name] = read_index(other, helpers.safe_member)
            except recoverable as error:
                needs_binary = True
                pending(name, f'无法核对资源包 {name} 的启动场景：{error}', verified_pack=False)
        for name, directory in indexes.items():
            entry = next((row for row in directory['entries'] if row['file'] == original), None)
            if _occupied(directory, (original + '.remap', original + '.import')):
                reason = f'资源包 {name} 的启动场景有额外的路径映射。'
                if name == pack.name:
                    raise ValueError(reason)
                needs_binary = True
                pending(name, reason)
                continue
            if entry:
                owners[name] = entry
            elif name == pack.name:
                raise ValueError(f'资源包 {name} 中启动场景的名称或位置需要确认。')
            elif _occupied(directory, (original,)):
                needs_binary = True
                pending(name, f'资源包 {name} 中启动场景的名称或位置需要确认。')

        # In a single pack, the editable sibling becomes a runtime remap only on edit.
        # In an overlay set, each translated scene stays in its own binary member.
        needs_binary = needs_binary or len(owners) > 1
        bindings, mounted = [], set()
        for archive, entry in owners.items():
            if archive != pack.name and (archive not in mounted or indexes[archive]['version'][0] != 3
                                         or indexes[archive]['removed'] or indexes[archive]['offset']):
                pending(archive, f'资源包 {archive} 的同名场景尚未确认从可玩的入口挂载。')
                continue
            try:
                editable = _editable_name(original, archive)
                reserved = (editable, editable + '.remap', editable + '.import')
                # A private conversion is staged in isolation and never mounted by sibling packs.
                occupied_indexes = (index, indexes[archive]) if needs_binary else indexes.values()
                if (any(_occupied(directory, reserved) for directory in occupied_indexes)
                        or any(helpers.clean_path(destination(source, path)).exists() for path in reserved)):
                    raise ValueError('启动场景的编辑副本路径已被占用。')
                with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
                    view, output = Path(scratch) / 'input', Path(scratch) / 'result'
                    binary = destination(view, original)
                    with destination(pack.parent, archive).open('rb') as stream:
                        unpack_entry(stream, entry, binary)
                    converted = convert_scene(view, output, original, editable, codec, run, helpers)
                    if archive == pack.name and len(owners) > 1 and script_literals is not None:
                        scene = converted.read_text(encoding='utf-8-sig')
                        mounted = mounted_archives(source, config_text, original, scene, pack, index, helpers, script_literals)
                    binding = {'archive': archive, 'original': original, 'editable': editable,
                               'originalSha256': helpers.digest_file(binary), 'editableSha256': helpers.digest_file(converted)}
                    if needs_binary:
                        binding['binaryOverride'] = True
                    target = helpers.clean_path(destination(source, editable))
                    target.parent.mkdir(parents=True, exist_ok=True)
                    if os.name == 'nt':
                        converted.rename(target)
                    else:
                        os.link(converted, target)
                    bindings.append(binding)
            except recoverable as error:
                pending(archive, error)
        return bindings
    except recoverable as error:
        pending(pack.name, error)
        return []


def stage_remap(stage, binding, changed, manifest, helpers):
    if not binding:
        return
    editable = binding.get('editable')
    if 'res://' + str(editable) not in changed:
        return
    original = binding.get('original', '')
    if (helpers.safe_member(original) != original or not original.lower().endswith('.scn')
            or editable != _editable_name(original, binding.get('archive')) or not binding.get('editableSha256')
            or manifest['files'].get(editable, {}).get('sha256') != binding['editableSha256']):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '启动场景的编辑副本与工作区基线不一致。')
    binary = helpers.clean_path(destination(stage, original))
    target = helpers.clean_path(destination(stage, editable))
    remap = helpers.clean_path(destination(stage, original + '.remap'))
    if (not binary.is_file() or helpers.digest_file(binary) != binding.get('originalSha256') or not target.is_file()
            or remap.exists() or any(destination(stage, path).exists() for path in (
                original + '.import', editable + '.import', editable + '.remap'))):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '启动场景的原文件或路径映射已改变。')
    if helpers.digest_file(target) == binding['editableSha256']:
        target.unlink()
        return
    with remap.open('x', encoding='utf-8') as output:
        output.write(_remap(editable))
