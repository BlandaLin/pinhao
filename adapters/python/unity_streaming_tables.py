"""Locate a loose Windows Player table only when its file, row and UI column agree."""
from pathlib import PureWindowsPath

import unity_textasset_consumers as il


STREAMING_ROOT = 'System.String UnityEngine.Application::get_streamingAssetsPath()'
COMBINE = 'System.String System.IO.Path::Combine('
READ_LINES = 'System.String[] System.IO.File::ReadAllLines(System.String)'
ENGINE = {'UnityEngine', 'UnityEngine.CoreModule'}
FRAMEWORK = {'mscorlib', 'netstandard', 'System.Private.CoreLib', 'System.Runtime', 'System.IO.FileSystem'}
DISPLAY = {'System.Void UnityEngine.UI.Text::set_text(System.String)': 'UnityEngine.UI',
           **{f'System.Void TMPro.{owner}::set_text(System.String)': 'Unity.TextMeshPro'
              for owner in ('TMP_Text', 'TextMeshProUGUI', 'TextMeshPro')}}


class Unproven(ValueError):
    pass


def streaming_table_paths(records):
    """A non-text consumer vetoes editing a shared table, but is not a missing chapter on its own."""
    def location(item):
        return item.get('dataRoot', '').casefold(), item['relativePath'].casefold()
    read = {location(item) for item in records if item.get('textRead')}
    return [item for item in records if location(item) in read]


class Method:
    def __init__(self, code):
        self.code = code
        self.stores = {}
        self.loads = {}
        self.addressed = set()
        self.destinations = set()
        self.edges = []
        self.valid_targets = True
        offsets = {item['offset']: n for n, item in enumerate(code)}
        for n, op in enumerate(code):
            slot = il._local(op, True)
            if slot is not None:
                self.stores.setdefault(slot, []).append(n)
            slot = il._local(op)
            if slot is not None:
                self.loads.setdefault(slot, []).append(n)
            name, operand = op['op'], op.get('operand')
            if name in ('ldloca', 'ldloca.s'):
                self.addressed.add(int(str(operand).replace('V_', '')))
            targets = []
            if name.startswith(('br', 'ble', 'blt', 'bgt', 'bge', 'bne', 'beq', 'leave')) and name != 'break':
                targets.append(operand)
            elif name == 'switch':
                targets = operand or []
            jumps = [offsets[dest] for dest in targets if dest in offsets]
            if len(jumps) != len(targets):
                self.valid_targets = False
            self.destinations.update(jumps)
            if n + 1 < len(code) and name not in ('ret', 'throw', 'rethrow', 'br', 'br.s', 'leave', 'leave.s'):
                jumps.append(n + 1)
            self.edges.append(jumps)

    def straight(self, first, last):
        if first < 0 or last >= len(self.code) or any(n in self.destinations for n in range(first + 1, last + 1)):
            raise Unproven('语句有其他跳转入口。')

    def dominates(self, definition, use):
        seen, pending = {definition}, [0]
        while pending:
            n = pending.pop()
            if n in seen:
                continue
            if n == use:
                return False
            seen.add(n)
            pending.extend(self.edges[n])
        return True

    def text_read(self, origin):
        """Follow possible copies of this path to a file-text call, even if qualification must fail."""
        visited, pending = set(), [origin]
        while pending:
            value = pending.pop()
            if value in visited or value + 1 >= len(self.code):
                continue
            visited.add(value)
            item = self.code[value + 1]
            slot = il._local(item, True)
            if slot is not None:
                if len(self.stores.get(slot, ())) == 1:
                    pending.extend(self.loads.get(slot, ()))
                    continue
                # A later assignment may send the same local to a different file reader.
                seen = set(self.stores[slot])
                edges = list(self.edges[value + 1])
                while edges:
                    point = edges.pop()
                    if point in seen:
                        continue
                    seen.add(point)
                    if il._local(self.code[point]) == slot:
                        pending.append(point)
                    edges.extend(self.edges[point])
                continue
            if (item['op'] == 'call' and item.get('declaringAssembly') in FRAMEWORK
                    and str(item.get('operand')).startswith('System.Text.Encoding System.Text.Encoding::get_')
                    and value + 2 < len(self.code)):
                item = self.code[value + 2]
            if item['op'] == 'call' and item.get('declaringAssembly') in FRAMEWORK:
                signature = str(item.get('operand', '')).split(' System.IO.File::', 1)
                if len(signature) == 2 and signature[1].startswith(('ReadAllLines(', 'ReadLines(', 'ReadAllText(')):
                    return True
        return False

    def uses(self, value):
        """Follow direct stack consumption and unambiguous local copies only."""
        seen, pending, consumers = set(), [value], []
        while pending:
            origin = pending.pop()
            self.straight(origin, origin + 1)
            slot = il._local(self.code[origin + 1], True)
            if slot is None:
                consumers.append(origin + 1)
                continue
            if slot in seen or slot in self.addressed or self.stores[slot] != [origin + 1]:
                raise Unproven('中间变量被重写或间接使用。')
            seen.add(slot)
            pending.extend(self.loads.get(slot, ()))
        return consumers

    def first_row(self, index, bounds, access):
        stores = self.stores.get(index, [])
        if index in self.addressed or index not in bounds or len(stores) != 2:
            raise Unproven('无法确认读取的起始行。')
        initial, step = stores
        start = il._integer(self.code[initial - 1]) if initial else None
        if (start not in (0, 1) or step < 3 or il._local(self.code[step - 3]) != index
                or il._integer(self.code[step - 2]) != 1 or self.code[step - 1]['op'] != 'add'
                or not self.dominates(initial, access)):
            raise Unproven('行号不是从固定位置开始逐次递增。')
        self.straight(initial - 1, initial)
        self.straight(step - 3, step)
        return start

    def table_columns(self, reader):
        code = self.code
        rows, bounds = [], set()
        for use in self.uses(reader):
            if code[use]['op'] == 'ldlen':
                branch = use + 1
                if branch < len(code) and code[branch]['op'] == 'conv.i4':
                    branch += 1
                index = il._local(code[use - 2]) if use >= 2 else None
                if branch < len(code) and code[branch]['op'] in ('blt', 'blt.s') and index is not None:
                    self.straight(use - 2, branch)
                    bounds.add(index)
                continue
            self.straight(use - 1, use + 1)
            index = il._local(code[use])
            if index is None or code[use + 1]['op'] != 'ldelem.ref':
                raise Unproven('全文数组另有用途。')
            rows.append((index, use + 1))
        split_by_input = {}
        for n, item in enumerate(code):
            if (item['op'] not in ('call', 'callvirt') or item.get('declaringAssembly') not in FRAMEWORK
                    or not str(item.get('operand', '')).startswith('System.String[] System.String::Split(')):
                continue
            parsed = il._split_delimiter(code, n)
            if parsed is None and n >= 2 and il._call(item, 'System.String::Split(System.Char,System.StringSplitOptions)'):
                char = il._integer(code[n - 2])
                if char in (9, 44) and il._integer(code[n - 1]) == 0:
                    parsed = n - 2, chr(char)
            if (parsed and parsed[1] in (',', '\t')
                    and all(arg.get('declaringAssembly') in FRAMEWORK for arg in code[parsed[0]:n]
                            if arg['op'] in ('call', 'callvirt'))):
                split_by_input[parsed[0]] = (n, parsed[1])
        displayed, other, formats = set(), set(), set()
        for index, access in rows:
            first = self.first_row(index, bounds, access)
            for use in self.uses(access):
                if use not in split_by_input:
                    raise Unproven('原行另有用途或分隔符不明确。')
                split, delimiter = split_by_input[use]
                self.straight(use - 1, split)
                formats.add((first, delimiter))
                for col in self.uses(split):
                    if code[col]['op'] == 'ldlen':
                        continue
                    self.straight(col - 1, col + 1)
                    number = il._integer(code[col])
                    if number is None or not 0 <= number < 64 or code[col + 1]['op'] != 'ldelem.ref':
                        raise Unproven('分列后存在动态列、写入或整行传递。')
                    try:
                        cell_uses = self.uses(col + 1)
                    except Unproven:
                        # Reassignment or shared logic on a different column is common for route IDs.
                        other.add(number)
                        continue
                    for sink in cell_uses:
                        instruction = code[sink]
                        expected = DISPLAY.get(instruction.get('operand')) if instruction['op'] in ('call', 'callvirt') else None
                        if expected and instruction.get('declaringAssembly') == expected:
                            displayed.add(number)
                        else:
                            other.add(number)
        if len(formats) != 1 or len(displayed) != 1 or displayed & other:
            raise Unproven('显示列缺少唯一直接显示用途，或同一列也用于其他逻辑。')
        first, delimiter = formats.pop()
        return {'firstRow': first, 'delimiter': delimiter, 'column': displayed.pop()}


def _paths(method):
    code = method.code
    roots, directories = {}, set()
    arities = {COMBINE + ','.join(['System.String'] * count) + ')': count for count in (2, 3, 4)}
    for n, item in enumerate(code):
        if item['op'] != 'call':
            continue
        if item.get('operand') == STREAMING_ROOT:
            roots[n] = (n, '', item.get('declaringAssembly') in ENGINE)
            continue
        count = arities.get(item.get('operand'))
        if count is None or n < count:
            continue
        parts = [il._literal(arg) for arg in code[n - count + 1:n]]
        if not all(isinstance(part, str) for part in parts):
            continue
        # Ordinary C# may cache streamingAssetsPath or a subdirectory in a local.
        origin = n - count
        visited = set()
        while origin not in roots:
            slot = il._local(code[origin])
            stores = method.stores.get(slot, [])
            if slot in visited or slot in method.addressed or len(stores) != 1 or not 0 < stores[0] <= origin:
                break
            visited.add(slot)
            origin = stores[0] - 1
        if origin not in roots:
            continue
        start, base, known = roots[origin]
        suffixes = [part.replace('\\', '/') for part in parts]
        if any(not part or part.startswith('/') for part in suffixes):
            continue
        normalized = base.split('/') if base else []
        for segment in '/'.join(suffixes).split('/'):
            if segment in ('', '.', '..'):
                known = False
                if segment == '..':
                    if not normalized:
                        break
                    normalized.pop()
            elif (segment[-1] in ' .' or PureWindowsPath(segment).is_reserved()
                  or any(char in segment for char in ':<>"|?*')):
                break
            else:
                normalized.append(segment)
        else:
            roots[n] = (start, '/'.join(normalized), known and item.get('declaringAssembly') in FRAMEWORK)
            directories.add(origin)
    return [(start, end, path, known) for end, (start, path, known) in roots.items() if path and end not in directories]


def streaming_contracts(report):
    """Describe direct fixed-path readers. Other consumers of the same path retain a review record."""
    results = []
    for entry in report.get('methods', []):
        code = entry.get('instructions', [])
        if not any(item.get('operand') == STREAMING_ROOT for item in code):
            continue
        method = Method(code)
        paths = _paths(method)
        for start, end, path, known in paths:
            result = {'relativePath': path, 'assemblySha256': report['assemblySha256'], 'method': entry['method'],
                      'methodToken': entry.get('token'), 'displayQualified': False, 'textRead': method.text_read(end)}
            try:
                if not known:
                    raise Unproven('路径写法或声明的程序集仍需核对。')
                if entry.get('hasExceptionHandlers') or not method.valid_targets or len(code) > 3000:
                    raise Unproven('该方法含异常处理、未解决的跳转或超过核对范围。')
                method.straight(start, end)
                uses = method.uses(end)
                if (len(uses) != 1 or code[uses[0]]['op'] != 'call' or code[uses[0]].get('operand') != READ_LINES
                        or code[uses[0]].get('declaringAssembly') not in FRAMEWORK):
                    raise Unproven('无法确认该路径只用于逐行读取。')
                result.update(method.table_columns(uses[0]), displayQualified=True)
            except Unproven as error:
                result['detail'] = str(error)
            results.append(result)
    return results
