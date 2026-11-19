"""Identify Godot 3 replacement PCK mounts in scripts actually attached at startup."""
import hashlib
import posixpath
import re

from godot_scene_bindings import BUTTON_TYPES, CONFIG, _scene_structure
from rgss_archive import destination


# A physical sibling of the executable is distinct from a res:// member in its PCK.
EXTERNAL = r'OS\s*\.\s*get_executable_path\(\)\s*\.\s*get_base_dir\(\)\s*\.\s*plus_file\(\s*\x00\s*\)'
LOCAL = r'(?:var|const)\s+(\w+)(?:\s*:\s*String)?\s*:?=\s*'
BIND_PACK = re.compile(LOCAL + '(' + EXTERNAL + ')')
MOUNT = re.compile(r'(?<![\w.])ProjectSettings\s*\.\s*load_resource_pack\s*\(\s*(' + EXTERNAL +
                   r'|\w+)\s*(?:,\s*true\s*(?:,\s*0\s*)?)?\)')
HEADER = re.compile(r'func\s+(\w+)\s*\(\s*\)\s*(?:->\s*void\s*)?:')
SCENE_LOAD = re.compile(r'var\s+(\w+)(?:\s*:\s*PackedScene)?\s*:?=\s*ResourceLoader\.load\('
                        r'\s*(?P<url>\x00)\s*,\s*(?P<kind>\x00)\s*,\s*true\s*\)')
TRANSITION = re.compile(r'get_tree\(\)\.(?:change_scene_to\(\s*|call_deferred\(\s*(?P<defer>\x00)\s*,\s*)'
                        r'(?P<scene>\w+)\s*\)')
STARTUP = {'_ready', '_enter_tree', '_init'}
CONNECT = re.compile(r'(?:\$(?P<node>\w+(?:/\w+)*|\x00)|get_node\(\s*(?P<path>\x00)\s*\))'
                     r'\.connect\(\s*(?P<signal>\x00)\s*,\s*self\s*,\s*(?P<method>\x00)\s*\)')
HAS_NODE = re.compile(r'if\s+has_node\(\s*(\x00)\s*\)\s*:')
DIRECT_CHANGE = re.compile(r'get_tree\(\)\.(?:reload_current_scene\(\s*\)|change_scene\(\s*(\x00)\s*\))')


def _scene_callbacks(scene, original):
    def resolve(file, path, uid):
        return path[6:] if path.startswith('res://') else posixpath.normpath(posixpath.join(posixpath.dirname(file), path))

    nodes, scripts, _, flags, connections = _scene_structure(original, scene, resolve)
    callbacks = {script: set(STARTUP) for script in scripts.values() if script}
    buttons = set()
    for sender, kind in nodes.items():
        if kind not in BUTTON_TYPES or flags.get(sender, {}).get('disabled', False) is not False:
            continue
        branch = sender
        while flags.get(branch, {}).get('visible', True) is True:
            if not branch:
                buttons.add(sender)
                break
            branch = posixpath.dirname(branch)
    for sender, receiver, method in connections:
        if sender in buttons and scripts.get(receiver):
            callbacks[scripts[receiver]].add(method)
    return callbacks, scripts, nodes, buttons


def _statements(code, methods):
    method = None
    for line in re.finditer(r'[^\r\n]+', code):
        body = line[0].strip()
        if not body:
            continue
        indent = len(line[0]) - len(line[0].lstrip())
        if not indent:
            header = HEADER.fullmatch(body)
            method = header[1] if header and header[1] in methods else None
            if method:
                blocks, skipped = [], None
                yield method, line.start(), (), ''
            continue
        if method is None:
            continue
        # Blocks have identities, so a variable set in one branch cannot select a pack in its sibling.
        while blocks and indent <= blocks[-1][0]:
            blocks.pop()
        scope = tuple(offset for _, offset in blocks)
        pos = line.start() + indent
        if skipped is not None and scope[:len(skipped)] == skipped:
            continue
        skipped = None
        if body.endswith(':'):
            blocks.append((indent, pos))
        if re.match(r'(?:if|elif|while)\s+(?:false|0)\s*:', body):
            skipped = (*scope, pos)
            continue
        if re.match(r'(?:return|break|continue)\b', body):
            skipped = scope
            continue
        yield method, pos, scope, body


def _connected_buttons(code, by_offset, receivers, nodes, buttons):
    guards = {}
    for _, pos, scope, body in _statements(code, STARTUP):
        if body.endswith(':'):
            guard = HAS_NODE.fullmatch(body)
            guards[pos] = by_offset.get(pos + guard.start(1)) if guard else None
        connect = CONNECT.fullmatch(body)
        if not connect or by_offset.get(pos + connect.start('signal')) != 'pressed':
            continue
        required = [guards.get(parent) for parent in scope]
        if None in required:
            continue
        path = connect['node']
        if not path or path == '\0':
            path = by_offset.get(pos + connect.start('node' if path else 'path'))
        if not path:
            continue
        for receiver in receivers:
            if (posixpath.normpath(posixpath.join(receiver, path)) in buttons and
                    all(posixpath.normpath(posixpath.join(receiver, item)) in nodes for item in required)):
                yield by_offset[pos + connect.start('method')]
                break


def _mounted_names(text, methods, original, autoload, scan, receivers=(), nodes=(), buttons=()):
    literals, code = scan(text)
    by_offset = {start: value for start, _, value in literals}
    if re.search(r'\b(?:var|const|class|func)\s+(?:OS|ProjectSettings|ResourceLoader|get_tree)\b', code):
        return
    code = ''.join(raw if raw in '\r\n' else masked for raw, masked in zip(text, code))
    if '.connect' in code and buttons:
        methods = methods.union(_connected_buttons(code, by_offset, receivers, nodes, buttons))
    for method, pos, scope, body in _statements(code, methods):
        if not body:
            before_main = autoload and method in STARTUP
            names, selected, loaded = {}, None, {}
            failed_mount_scope = None
            continue
        if failed_mount_scope is not None and scope[:len(failed_mount_scope)] == failed_mount_scope:
            continue
        failed_mount_scope = None

        assignment = re.match(r'(?:(?:var|const)\s+)?(\w+)\s*(?::\s*\w+\s*)?(?:=|:=|\+=)', body)
        if assignment:
            names.pop(assignment[1], None)
            loaded.pop(assignment[1], None)
        bound = BIND_PACK.fullmatch(body)
        if bound:
            names[bound[1]] = scope, by_offset.get(pos + body.index('\0'))
            continue
        if 'load_resource_pack' in body:
            selected = None
            mount = MOUNT.search(body)
            if not mount:
                continue
            before, after = body[:mount.start()].strip(), body[mount.end():].strip()
            if not ((before, after) in (('', ''), ('if', ':'), ('if not', ':'), ('if not', ': return'))
                    or (re.fullmatch(LOCAL, before) and not after)
                    or (re.fullmatch(r'print\(\s*\x00\s*,', before) and after == ')')):
                continue
            if '\0' in mount[1]:
                name = by_offset.get(pos + mount.start(1) + mount[1].index('\0'))
            else:
                owner, name = names.get(mount[1], ((), None))
                if owner != scope[:len(owner)]:
                    continue
            if name:
                name = name.removeprefix('./')
                if before_main:
                    yield name
                selected = (scope + (pos,) if before == 'if' else scope), name
                if before == 'if not' and after == ':':
                    # The successful mount cannot show a scene through its failure handler.
                    failed_mount_scope = (*scope, pos)
            continue

        # Once the main scene was already loaded, mounting a PCK alone doesn't show its dialogue.
        # Verify the uncached scene load and the transition to that specific PackedScene.
        direct = DIRECT_CHANGE.fullmatch(body)
        if direct and selected and selected[0] == scope[:len(selected[0])]:
            if not direct[1] or by_offset.get(pos + direct.start(1)) == 'res://' + original:
                yield selected[1]
            continue
        reload = SCENE_LOAD.fullmatch(body)
        if reload and selected and selected[0] == scope[:len(selected[0])]:
            path = by_offset.get(pos + reload.start('url'))
            kind = by_offset.get(pos + reload.start('kind'))
            if path == 'res://' + original and kind in ('PackedScene', ''):
                loaded[reload[1]] = scope, selected[1]
        transition = TRANSITION.fullmatch(body)
        if transition:
            if transition['defer'] and by_offset.get(pos + transition.start('defer')) != 'change_scene_to':
                continue
            owner, name = loaded.get(transition['scene'], ((), None))
            if name and owner == scope[:len(owner)]:
                yield name


def _script_bytes(source, script, entries, pack, helpers):
    if helpers.safe_member(script) != script or script + '.import' in entries:
        return None
    path = helpers.clean_path(destination(source, script))
    if not path.is_file():
        return None
    remap = entries.get(script + '.remap')
    if remap:
        compiled = script[:-3] + '.gdc'
        if compiled not in entries or remap['bytes'] > 4096:
            return None
        with pack.open('rb') as stream:
            stream.seek(remap['offset'])
            raw = stream.read(remap['bytes'])
        if hashlib.md5(raw).hexdigest() != remap['md5']:
            return None
        lines = [s.strip() for s in raw.decode('utf-8-sig').splitlines() if s.strip()]
        if lines != ['[remap]', 'path="res://' + compiled + '"']:
            return None
        return path.read_bytes()  # The primary pack recovery decompiled this GDC.
    if script in entries:
        raw = path.read_bytes()
        if hashlib.md5(raw).hexdigest() == entries[script]['md5']:
            return raw
    return None


def mounted_archives(source, config, original, scene, pack, index, helpers, scan):
    """Use only the recovery of the primary pack for deciding which packs may replace it."""
    callbacks, attached, nodes, buttons = _scene_callbacks(scene, original)
    section = ''
    autoloads = {}
    for match in CONFIG.finditer(config):
        header, key, value = match.groups()
        if header:
            section = header
        elif section == 'autoload' and key:
            autoloads.setdefault(key.split('.')[0], []).append(value[1:-1].removeprefix('*') if '.' not in key else '')
    before_main = {paths[0][6:] for paths in autoloads.values()
                   if len(paths) == 1 and paths[0].startswith('res://') and paths[0].endswith('.gd')}
    for script in before_main:
        callbacks.setdefault(script, set()).update(STARTUP)
    entries = {entry['file']: entry for entry in index['entries']}
    found = set()
    for script, methods in callbacks.items():
        if script.endswith('.gd'):
            try:
                raw = _script_bytes(source, script, entries, pack, helpers)
                if raw and b'load_resource_pack' in raw:
                    receivers = [node for node, path in attached.items() if path == script]
                    found.update(_mounted_names(raw.decode('utf-8-sig'), methods, original, script in before_main,
                                                scan, receivers, nodes, buttons))
            except (OSError, ValueError):
                # An unverified callback cannot establish which external chapter is active.
                continue
    return found
