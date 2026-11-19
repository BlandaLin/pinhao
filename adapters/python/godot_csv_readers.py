"""Bind Godot 4 FileAccess CSV rows to the scene controls that consume them."""
import re
from dataclasses import dataclass

from godot_scene_bindings import BUTTON_TYPES, LOOKUP, _resource_path, _scene_structure
from rgss_archive import safe_relative


IDENT = r'[A-Za-z_]\w*'
DECLARE = rf'var\s+({IDENT})\s*(?::\s*(?:{IDENT})?\s*)?=\s*'
OPEN = re.compile(r'(?<![\w.])FileAccess\s*\.\s*open\s*\(\s*(\x00)\s*,\s*FileAccess\s*\.\s*(\w+)\s*\)')
CSV_CALL = r'\s*\.\s*get_csv_line\s*\(\s*(?P<delimiter>\x00)?\s*\)'
RECEIVER = rf'(?P<receiver>{LOOKUP}|(?:self\.)?{IDENT})'


class Unproven(ValueError):
    pass


@dataclass
class Line:
    number: int
    offset: int
    indent: int
    raw: str
    code: str


def _lines(trace, file, body, numbers):
    _, masked = trace.lexed[file]
    for line in body:
        code = masked[line.start():line.end()]
        if not code.strip():
            continue
        skip = len(code) - len(code.lstrip())
        yield Line(numbers[line.start()], line.start() + skip,
                   len(code[:skip].expandtabs()), line[0][skip:].rstrip('\r\n'), code.strip())


def _button_callbacks(trace, file):
    # A reused script may have different connections in different scenes.
    locations = []
    for scene, mount, _ in trace.mounts.get(file, ()):
        nodes, _, _, flags, links = _scene_structure(scene, trace.documents[scene], _resource_path)
        callbacks = set()
        for sender, target, callback in links:
            if target != mount or nodes.get(sender) not in BUTTON_TYPES or flags.get(sender, {}).get('disabled', False) is not False:
                continue
            parts = sender.split('/')
            if all(flags.get('/'.join(parts[:i]), {}).get('visible', True) is True for i in range(len(parts) + 1)):
                callbacks.add(callback)
        locations.append(callbacks)
    return set.intersection(*locations) if locations else set()


def _reachable(methods, callbacks):
    seen, pending = set(), list(methods.keys() & ({'_init', '_enter_tree', '_ready'} | callbacks))
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        for line in methods[name]:
            call = re.match(r'(?:await\s+)?(?:self\.)?(' + IDENT + r')\s*\(', line.code)
            if call and call[1] in methods:
                pending.append(call[1])
    return seen


def _delimiter(match, line, literals):
    position = match.start('delimiter')
    value = ',' if position < 0 else literals.get(line.offset + position)
    if not isinstance(value, str) or len(value) != 1 or value in '"\0\r\n':
        raise Unproven('CSV 分隔符不是可以确认的单个字符。')
    return value


def _cursor(lines, opened, handle, literals):
    start, loop, row_line, skipped, delimiters = lines[opened], None, None, 0, set()
    call = re.escape(handle)
    uses = re.compile(r'\b' + call + r'\b')
    read = re.compile(call + CSV_CALL)
    row_read = re.compile(DECLARE + call + CSV_CALL)
    condition = re.compile(r'while\s+(?:' + call + r'\.get_position\(\)\s*<\s*' + call +
                           r'\.get_length\(\)|(?:not\s+|!\s*)' + call + r'\.eof_reached\(\))\s*:')
    row = None
    for at, line in enumerate(lines):
        if at == opened or not uses.search(line.code):
            continue
        if at < opened or line.indent < start.indent:
            raise Unproven('同名文件句柄的作用范围不清楚。')
        if re.fullmatch(r'if\s+(?:' + call + r'\s*==\s*null|not\s+' + call + r')\s*:', line.code):
            continue
        if condition.fullmatch(line.code) and line.indent == start.indent and loop is None:
            loop = at
            continue
        match = read.fullmatch(line.code)
        if match and loop is None and line.indent == start.indent:
            delimiters.add(_delimiter(match, line, literals))
            skipped += 1
            continue
        match = row_read.fullmatch(line.code)
        if match and loop is not None and row_line is None and at == loop + 1 and line.indent > start.indent:
            delimiters.add(_delimiter(match, line, literals))
            row_line, row = at, match[1]
            continue
        if row_line is not None and line.code == handle + '.close()' and line.indent == start.indent:
            continue
        raise Unproven('文件句柄还有其他读写、跳转或传递，无法确定行号。')
    if row_line is None or len(delimiters) != 1:
        raise Unproven('未能确定逐行读取的范围和分隔符。')
    return row_line, row, skipped, delimiters.pop()


def _column(trace, file, lines, at, row):
    variable = re.escape(row)
    occurrence = re.compile(r'\b' + variable + r'\b')
    cell = variable + r'\s*\[\s*(\d+)\s*\]'
    size = variable + r'\s*\.\s*size\s*\(\s*\)'
    reads = re.compile(cell + '|' + size)
    sink = re.compile(RECEIVER + r'\s*\.\s*(?P<field>text|placeholder_text|tooltip_text|title)\s*=\s*'
                      + '(?P<value>' + cell + r')\s*(?:#.*)?$')
    shown, other, widths, ancestors = {}, set(), set(), []
    width_checks = {n for n, line in enumerate(lines) if re.search(size, line.code)
                    and re.match(r'(?:if|elif|while|match)\b', line.code)}
    for i, line in enumerate(lines):
        while ancestors and lines[ancestors[-1]].indent >= line.indent:
            ancestors.pop()
        enclosing = tuple(ancestors)
        if line.code.endswith(':'):
            ancestors.append(i)
        if i == at or not occurrence.search(line.code):
            continue
        if i < at or line.indent < lines[at].indent:
            raise Unproven('行变量被重新使用，无法确定数据来自此处。')
        found = sink.fullmatch(line.raw)
        if found:
            binding = trace.receiver(file, found['receiver'], line.offset, found['field'])
            if isinstance(binding, dict):
                col = int(found.groups()[-1])
                if width_checks:
                    visible = width_checks.intersection(enclosing)
                    if len(visible) != 1:
                        raise Unproven('无法确定显示时的列数条件。')
                    condition = lines[visible.pop()].code
                    exact = [re.fullmatch(size + r'\s*==\s*([1-9]\d*)', term.strip())
                             for term in re.split(r'\band\b|&&', condition.removeprefix('if ').removesuffix(':'))]
                    matched = [int(match[1]) for match in exact if match]
                    if len(matched) != 1 or re.search(r'\bor\b|\|\|', condition) or col >= matched[0]:
                        raise Unproven('显示分支的列数不是一个已知的固定值。')
                    widths.update(matched)
                shown[col] = {**binding, 'property': found['field'], 'displayLine': line.number,
                              'displayExpression': found['value']}
                continue
        if occurrence.search(reads.sub('', line.code)):
            raise Unproven('剧情传递了整行，或者使用了动态列。')
        other.update(int(m[1]) for m in reads.finditer(line.code) if m[1] is not None)
    if len(shown) != 1 or len(widths) > 1 or shown.keys() & other:
        raise Unproven('显示列未直接绑定到场景控件，或同列也参与其他逻辑。')
    col, binding = next(iter(shown.items()))
    return {'column': col, **binding, **({'rowWidth': widths.pop()} if widths else {})}


def contracts(provenance, mounted_scripts):
    """Collect exact physical table names from confirmed scenes, plus mixed uses requiring review."""
    all_reads = []
    for file in sorted(set(mounted_scripts) & provenance.lexed.keys()):
        literals, code = provenance.lexed[file]
        if not OPEN.search(code):
            continue
        values = {start: value for start, _, value in literals}
        numbers = {m.start(): n for n, m in enumerate(re.finditer(r'(?m)^', provenance.documents[file]), 1)}
        methods = {name: list(_lines(provenance, file, body, numbers))
                   for name, (_, body) in provenance.functions.get(file, {}).items()}
        reachable = _reachable(methods, _button_callbacks(provenance, file))
        shadowed = (re.search(r'\b(?:var|const|class|class_name|func)\s+FileAccess\b', code)
                    or any('FileAccess' in params for params, _ in provenance.functions[file].values()))
        for name, lines in methods.items():
            for at, line in enumerate(lines):
                for opened in OPEN.finditer(line.code):
                    path = values.get(line.offset + opened.start(1))
                    if not isinstance(path, str) or not path.startswith('res://'):
                        continue
                    try:
                        if safe_relative(path[6:]) != path[6:]:
                            continue
                    except ValueError:
                        continue
                    declaration = re.fullmatch(DECLARE, line.code[:opened.start()])
                    assignment = declaration or re.fullmatch(r'(' + IDENT + r')\s*=\s*', line.code[:opened.start()])
                    handle = assignment[1] if assignment else None
                    csv = bool(re.match(r'\s*\.\s*get_csv_line\s*\(', line.code[opened.end():]) or
                               handle and any(re.search(r'\b' + re.escape(handle) + r'\s*\.\s*get_csv_line\s*\(', item.code)
                                              for item in lines))
                    result = {'relativePath': path[6:], 'file': file, 'method': name, 'line': line.number,
                              'displayQualified': False}
                    try:
                        if (shadowed or not csv or not declaration or opened[2] != 'READ' or opened.end() != len(line.code)
                                or name not in reachable or line.indent != lines[0].indent):
                            raise Unproven('无法确认此处是场景启动后实际使用的只读 CSV 句柄。')
                        index, row, first, separator = _cursor(lines, at, handle, values)
                        display = _column(provenance, file, lines, index, row)
                        result.update(display, delimiter=separator, firstRow=first, displayQualified=True)
                    except Unproven as error:
                        result['detail'] = str(error)
                    all_reads.append((result, csv and name in reachable))
    paths = {item['relativePath'] for item, csv in all_reads if csv}
    return [item for item, _ in all_reads if item['relativePath'] in paths]
