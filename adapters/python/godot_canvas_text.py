"""Locate the text argument of a native draw call on a mounted Godot 4 CanvasItem."""
from collections import defaultdict
import posixpath
import re


DRAW_METHOD = re.compile(r'\bdraw_(?:multiline_)?string(?:_outline)?\s*\(')
METHOD = re.compile(r'func\s+(\w+)\s*\(')
SELF_CALL = re.compile(r'(?:self\s*\.\s*)?(\w+)\s*\(')
NATIVE_BASES = {
    'Control': {'Control', 'Label', 'RichTextLabel', 'Button', 'Panel', 'PanelContainer', 'Container',
                'TextureRect', 'ColorRect', 'MarginContainer', 'VBoxContainer', 'HBoxContainer'},
    'Node2D': {'Node2D', 'Sprite2D', 'AnimatedSprite2D', 'CharacterBody2D', 'Area2D', 'Line2D',
               'Polygon2D', 'Marker2D', 'TileMap', 'TileMapLayer'},
}


def visible_mounts(scenes):
    mounts = {}
    for scene, nodes in scenes.items():
        for path, node in nodes.items():
            if not node.script:
                continue
            parents = path.split('/')
            if all(nodes['/'.join(parents[:i])].visible is True for i in range(len(parents) + 1)):
                mounts.setdefault(node.script, []).append({'scene': scene, 'node': path, 'control': node.kind})
    return mounts


def _statements(code):
    # The caller's lexer masks strings and comments without shifting source positions.
    begin, depth = 0, 0
    for line in re.finditer(r'[^\n]*\n|[^\n]+$', code):
        part = line[0]
        depth += sum(part.count(char) for char in '([{') - sum(part.count(char) for char in ')]}')
        if depth or part.rstrip().endswith('\\'):
            continue
        statement = code[begin:line.end()]
        content = statement.lstrip(' \t')
        if content.strip():
            indent = len(statement) - len(content)
            yield len(statement[:indent].expandtabs()), begin + indent, content.rstrip()
        begin = line.end()


def _script_class(lexed):
    # An outer class may contain nested classes with identically named methods.
    literals, code = lexed
    strings = {start: value for start, _, value in literals}
    methods, bases, current = {}, [], None
    for indent, offset, statement in _statements(code):
        if indent == 0:
            current = None
            extends = re.fullmatch(r'(?:class_name\s+\w+\s+)?extends\s+(\w+|\x00)', statement)
            if extends:
                bases.append(strings.get(offset + extends.start(1), extends[1]))
            header = METHOD.match(statement)
            if header:
                current = []
                methods[header[1]] = (statement, current)
        elif current is not None:
            current.append((indent, offset, statement))
    return bases[0] if len(bases) == 1 else None, methods


def _dispatch(script, sources, classes):
    # Resolve self calls on the actual attached script. A base implementation
    # must not contribute unused dialogue when the game overrides it.
    seen, methods = set(), {}
    while script in sources and script not in seen:
        seen.add(script)
        if script not in classes:
            classes[script] = _script_class(sources[script])
        base, own = classes[script]
        for name, body in own.items():
            methods.setdefault(name, (script, *body))
        if not base or not base.endswith('.gd'):
            return base, methods
        script = (base[6:] if base.startswith('res://') else
                  posixpath.normpath(posixpath.join(posixpath.dirname(script), base)))
    return None, {}


def _canvas_call_sites(methods, sources, arguments):
    if '_draw' not in methods or not re.fullmatch(
            r'func\s+_draw\s*\(\s*\)\s*(?:->\s*void\s*)?:', methods['_draw'][1]):
        return
    seen, pending = set(), ['_draw']
    while pending:
        method = pending.pop()
        if method in seen:
            continue
        seen.add(method)
        ignored = None
        file, header, body = methods[method]
        code = sources[file][1]
        for indent, offset, statement in body:
            if ignored is not None and indent >= ignored:
                continue
            ignored = None
            if re.match(r'(?:if|elif|while)\s+false\s*:', statement) or re.search(r'\bfunc\s*\(', statement):
                ignored = indent + 1
                continue
            if re.match(r'(?:return|break|continue)\b', statement):
                ignored = indent
                continue
            call = SELF_CALL.match(statement)
            if not call:
                continue
            name = call[1]
            if name in methods:
                pending.append(name)
            elif DRAW_METHOD.fullmatch(statement[call.start(1):call.end()]):
                args = arguments(code, offset + call.end())
                if args and len(args) >= 3:
                    yield file, offset, args[-1][1] + 1, args[2], name, method


def sites(scenes, sources, arguments):
    selected, classes = defaultdict(dict), {}
    for script, mounts in visible_mounts(scenes).items():
        base, methods = _dispatch(script, sources, classes)
        compatible = set().union(*(kinds if base in (family, 'CanvasItem') else {base} & kinds
                                   for family, kinds in NATIVE_BASES.items()))
        mount = next((item for item in mounts if item['control'] in compatible), None)
        if mount:
            for file, begin, end, arg, name, method in _canvas_call_sites(methods, sources, arguments):
                selected[file][begin] = (begin, end, arg, name, method, mount)
    return selected


def entries(file, text, lexed, sites, arguments, source_hash):
    literals, code = lexed
    at = {start: (end, value) for start, end, value in literals}
    selected, candidates = {}, []
    for start, finish, (left, right), name, method, mount in sites.values():
        line = text.count('\n', 0, start) + 1
        site = {'call': name, 'file': file, 'line': line, 'start': start, 'end': finish}
        context = {'line': line, 'displaySite': site, 'method': method, **mount}
        token = code[left:right].find('\x00')
        if token >= 0 and code[left:right].strip() == '\x00':
            begin = left + token
            end, value = at[begin]
            if value.strip():
                selected[begin, end] = (value, {'kind': 'godot_canvas_draw', **context})
        else:
            expr = text[left:right]
            begin = left + len(expr) - len(expr.lstrip())
            end = left + len(expr.rstrip())
            translation = re.match(r'\s*(?:self\s*\.\s*)?tr(?:_n)?\s*\(', code[left:right])
            translated_args = arguments(code, left + translation.end()) if translation else None
            if translated_args and not code[translated_args[-1][1] + 1:right].strip():
                continue
            if begin < end:
                candidates.append({'kind': 'godot_canvas_display_expression', 'file': file,
                                   'source': text[begin:end], 'sourceHash': source_hash,
                                   'target': {'start': begin, 'end': end, 'render': 'expression'},
                                   'classification': 'adapter_required', 'context': context})
    return selected, candidates


def paint_pairs(code, selected, arguments):
    """An outline and its immediately following fill can represent one editable caption."""
    pairs, previous = {}, None
    for span, (value, evidence) in sorted(selected.items()):
        site = evidence['displaySite']
        name = site['call']
        opening = code.index('(', site['start'], site['end'])
        args = arguments(code, opening + 1)
        style = 7 if 'multiline' in name else 6
        outline = name.endswith('_outline')
        defaults = ['0', '-1', '16'] + (['-1'] if style == 7 else [])
        trailing = (['3'] if style == 7 else []) + ['3', '0', '0']
        # Width and colour affect the stroke. All shaping and placement arguments must match.
        values = [re.sub(r'\s+', '', code[a:b]) for a, b in args]
        paint_end = style + (2 if outline else 1)
        supplied = values[:2] + values[3:]
        # Do not equate calls to user code: the second evaluation could return a new position.
        if any(not re.fullmatch(r'(?:[\w.]+|[-+]?[\d.]+|(?:Vector2i?|Color)\([\w.,+-]+\))', arg)
               for arg in supplied) or len(values) > paint_end + len(trailing):
            previous = None
            continue
        layout = (name.removesuffix('_outline'), value, *values[:2],
                  *(values[index] if index < len(values) else default for index, default in enumerate(defaults, 3)),
                  *(values[index] if index < len(values) else default for index, default in enumerate(trailing, paint_end)))
        if previous:
            old_span, end, old_layout = previous
            if not outline and old_layout == layout and not code[end:site['start']].strip():
                pairs[old_span] = span
        previous = (span, site['end'], layout) if outline else None
    return pairs
