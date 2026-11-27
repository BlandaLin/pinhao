"""Read Godot source positions and compiled Dialogue Manager flow without writing targets."""
from collections import Counter, defaultdict
import hashlib
import posixpath

from godot_scene_bindings import ATTRIBUTES, SECTIONS, _attributes, _resource_path, _scene_structure


RAW_CONTEXT = 'native_source_context'
DIALOGUE = {'dialogue', 'response'}
LINEAR = {'dialogue', 'mutation', 'comment', 'title', 'cue'}
NEXT = {**dict.fromkeys(LINEAR, 'next'), 'response': 'choice', 'goto': 'jump',
        'condition': 'condition-true', 'while': 'condition-true'}
END = {'', 'end', 'end!'}


def fact(basis, locator, state='confirmed'):
    return {'basis': basis, 'locator': locator, 'state': state}


def source_context(file, object_key, basis, locator, **fields):
    """The native manifest binds these locators to the verified resource bytes."""
    origin = {'engine': 'godot', 'carrier': file, 'member': file, 'objectKey': object_key}
    return {'origin': origin, **fields,
            'facts': {key: fact(basis, locator) for key in ('origin', *fields)}}


def scene_positions(file, text):
    if not file.lower().endswith('.tscn'):
        return {}
    nodes, scripts, instances, _, _ = _scene_structure(file, text, _resource_path)
    positions = {}
    for token in SECTIONS.finditer(text):
        if token[1] != 'node':
            continue
        fields = _attributes(token[2])
        attributes = [item[1] for item in ATTRIBUTES.finditer(token[2]) if item[1]]
        name, parent = fields.get('name', ''), fields.get('parent')
        if (len(attributes) != len(set(attributes)) or not name or any(c in name for c in '/:.%\\"')
                or parent not in (None, '.') and any(
                    not part or any(c in part for c in ':.%\\"') for part in parent.split('/'))):
            continue
        path = '' if parent is None else posixpath.join('' if parent == '.' else parent, name)
        if nodes.get(path) and path not in instances:
            positions[token.start()] = (path, nodes[path], scripts.get(path))
    paths = {path for path, _, _ in positions.values()}

    def complete_path(path):
        while path and path in paths:
            path = posixpath.dirname(path)
        return path == '' and path in paths

    return {offset: (path or '.', control, script) for offset, (path, control, script) in positions.items()
            if complete_path(path)}


def scene_context(file, positions, header, field, offset, line):
    locator = {'file': file, 'line': line, 'offset': offset, 'property': field}
    node = positions.get(header)
    if node is None:
        return source_context(file, 'scene', 'godot-scene-property', locator,
                              recordKey=f'property:{offset}', ordinal=offset)
    path, control, script = node
    locator.update(nodePath=path, headerOffset=header)
    fields = {'blockKey': f'node:{path}', 'recordKey': f'property:{offset}', 'ordinal': offset,
              'nodePath': path, 'controlType': control}
    # The scene directly names a script resource. The attachment does not prove runtime calls.
    if script and script.endswith('.gd') and not script.startswith(('uid://', '../')):
        fields['scriptPath'] = script
    return source_context(file, f'node:{path}', 'godot-scene-node', locator, **fields)


def script_positions(file, provenance):
    if provenance is None:
        return ()
    return tuple((body[0].start(), body[-1].end(), name)
                 for name, (_, body) in provenance.functions.get(file, {}).items() if body)


def script_context(file, positions, offset, line, evidence):
    locator = {'file': file, 'line': line, 'offset': offset}
    methods = [(start, method) for start, end, method in positions if start <= offset < end]
    fields = {'recordKey': f'literal:{offset}', 'ordinal': offset, 'scriptPath': file}
    if len(methods) == 1:
        start, method = methods[0]
        locator.update(method=method, bodyOffset=start)
        fields.update(blockKey=f'method:{method}', method=method)
    result = source_context(file, fields.get('blockKey', 'script'), 'godot-script-literal', locator, **fields)
    uses = evidence.get('consumers', []) if isinstance(evidence, dict) else []
    if uses and all(use.get('mountCount') == 1 and use.get('node') and use.get('control') for use in uses):
        consumers = {(use['scene'], use['node'], use['control']) for use in uses}
        if len(consumers) == 1:
            scene, path, control = consumers.pop()
            binding = fact('godot-static-scene-consumer', {**locator, 'scene': scene, 'nodePath': path})
            result.update(nodePath=path, controlType=control)
            result['facts'].update(nodePath=binding, controlType=binding)
    return result


def pack_scene_origins(pack, entries, resolve_remap):
    if not pack:
        return {}
    files = {entry['file'] for entry in entries}
    remaps = [entry for entry in entries if entry['file'].endswith('.tscn.remap') and entry['bytes'] <= 65536]
    if not remaps:
        return {}
    result = {}
    with pack.open('rb') as stream:
        for entry in remaps:
            stream.seek(entry['offset'])
            raw = stream.read(entry['bytes'])
            if hashlib.md5(raw).hexdigest() != entry['md5']:
                continue
            try:
                target = resolve_remap(raw)
            except ValueError:
                continue
            if target in files:
                result[entry['file'].removesuffix('.remap')] = target
    return result


def bind_origins(units, source_files, archive, recovered, chapters, scenes, main_remaps, chapter_remaps):
    """Match recovered editing files to one physical member, including converted resources."""
    members = defaultdict(set)
    for item in recovered:
        if item.get('archive') == archive and item.get('recoveredFile'):
            members[item['recoveredFile']].add(item['file'])
    for file, target in main_remaps.items():
        members[file].add(target)
    for unit in units:
        file = unit['file']
        if file in scenes:
            carrier, member = scenes[file]['archive'], scenes[file]['original']
        elif file in chapters:
            carrier = chapters[file]
            member = chapter_remaps.get(carrier, {}).get(file, {}).get('target', file)
        elif file in source_files and archive is None:
            carrier = member = file
        elif len(members[file]) == 1:
            carrier, member = archive, next(iter(members[file]))
        else:
            carrier = member = None
        for context in unit['contexts']:
            descriptor = context.get(RAW_CONTEXT)
            if not descriptor:
                continue
            if carrier is None:
                del context[RAW_CONTEXT]
            else:
                descriptor['origin'].update(carrier=carrier, member=member)


def dialogue_records(tokens, opening, dictionary):
    """Read once for both existing text selection and the independent context index."""
    return [(str(key), start, tuple(dictionary(tokens, start, end))
             if tokens[start][:2] == ('punct', '{') else ())
            for key, start, end in dictionary(tokens, opening, len(tokens))]


def response_ids(tokens, start, end):
    """Accept the compiled array forms, with a location for each literal ID."""
    values = [token[:2] for token in tokens[start:end]]
    forms = [([('word', 'PackedStringArray'), ('punct', '(')], [('punct', ')')]),
             ([('word', 'Array'), ('punct', '['), ('word', 'String'), ('punct', ']'),
               ('punct', '('), ('punct', '[')], [('punct', ']'), ('punct', ')')]),
             ([('punct', '[')], [('punct', ']')])]
    for head, tail in forms:
        if values[:len(head)] == head and values[-len(tail):] == tail:
            left, right = start + len(head), end - len(tail)
            break
    else:
        return None
    result = []
    while left < right:
        if tokens[left][:2] == ('punct', '&'):
            left += 1
        if left >= right or tokens[left][0] != 'string':
            return None
        _, value, offset, _ = tokens[left]
        result.append((value, offset))
        left += 1
        if left < right:
            if tokens[left][:2] != ('punct', ','):
                return None
            left += 1
    return result


class DialogueContext:
    def __init__(self, file, tokens, records, scalar):
        self.file, self.tokens, self.records, self.scalar = file, tokens, records, scalar
        self.fields, self.unique = [], {}
        counts = Counter(key for key, _, _ in records)
        for ordinal, (key, start, entries) in enumerate(records):
            fields = defaultdict(list)
            for field, left, right in entries:
                fields[field].append((left, right))
            self.fields.append(fields)
            declared = self.value(fields, 'id', ('string', 'word'))
            if (key and counts[key] == 1 and tokens[start][:2] == ('punct', '{')
                    and ('id' not in fields or declared == key)):
                self.unique[key] = ordinal
        self.types = [self.value(fields, 'type') for fields in self.fields]
        self.outgoing, self.unresolved = {}, {}
        for key, ordinal in self.unique.items():
            self.outgoing[key], self.unresolved[key] = self.links(key, ordinal)
        self.branched = (len(self.unique) != len(records) or any(kind not in LINEAR for kind in self.types)
                         or any(self.unresolved.values()) or any(
                             fields.keys() & {'condition', 'siblings', 'responses', 'next_sibling_id'}
                             for fields in self.fields))

    def value(self, fields, key, kinds=('string',)):
        spans = fields.get(key, ())
        token = self.scalar(self.tokens, *spans[0], kinds) if len(spans) == 1 else None
        return token[1] if token is not None else None

    def field_locator(self, key, ordinal, field):
        return {'recordKey': key, 'field': field,
                'offsets': [self.tokens[left][2] for left, _ in self.fields[ordinal].get(field, ())]}

    def links(self, key, ordinal):
        fields, kind = self.fields[ordinal], self.types[ordinal]
        confirmed, unresolved = [], []
        dynamic = 'next_id_expression' in fields
        if dynamic:
            unresolved.append(self.field_locator(key, ordinal, 'next_id_expression'))
        pairs = [('next_id', NEXT.get(kind))] if kind in NEXT and not dynamic else []
        if kind in ('condition', 'while'):
            sibling = self.value(fields, 'next_sibling_id')
            field = ('next_sibling_id' if 'next_sibling_id' in fields and sibling != '' else 'next_id_after')
            pairs.append((field, 'condition-false'))

        def add(target, edge_kind, locator):
            if (target in self.unique and target not in END and not any(char in target for char in '@|')
                    and (edge_kind != 'response-option' or self.types[self.unique[target]] == 'response')):
                edge = {'kind': edge_kind, 'fromRecordKey': key, 'targetRecordKey': target}
                confirmed.append((edge, {**locator, 'targetRecordKey': target,
                                         'targetOffset': self.tokens[self.records[self.unique[target]][1]][2]}))
            else:
                unresolved.append(locator)

        for field, edge_kind in pairs:
            if field not in fields:
                continue
            target = self.value(fields, field)
            if target not in END:
                add(target, edge_kind, self.field_locator(key, ordinal, field))
        if kind == 'response' and 'responses' in fields:
            spans = fields['responses']
            options = response_ids(self.tokens, *spans[0]) if len(spans) == 1 else None
            if options is None:
                unresolved.append(self.field_locator(key, ordinal, 'responses'))
            else:
                counts = Counter(target for target, _ in options)
                for target, offset in options:
                    locator = {'recordKey': key, 'field': 'responses', 'offsets': [offset]}
                    if counts[target] != 1:
                        unresolved.append(locator)
                    elif target != key:  # The group head is itself a response, not a control-flow loop.
                        add(target, 'response-option', locator)
        if kind not in NEXT and fields.keys() & {'next_id', 'next_sibling_id', 'next_id_after'}:
            unresolved.append(self.field_locator(key, ordinal, 'type'))
        return confirmed, unresolved

    def context(self, ordinal, offset, line, *, attribute=None):
        key, start, _ = self.records[ordinal]
        fields, kind = self.fields[ordinal], self.types[ordinal]
        locator = {'file': self.file, 'line': line, 'offset': offset,
                   'recordKey': key, 'recordOffset': self.tokens[start][2]}
        if attribute is not None:
            locator['attribute'] = attribute
        result = source_context(self.file, 'lines', 'godot-dialogue-record', locator,
                                blockKey='lines', ordinal=ordinal)
        facts = result['facts']
        if self.unique.get(key) != ordinal:
            facts['recordKey'] = fact('godot-ambiguous-dialogue-key', locator, 'unknown')
            facts['branchPath'] = fact('godot-unresolved-dialogue-flow', locator, 'unknown')
            facts['edges'] = fact('godot-unresolved-dialogue-flow', locator, 'unknown')
            return result
        result['recordKey'] = key
        facts['recordKey'] = fact('godot-dialogue-record', locator)
        if kind == 'response':
            result['branchPath'] = [f'response:{key}']
            facts['branchPath'] = fact('godot-dialogue-response', self.field_locator(key, ordinal, 'type'))
            if attribute is None:
                result['choice'] = {'key': key, **({'conditional': True} if 'condition' in fields else {})}
                facts['choice'] = fact('godot-dialogue-response', {
                    **self.field_locator(key, ordinal, 'type'),
                    **({'condition': self.field_locator(key, ordinal, 'condition')} if 'condition' in fields else {})})
        elif self.branched:
            facts['branchPath'] = fact('godot-unresolved-dialogue-flow', locator, 'unknown')
        if attribute is not None or kind not in DIALOGUE:
            return result
        label = self.value(fields, 'character')
        if label and label.strip():
            result['speaker'] = {'namespace': 'godot.dialogue.character', 'key': label,
                                 'label': label, 'scope': 'record'}
            facts['speaker'] = fact('godot-dialogue-character-declaration', self.field_locator(key, ordinal, 'character'),
                                    'hint' if 'character_replacements' in fields else 'confirmed')
        edges, positions, unresolved = [], [], []
        pending, seen = [key], set()
        while pending:
            current = pending.pop()
            if current in seen:
                continue
            seen.add(current)
            unresolved.extend(self.unresolved[current])
            for edge, position in self.outgoing[current]:
                edges.append(edge)
                positions.append(position)
                target = edge['targetRecordKey']
                if self.types[self.unique[target]] not in DIALOGUE:
                    pending.append(target)
        if edges:
            result['edges'] = edges
        if edges or unresolved:
            facts['edges'] = fact('godot-dialogue-static-target', {**locator, 'positions': positions,
                                  **({'unresolved': unresolved} if unresolved else {})},
                                  'confirmed' if edges else 'unknown')
        return result
