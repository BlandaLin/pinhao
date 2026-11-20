"""Resolve literal child paths against the TSCN nodes carrying an external script."""
import posixpath
import re
from collections import namedtuple
from rgss_archive import safe_relative


QUOTED = r'"(?:\\[\s\S]|[^"\\])*"'
HEADER_FIELDS = r'((?:[^\n"\]]|' + QUOTED + r')*)\]'
# Consume strings and comments, including multiline dialogue containing a fake node header.
SECTIONS = re.compile(r';[^\n]*|' + QUOTED + r'|^[ \t]*\[(\w+)\b' + HEADER_FIELDS +
                      r'|^[ \t]*(script|visible|disabled)[ \t]*=[ \t]*([^\n]*)', re.M)
ATTRIBUTES = re.compile(r'(\w+)\s*=\s*(' + QUOTED + r'|[0-9]+|ExtResource\([^)]*\))|' + QUOTED)
RESOURCE_ID = re.compile(r'ExtResource\(\s*(?:"([^"\\]+)"|(\d+))\s*\)')
CHILD = r'\w+(?:/\w+)*'
PATH_LITERAL = r'(?:"[^"\\\n]+"|\x27[^\x27\\\n]+\x27)'
LOOKUP = rf'(?:\$(?:{PATH_LITERAL}|{CHILD})|(?:self\.)?get_node\(\s*{PATH_LITERAL}\s*\))'
CONFIG = re.compile(r';[^\n]*|' + QUOTED + r'|^[ \t]*\[([^\]\n]+)\][ \t]*(?=;|\r?$)|'
                    r'^[ \t]*([\w/.-]+)[ \t]*=[ \t]*(' + QUOTED + r')[ \t]*(?:;[^\n]*)?\r?$', re.M)
BUTTON_TYPES = {'Button', 'LinkButton', 'TextureButton', 'CheckBox', 'CheckButton', 'MenuButton', 'OptionButton'}
MountedNode = namedtuple('MountedNode', 'kind script visible disabled', defaults=(None, True, False))
SCENE_CHANGE = re.compile(r'(?:self\.)?get_tree\s*\(\s*\)\s*\.\s*'
                          r'(?:change_scene_to_file\s*\(\s*(?P<file>\x00)\s*\)'
                          r'|change_scene_to_packed\s*\(\s*preload\s*\(\s*(?P<packed>\x00)\s*\)\s*\))')
CHAPTER_CALL = re.compile(r'(?<![\w.])ProjectSettings\s*\.\s*load_resource_pack\s*\(\s*'
                          r'(?:(?P<join>OS\s*\.\s*get_executable_path\s*\(\s*\)\s*\.\s*get_base_dir\s*\(\s*\)'
                          r'\s*\.\s*path_join\s*\()\s*)?(?P<name>\x00)\s*(?(join)\)\s*)'
                          r'(?:,\s*(?:true|false)\s*(?:,\s*0\s*)?)?\)')


def nested_pack_name(value):
    name = value.removeprefix('./')
    if '/' in name and '\\' not in name and name.lower().endswith('.pck'):
        try:
            return safe_relative(name)
        except ValueError:
            pass
    return None


def node_path(expression):
    if expression.startswith('$'):
        path = expression[1:]
    else:
        path = expression[expression.index('(') + 1:-1].strip()
    if path.startswith(('"', "'")):
        path = path[1:-1]
    if not path or any(part in ('', '.', '..') for part in path.split('/')) or any(c in path for c in ':%\\'):
        return None
    return path


def _attributes(header):
    return {attr[1]: attr[2].strip('"') for attr in ATTRIBUTES.finditer(header) if attr[1]}


def _resource_path(file, path, uid=''):
    return path[6:] if path.startswith('res://') else posixpath.normpath(posixpath.join(posixpath.dirname(file), path))


def _scene_structure(file, text, resolve):
    resources, nodes, scripts, instances = {}, {}, {}, {}
    flags, connections = {}, []
    current = None
    for token in SECTIONS.finditer(text):
        kind, header, prop, value = token.groups()
        if prop:
            if current is not None:
                value = value.partition(';')[0].strip()
                if prop == 'script':
                    binding = RESOURCE_ID.fullmatch(value)
                    scripts[current] = resources.get(binding[1] or binding[2]) if binding else None
                else:
                    flags.setdefault(current, {})[prop] = {'false': False, 'true': True}.get(value)
            continue
        if kind is None:
            continue
        current = None
        if kind not in ('node', 'ext_resource', 'connection'):
            continue
        fields = _attributes(header)
        if kind == 'connection':
            if (fields.get('signal') == 'pressed' and not re.search(r'\b(?:un)?binds\s*=', header)
                    and all(key in fields for key in ('from', 'to', 'method'))):
                sender, receiver = (fields[key] if fields[key] != '.' else '' for key in ('from', 'to'))
                connections.append((sender, receiver, fields['method']))
            continue
        if kind == 'ext_resource':
            path = fields.get('path', '')
            if fields.get('type') in ('Script', 'PackedScene') and 'id' in fields and path:
                resources[fields['id']] = resolve(file, path, fields.get('uid', ''))
            continue
        name, parent = fields.get('name'), fields.get('parent')
        if not name:
            continue
        current = '' if parent is None else posixpath.join('' if parent == '.' else parent, name)
        nodes[current] = fields.get('type') if current not in nodes else None
        if 'instance' in fields:
            instance = RESOURCE_ID.fullmatch(fields['instance'])
            instances[current] = resources.get(instance[1] or instance[2]) if instance else None
    return nodes, scripts, instances, flags, connections


def scene_mounts(documents, scripts_lexed):
    mounts, overridden = {}, set()
    for file, text in documents.items():
        if not file.lower().endswith('.tscn') or 'script' not in text:
            continue
        nodes, scripts, instances, _, _ = _scene_structure(file, text, _resource_path)
        for mount, script in scripts.items():
            # A receiver with its own script, or overridden in an outer scene,
            # can handle an apparent display write as arbitrary user logic.
            for base, ref in instances.items():
                if mount == base or not base or mount.startswith(base + '/'):
                    overridden.add(ref)
            if script and script.endswith('.gd'):
                mounts.setdefault(script, []).append((file, mount, nodes))
        for mount in scripts:
            nodes[mount] = None
    if not mounts:
        return {}
    # A script also loaded as a class can be instantiated or attached without any
    # of its authored children. Its known scenes cannot establish every receiver.
    dynamic_classes = set()
    for file, (literals, code) in scripts_lexed.items():
        dynamic_classes.update(re.findall(r'\b(\w+)\s*\.\s*new\s*\(', code))
        dynamic_classes.update(re.findall(r'(?m)^\s*extends\s+(\w+)', code))
        for offset, _, value in literals:
            if value.endswith('.gd'):
                script = (value[6:] if value.startswith('res://') else
                          posixpath.normpath(posixpath.join(posixpath.dirname(file), value)))
                if script in mounts and re.search(r'\b(?:(?:preload|load)\s*\(\s*|extends\s+)$', code[:offset]):
                    mounts.pop(script)
    for script in list(mounts):
        declared = re.search(r'(?m)^\s*class_name\s+(\w+)', scripts_lexed.get(script, ((), ''))[1])
        if declared and declared[1] in dynamic_classes:
            mounts.pop(script)
    return {script: [(file, mount, {} if file in overridden else nodes) for file, mount, nodes in locations]
            for script, locations in mounts.items()}


def _button_destination(script, method, trace):
    """Only follow an actual connected method whose action is a literal scene change."""
    function = trace.functions.get(script, {}).get(method)
    if not function:
        return None
    params, body = function
    if params or not body:
        return None
    text = trace.documents[script]
    literals, code = trace.lexed[script]
    header_end = body[0].start() - 1
    header = code[code.rfind('\n', 0, header_end) + 1:header_end].strip('\r')
    if not re.fullmatch(r'func\s+' + re.escape(method) + r'\s*\(\s*\)\s*(?:->\s*void\s*)?:\s*', header):
        return None
    statements = [line for line in body if code[line.start():line.end()].strip()]
    changes = [line for line in statements if re.search(r'\bchange_scene_to_(?:packed|file)\b', code[line.start():line.end()])]
    if not changes:
        return None
    line = changes[0]
    number = text.count('\n', 0, line.start()) + 1
    unresolved = None, number, None
    if re.search(r'\bfunc\s+get_tree\b', code):
        return unresolved
    archive = None
    if len(statements) == 2 and line is statements[1]:
        guard = code[statements[0].start():statements[0].end()]
        load = CHAPTER_CALL.search(guard)
        destination_line = code[line.start():line.end()]
        outer = guard[:len(guard) - len(guard.lstrip(' \t'))]
        inner = destination_line[:len(destination_line) - len(destination_line.lstrip(' \t'))]
        if (not load or not load['join'] or guard[:load.start()].strip() != 'if'
                or guard[load.end():].strip() != ':' or not outer or inner == outer or not inner.startswith(outer)
                or re.search(r'\b(?:var|const|class|func)\s+(?:OS|ProjectSettings)\b', code)):
            return unresolved
        position = statements[0].start() + load.start('name')
        archive = nested_pack_name(next((v for start, _, v in literals if start == position), ''))
        if not archive:
            return unresolved
    elif len(statements) != 1:
        return unresolved
    statement = code[line.start():line.end()]
    call = SCENE_CHANGE.fullmatch(statement.strip())
    if call and (not archive or call['file']):
        offset = line.start() + len(statement) - len(statement.lstrip()) + call.start(call.lastgroup)
        url = next((value for start, _, value in literals if start == offset), '')
        if archive and not (url.startswith('res://') and url.endswith('.tscn')):
            return unresolved
        if url.startswith(('res://', 'uid://')):
            return url, number, archive
    return unresolved


def translation_scenes(config, documents, trace=None, review=None, *, pack_requests=None, chapter_owners=None,
                       scene_nodes=None):
    """Find mounted scripts at startup and across authored button transitions in the active scene tree."""
    uids = {}
    for file, text in documents.items():
        if file.endswith('.tscn'):
            header = re.match(r'(?:\s|;[^\n]*(?:\n|\Z))*\[gd_scene\b' + HEADER_FIELDS, text)
            uid = _attributes(header[1]).get('uid') if header else None
        elif file.endswith('.gd.uid') and file[:-4] in documents:
            file, uid = file[:-4], text.strip()
        else:
            continue
        if uid and re.fullmatch(r'uid://[a-z0-9]+', uid):
            uids[uid] = file if uid not in uids else None

    def resolve(file, path, uid=''):
        if path.startswith('uid://'):
            return uids.get(path)
        name = _resource_path(file, path)
        if uid in uids and uids[uid] != name:
            return None
        return name if name in documents else None

    roots, conditional, section = {}, set(), ''
    for token in CONFIG.finditer(config):
        header, key, literal = token.groups()
        if header:
            section = header
        elif key and (section == 'autoload' or section == 'application' and key.split('.')[0] == 'run/main_scene'):
            if '.' in key:
                conditional.add((section, key.split('.')[0]))
                continue
            path = literal[1:-1]
            if section == 'autoload':
                path = path.removeprefix('*')
            roots[section, key] = resolve('', path) if path.startswith(('res://', 'uid://')) else None

    cached, visiting = {}, set()

    def mounted(file):
        if file in visiting:
            raise ValueError('Cyclic Godot startup scene')
        if file in cached:
            return cached[file]
        visiting.add(file)
        effective, connections = {}, []
        nodes, scripts, instances, flags, own_connections = _scene_structure(file, documents[file], resolve)
        for node, node_type in nodes.items():
            if node and posixpath.dirname(node) not in effective:
                continue
            if node in instances:
                child = instances[node]
                if child and child.endswith('.tscn'):
                    child_nodes, child_connections = mounted(child)
                    for relative, attached in child_nodes.items():
                        target = posixpath.join(node, relative) if relative else node
                        effective[target] = attached
                    for sender, receiver, method in child_connections:
                        connections.append((posixpath.join(node, sender) if sender else node,
                                            posixpath.join(node, receiver) if receiver else node, method))
            elif node_type:
                effective[node] = MountedNode(node_type)
            if node in effective:
                overrides = flags.get(node, {})
                if node in scripts:
                    overrides = dict(overrides, script=scripts[node])
                if overrides:
                    effective[node] = effective[node]._replace(**overrides)
        visiting.remove(file)
        cached[file] = effective, connections + own_connections
        return cached[file]

    startup, scenes, edges = set(), {}, {}
    main = None
    for (section, key), file in roots.items():
        if not file or (section, key) in conditional:
            continue
        if section == 'autoload' and file.endswith('.gd'):
            startup.add(file)
        elif file.endswith('.tscn'):
            try:
                attached, _ = mounted(file)
            except (ValueError, RecursionError):
                visiting.clear()
                continue
            startup.update(node.script for node in attached.values() if node.script and node.script.endswith('.gd'))
            if scene_nodes is not None:
                scene_nodes[file] = attached
            if section == 'application':
                main = file
    pending = [main] if main and trace is not None else []
    callbacks = {}
    while pending:
        scene = pending.pop()
        if scene in scenes:
            continue
        nodes, connections = mounted(scene)
        if scene_nodes is not None:
            scene_nodes[scene] = nodes
        scenes[scene] = {n.script for n in nodes.values() if n.script and n.script.endswith('.gd')}
        edges[scene] = set()
        for sender, receiver, method in connections:
            button, target = nodes.get(sender), nodes.get(receiver)
            if not button or button.kind not in BUTTON_TYPES or button.disabled is not False or not target or not target.script:
                continue
            parent = sender
            while parent and nodes[parent].visible is True:
                parent = posixpath.dirname(parent)
            if nodes[parent].visible is not True:
                continue
            key = target.script, method
            if key not in callbacks:
                callbacks[key] = _button_destination(*key, trace)
            change = callbacks[key]
            if not change:
                continue
            url, line, archive = change
            chapter = resolve(scene, url) if url else None
            if archive:
                # Discover the physical request first. Only its recovered scene may authorize the edge.
                if pack_requests is not None:
                    pack_requests.setdefault(archive, set()).add(url[6:])
                if not chapter_owners or chapter_owners.get(chapter) != archive:
                    chapter = None
            if chapter and chapter.endswith('.tscn'):
                try:
                    mounted(chapter)
                except (ValueError, RecursionError):
                    visiting.clear()
                else:
                    edges[scene].add(chapter)
                    if chapter not in scenes:
                        pending.append(chapter)
                    continue
            if review is not None:
                review.append({'file': target.script, 'line': line, 'scene': scene, 'method': method,
                               **({'resource': url} if url else {}),
                               **({'archive': archive} if archive else {}),
                               'kind': 'godot_scene_transition_unresolved', 'category': 'extraction-failure',
                               'message': 'Verify the scene loaded by this button and its dialogue resources.'})
    return startup, main, scenes, edges


def startup_scripts(config, documents):
    return translation_scenes(config, documents)[0]
