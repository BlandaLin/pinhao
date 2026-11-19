"""Write translated Godot 3 scenes back into the PCK that supplied their source."""
from itertools import zip_longest
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import godot_direct_scene
from rgss_archive import destination


def read_binary_scene(binary, original, editable, scratch, helpers):
    """Recover this one physical scene to a verified text scene in a new scratch view."""
    import godot_native as godot
    original, editable = helpers.safe_member(original), helpers.safe_member(editable)
    if (not original.lower().endswith('.scn') or not editable.endswith('.tscn')
            or Path(original).parent != Path(editable).parent):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '场景读取位置无效。')
    scratch.mkdir(exist_ok=True, parents=True)
    if any(scratch.iterdir()):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '读取场景需要独立的临时目录。')
    view = scratch / 'view'
    view.mkdir()
    target = destination(view, original)
    target.parent.mkdir(exist_ok=True, parents=True)
    shutil.copyfile(helpers.clean_path(binary), target)
    return godot_direct_scene.convert_scene(view, scratch / 'recovered', original, editable,
                                            godot.executable(helpers.ROOT), godot.run, helpers)


def _scene_parts(text):
    """Keep structure verbatim; Godot may reserialize equivalent quoted escapes."""
    import godot_native as godot
    start = 0
    for quoted in re.finditer(godot_direct_scene.QUOTED, text):
        yield text[start:quoted.start()]
        value = godot.value_at(text, quoted.start())
        yield value[0] if value and value[1] == quoted.end() else quoted[0]
        start = quoted.end()
    yield text[start:]


def _compile_scene(staged, original, editable, temp, helpers):
    import godot_native as godot
    output = temp / 'compiled'
    output.mkdir()
    godot.run(godot.executable(helpers.ROOT), ['--txt-to-bin=' + str(staged), '--output=' + str(output)])
    binary = output / Path(editable).with_suffix('.scn').name
    with binary.open('rb') as f:
        header = f.read(24)
    if (len(header) != 24 or header[:4] != b'RSRC'
            or int.from_bytes(header[12:16], 'big' if any(header[4:8]) else 'little') != 3):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '译入场景没有生成同代 Godot 二进制资源。')
    recovered = read_binary_scene(binary, original, editable, temp / 'readback', helpers)
    source = staged.read_text(encoding='utf-8-sig')
    checked = recovered.read_text(encoding='utf-8-sig')
    if source != checked and any(left != right for left, right in zip_longest(_scene_parts(source), _scene_parts(checked))):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '译入后二进制场景的节点、文字或依赖与定稿不一致。')
    return binary


def stage_scene_edits(game, stage, scratch, changed, metadata, manifest, chapter_edits, helpers):
    """Replace only a changed owner's binary; a later mount must retain its own scene."""
    import godot_native as godot
    for binding in metadata['godot'].get('directScenes', ()):
        editable = binding['editable']
        if not binding.get('binaryOverride') or 'res://' + editable not in changed:
            continue
        archive, original = binding['archive'], binding['original']
        main = archive in metadata['archives']
        if (helpers.safe_member(archive) != archive or archive not in metadata['sourceFiles']
                or not main and not archive.lower().endswith('.pck')
                or helpers.safe_member(original) != original or not original.lower().endswith('.scn')
                or editable != godot_direct_scene._editable_name(original, archive)
                or not binding.get('editableSha256')
                or manifest['files'].get(editable, {}).get('sha256') != binding['editableSha256']):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '场景的原包、编辑位置或基线不匹配。')
        staged = destination(stage, editable)
        pack = destination(game, archive)
        index = godot.pack_index(pack, helpers.safe_member)
        entries = {entry['file']: entry for entry in index['entries']}
        reserved = (editable, editable + '.remap', editable + '.import', original + '.remap', original + '.import')
        if (index['version'][0] != 3 or (not main and index['offset']) or index.get('removed')
                or original not in entries or godot_direct_scene._occupied(index, reserved)):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原包的场景位置或映射已经改变。')
        with pack.open('rb') as stream:
            if godot.packed_sha256(stream, entries[original]) != binding.get('originalSha256'):
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原包中的场景与提取基线不一致。')
        if helpers.digest_file(staged) == binding['editableSha256']:
            staged.unlink()
            continue
        scratch.mkdir(exist_ok=True, parents=True)
        with tempfile.TemporaryDirectory(dir=scratch) as conversion:
            try:
                binary = _compile_scene(staged, original, editable, Path(conversion), helpers)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                raise helpers.WorkerError('GODOT_PACK_MISMATCH',
                                          f'无法验证 {archive} 中的 {original}：{error}') from error
            owner = stage if main else chapter_edits.setdefault(archive, (destination(scratch, archive), []))[0]
            target = destination(owner, original)
            if main:
                if helpers.digest_file(target) != binding['originalSha256']:
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', '有其他改动也指向此启动场景。')
            elif target.exists():
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '有其他改动也指向此章节场景。')
            target.parent.mkdir(exist_ok=True, parents=True)
            binary.replace(target)
        staged.unlink()
