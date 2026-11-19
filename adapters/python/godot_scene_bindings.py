"""Resolve literal child paths against the TSCN nodes carrying an external script."""
import posixpath
import re


QUOTED = r'"(?:\\[\s\S]|[^"\\])*"'
HEADER_FIELDS = r'((?:[^\n"\]]|' + QUOTED + r')*)\]'
# Consume strings and comments, including multiline dialogue containing a fake node header.
SECTIONS = re.compile(r';[^\n]*|' + QUOTED + r'|^[ \t]*\[(\w+)\b' + HEADER_FIELDS +
                      r'|^[ \t]*script[ \t]*=[ \t]*([^\n]*)', re.M)
ATTRIBUTES = re.compile(r'(\w+)\s*=\s*(' + QUOTED + r'|[0-9]+|ExtResource\([^)]*\))|' + QUOTED)
RESOURCE_ID = re.compile(r'ExtResource\(\s*(?:"([^"\\]+)"|(\d+))\s*\)')
CHILD = r'\w+(?:/\w+)*'
PATH_LITERAL = r'(?:"[^"\\\n]+"|\x27[^\x27\\\n]+\x27)'
LOOKUP = rf'(?:\$(?:{PATH_LITERAL}|{CHILD})|(?:self\.)?get_node\(\s*{PATH_LITERAL}\s*\))'
CONFIG = re.compile(r';[^\n]*|' + QUOTED + r'|^[ \t]*\[([^\]\n]+)\][ \t]*(?=;|\r?$)|'
                    r'^[ \t]*([\w/.-]+)[ \t]*=[ \t]*(' + QUOTED + r')[ \t]*(?:;[^\n]*)?\r?$', re.M)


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
    current = None
    for token in SECTIONS.finditer(text):
        kind, header, script = token.groups()
        if script is not None:
            if current is not None:
                binding = RESOURCE_ID.fullmatch(script.partition(';')[0].strip())
                scripts[current] = resources.get(binding[1] or binding[2]) if binding else None
            continue
        if kind is None:
            continue
        current = None
        if kind not in ('node', 'ext_resource'):
            continue
        fields = _attributes(header)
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
    return nodes, scripts, instances


def scene_mounts(documents, scripts_lexed):
    mounts, overridden = {}, set()
    for file, text in documents.items():
        if not file.lower().endswith('.tscn') or 'script' not in text:
            continue
        nodes, scripts, instances = _scene_structure(file, text, _resource_path)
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


def startup_scripts(config, documents):
    """External scripts mounted by the configured main scene and autoloads, after instance overrides."""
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
        effective = {}
        nodes, scripts, instances = _scene_structure(file, documents[file], resolve)
        for node, node_type in nodes.items():
            if node and posixpath.dirname(node) not in effective:
                continue
            if node in instances:
                child = instances[node]
                if child and child.endswith('.tscn'):
                    for relative, attached in mounted(child).items():
                        target = posixpath.join(node, relative) if relative else node
                        effective[target] = attached
            elif node_type:
                effective[node] = None
            if node in effective and node in scripts:
                effective[node] = scripts[node]
        visiting.remove(file)
        cached[file] = effective
        return effective

    result = set()
    for (section, key), file in roots.items():
        if not file or (section, key) in conditional:
            continue
        if section == 'autoload' and file.endswith('.gd'):
            result.add(file)
        elif file.endswith('.tscn'):
            try:
                attached = mounted(file)
            except (ValueError, RecursionError):
                visiting.clear()
                continue
            result.update(script for script in attached.values() if script and script.endswith('.gd'))
    return result
