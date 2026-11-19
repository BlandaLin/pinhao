"""Resolve literal child paths against the TSCN nodes carrying an external script."""
import posixpath
import re


QUOTED = r'"(?:\\[\s\S]|[^"\\])*"'
# Consume strings and comments, including multiline dialogue containing a fake node header.
SECTIONS = re.compile(r';[^\n]*|' + QUOTED + r'|^[ \t]*\[(\w+)\b([^\n]*)|^[ \t]*script\s*=[ \t]*([^\n]*)', re.M)
ATTRIBUTES = re.compile(r'(\w+)\s*=\s*(' + QUOTED + r'|[0-9]+|ExtResource\([^)]*\))|' + QUOTED)
RESOURCE_ID = re.compile(r'ExtResource\(\s*(?:"([^"\\]+)"|(\d+))\s*\)')
CHILD = r'\w+(?:/\w+)*'
PATH_LITERAL = r'(?:"[^"\\\n]+"|\x27[^\x27\\\n]+\x27)'
LOOKUP = rf'(?:\$(?:{PATH_LITERAL}|{CHILD})|(?:self\.)?get_node\(\s*{PATH_LITERAL}\s*\))'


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


def scene_mounts(documents, scripts_lexed):
    mounts, overridden = {}, set()
    for file, text in documents.items():
        if not file.lower().endswith('.tscn') or 'script' not in text:
            continue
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
            fields = {attr[1]: attr[2].strip('"') for attr in ATTRIBUTES.finditer(header) if attr[1]}
            if kind == 'ext_resource':
                path = fields.get('path', '')
                if fields.get('type') in ('Script', 'PackedScene') and 'id' in fields and path:
                    resources[fields['id']] = (path[6:] if path.startswith('res://') else
                                               posixpath.normpath(posixpath.join(posixpath.dirname(file), path)))
                continue
            name, parent = fields.get('name'), fields.get('parent')
            if not name:
                continue
            current = '' if parent is None else posixpath.join('' if parent == '.' else parent, name)
            nodes[current] = fields.get('type') if current not in nodes else None
            instance = RESOURCE_ID.fullmatch(fields.get('instance', ''))
            if instance:
                instances[current] = resources.get(instance[1] or instance[2])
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
