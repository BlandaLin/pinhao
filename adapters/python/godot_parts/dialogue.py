"""Identify and parse Dialogue Manager resources and their editable tags."""
from __future__ import annotations

import ast
from pathlib import Path
import re

import godot_dialogue_context as source_context
import text_formats as formats

from .literals import display_value, value_at


# Godot 4 exports compiled Dialogue Manager scripts into the import cache by name.
IMPORTED_DIALOGUE_RESOURCE = re.compile(
    r'(?:^|/)\.godot/imported/[^/]*\.dialogue-[^/]*\.tres$', re.I)
DIALOGUE_RESOURCE_SECTIONS = {'gd_resource', 'ext_resource', 'sub_resource', 'resource',
                              'connection', 'editable'}
DIALOGUE_LINE_TYPES = {'dialogue', 'response'}


def native_text_document(rel):
    """Select recoverable text resources without admitting the whole import cache."""
    extension = Path(rel).suffix.lower()
    if extension not in ('.tscn', '.tres', '.gd', '.json'):
        return False
    if rel.startswith(('.import/', '.autoconverted/', '.pinhao/')):
        return False
    if rel.startswith('.godot/'):
        return bool(IMPORTED_DIALOGUE_RESOURCE.match(rel))
    return True


def dialogue_resource_header(text):
    header = re.search(r'(?m)^\[gd_resource\b[^\]]*\]', text)
    return bool(header and re.search(r'\bscript_class\s*=\s*"DialogueResource"', header[0]))


def dialogue_resource_reference(text):
    return bool(re.search(r'(?m)^\[ext_resource\b[^\n]*\bpath\s*=\s*"res://[^"]*dialogue_resource\.gd"',
                          text, re.I))


def _resource_string_end(text, start):
    quote = next((item for item in ('"""', "'''", '"', "'") if text.startswith(item, start)), None)
    if not quote:
        return None
    cursor = start + len(quote)
    while cursor < len(text):
        if text[cursor] == '\\':
            cursor += 3 if text[cursor + 1:cursor + 3] == '\r\n' else 2
        elif text.startswith(quote, cursor):
            return cursor + len(quote)
        elif len(quote) == 1 and text[cursor] in '\r\n':
            cursor += 1
        else:
            cursor += 1
    return None


def _resource_tokens(text):
    """Lex a Godot text resource so strings, nesting and comments never confuse field matching."""
    tokens, cursor = [], 0
    punctuation = set('{}[]():,=&^;')
    while cursor < len(text):
        char = text[cursor]
        if char in ' \t\r\n':
            cursor += 1
            continue
        if char == ';':
            end = text.find('\n', cursor)
            cursor = len(text) if end < 0 else end + 1
            continue
        if char in ('"', "'"):
            end = _resource_string_end(text, cursor)
            if end is None:
                raise ValueError('Unterminated Godot string literal')
            value = value_at(text, cursor)
            if value is None or value[1] != end:
                raise ValueError('Unsupported Godot string escape')
            tokens.append(('string', value[0], cursor, end))
            cursor = end
            continue
        if char in punctuation:
            tokens.append(('punct', char, cursor, cursor + 1))
            cursor += 1
            continue
        end = cursor
        while end < len(text) and text[end] not in ' \t\r\n{}[]():,=&^;"\'':
            end += 1
        if end == cursor:
            raise ValueError('Unsupported Godot resource token')
        tokens.append(('word', text[cursor:end], cursor, end))
        cursor = end
    return tokens


def _resource_section_header(tokens, text, index):
    if tokens[index][0] != 'punct' or tokens[index][1] != '[':
        return None
    if index and text[tokens[index][2] - 1] not in '\r\n':
        return None
    if index + 1 >= len(tokens) or tokens[index + 1][0] != 'word':
        return None
    name = tokens[index + 1][1]
    if name not in DIALOGUE_RESOURCE_SECTIONS:
        return None
    if name == 'resource':
        if index + 2 >= len(tokens) or tokens[index + 2][0:2] != ('punct', ']'):
            return None
    return name


def _resource_matching(tokens, start, end):
    pairs = {'{': '}', '[': ']', '(': ')'}
    if tokens[start][0] != 'punct' or tokens[start][1] not in pairs:
        raise ValueError('Godot resource value is not a container')
    stack, index = [pairs[tokens[start][1]]], start + 1
    while index < end:
        token = tokens[index]
        if token[0] == 'punct':
            char = token[1]
            if char in pairs:
                stack.append(pairs[char])
            elif char in '}])':
                if not stack or stack.pop() != char:
                    raise ValueError('Unbalanced Godot resource brackets')
                if not stack:
                    return index + 1
        index += 1
    raise ValueError('Unclosed Godot resource container')


def _resource_value_end(tokens, start, end):
    """Return the token index after one complete Godot Variant value."""
    if start >= end:
        raise ValueError('Missing Godot resource value')
    token = tokens[start]
    if token[0] == 'punct' and token[1] in '&^':
        return _resource_value_end(tokens, start + 1, end)
    if token[0] == 'punct':
        if token[1] in '{[(':
            return _resource_matching(tokens, start, end)
        raise ValueError('Unsupported Godot resource value')
    if token[0] not in ('string', 'word'):
        raise ValueError('Unsupported Godot resource value')
    index = start + 1
    # Typed arrays (Array[Dictionary](...)) and constructors are one value.
    while index < end and tokens[index][0] == 'punct' and tokens[index][1] in '[(':
        index = _resource_matching(tokens, index, end)
    return index


def _resource_dict_entries(tokens, open_index, end):
    close = _resource_matching(tokens, open_index, end)
    index = open_index + 1
    while index < close - 1:
        if tokens[index][0] == 'punct' and tokens[index][1] in '&^':
            index += 1
        if index >= close - 1 or tokens[index][0] not in ('string', 'word'):
            raise ValueError('Unsupported Godot dictionary key')
        key = tokens[index][1]
        index += 1
        if index >= close - 1 or tokens[index][0:2] != ('punct', ':'):
            raise ValueError('Missing Godot dictionary key separator')
        value_start = index + 1
        value_end = _resource_value_end(tokens, value_start, close - 1)
        yield key, value_start, value_end
        index = value_end
        if index < close - 1:
            if tokens[index][0:2] != ('punct', ','):
                raise ValueError('Missing Godot dictionary separator')
            index += 1
    if index != close - 1:
        raise ValueError('Unexpected Godot dictionary content')


def _resource_scalar(tokens, start, end, kinds=('string',)):
    index = start
    if index < end and tokens[index][0] == 'punct' and tokens[index][1] in '&^':
        index += 1
    if index + 1 == end and tokens[index][0] in kinds:
        return tokens[index]
    return None


def _dialogue_lines_open(tokens, text):
    start = next((index for index, _ in enumerate(tokens)
                  if _resource_section_header(tokens, text, index) == 'resource'), None)
    if start is None:
        return None
    end = next((index for index in range(start + 1, len(tokens))
                if _resource_section_header(tokens, text, index) is not None), len(tokens))
    depth, index = 0, start + 3
    while index < end:
        token = tokens[index]
        if token[0] == 'punct':
            char = token[1]
            if char in '{[(':
                depth += 1
            elif char in '}])':
                depth -= 1
                if depth < 0:
                    raise ValueError('Unbalanced Godot resource assignment')
        elif depth == 0 and token[0] == 'word' and token[1] == 'lines':
            if (index + 2 < end and tokens[index + 1][0:2] == ('punct', '=')
                    and tokens[index + 2][0:2] == ('punct', '{')):
                return index + 2
        index += 1
    return None


def dialogue_resource_candidate(text):
    if dialogue_resource_header(text):
        return True
    if not dialogue_resource_reference(text):
        return False
    try:
        return _dialogue_lines_open(_resource_tokens(text), text) is not None
    except ValueError:
        return False


def _dialogue_tag_strings(tokens, start, end):
    """Yield direct string members of a serialized tag collection, never nested references."""
    if tokens[start][:2] == ('punct', '{'):
        for key, begin, finish in _resource_dict_entries(tokens, start, end):
            if finish == begin + 1 and tokens[begin][0] == 'string':
                yield key, tokens[begin]
        return
    if [t[1] for t in tokens[start:min(start + 6, end)]] == ['Array', '[', 'String', ']', '(', '[']:
        start, end = start + 5, end - 1
    if tokens[start][:2] == ('punct', '['):
        index, limit = start + 1, end - 1
    elif (tokens[start][0] == 'word' and tokens[start][1] in ('PackedStringArray', 'PoolStringArray')
          and start + 1 < end and tokens[start + 1][:2] == ('punct', '(')):
        index, limit = start + 2, end - 1
    else:
        return
    while index < limit:
        finish = _resource_value_end(tokens, index, limit)
        if finish == index + 1 and tokens[index][0] == 'string':
            yield None, tokens[index]
        if finish < limit and tokens[finish][:2] != ('punct', ','):
            return
        index = finish + 1


def _display_tag_value(value):
    # Escaped dialogue punctuation can survive an outer layer of resource quoting.
    prose = value.replace(r"\'", "'").replace(r'\"', '"')
    if '\\' in prose or not display_value(prose):
        return False
    prose = formats.control_pattern('godot_dialogue').sub(' ', prose).strip()
    if not prose or re.search(r'[/_=$<>+*|&@#`{}\[\]]|\w\.\w|\w\(|[a-z][A-Z]', prose):
        return False
    words = re.findall(r'[^\W\d_]+', prose)
    if not words:
        return False
    if re.search(r'[.!?…。！？][\'"”’」』]*$', prose):
        return True
    if re.search(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]{2,}', prose):
        return True
    if (len(words) < 2 or not re.search(r'\s', prose) or prose.isupper()
            or re.match(r'^(?:[A-Z][A-Z0-9-]*\s+)*[+-]?\d', prose)
            or re.fullmatch(r'\w+\s+as\s+\w+', prose)):
        return False
    # Assignments, calls and paths are excluded above. A remaining multiword
    # value that parses as an expression (e.g. "a and b", "x - y") is ambiguous.
    try:
        ast.parse(prose)
    except (SyntaxError, ValueError):
        return True
    return False


def _tag_control_literals(raw, value):
    """Map decoded control spans back to their exact spelling inside the resource string."""
    matches = list(formats.control_pattern('godot_dialogue').finditer(value))
    if not matches:
        return []
    if raw == value:
        return [(m[0], m[0]) for m in matches]
    offsets, decoded = {0: 0}, 0
    for part in re.finditer(r'\\(?:\r\n|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{2}|'
                            r'[0-7]{1,3}|N\{[^}]+\}|[\s\S])|[^\\]', raw):
        literal = part[0]
        fragment = ast.literal_eval('"' + literal + '"') if literal.startswith('\\') else literal
        if not value.startswith(fragment, decoded):
            return None
        decoded += len(fragment)
        offsets[decoded] = part.end()
    if decoded != len(value) or any(m.start() not in offsets or m.end() not in offsets for m in matches):
        return None
    return [(m[0], raw[offsets[m.start()]:offsets[m.end()]]) for m in matches]


def _dialogue_tag_target(text, token, key):
    _, value, start, end = token
    quote = text[start]
    width = 3 if text.startswith(quote * 3, start) else 1
    body = text[start + width:end - width]
    if key is None:
        prefix = re.match(r'[ \t]*([^\W\d][\w.-]*)[ \t]*=[ \t]*', body)
        if not prefix:
            return None
        key, offset = prefix[1], prefix.end()
    else:
        offset = len(body) - len(body.lstrip(' \t'))
    # Only literal padding is removed. Escaped whitespace remains a protected control.
    padding = len(body) - len(body.rstrip(' \t'))
    source = value[offset:len(value) - padding]
    if not _display_tag_value(source):
        return None
    target = formats.span(start + width + offset, end - width - padding, 'godot_string_content', quote=quote)
    literals = _tag_control_literals(text[target['start']:target['end']], source)
    if literals is None:
        return None
    if literals:
        target['control_literals'] = literals
    return key, source, target


def dialogue_resource_entries(text, collector, file):
    """Extract only visible Dialogue Manager lines while leaving every other byte untouched."""
    if not dialogue_resource_candidate(text):
        return []
    tokens = _resource_tokens(text)
    open_index = _dialogue_lines_open(tokens, text)
    if open_index is None:
        return []
    records = source_context.dialogue_records(tokens, open_index, _resource_dict_entries)
    positions = source_context.DialogueContext(file, tokens, records, _resource_scalar)
    entries, ordinals = [], {}
    for ordinal, (key, _, record_fields) in enumerate(records):
        fields, tag_range = {}, None
        for field, field_start, field_end in record_fields:
            if field == 'tags':
                tag_range = (field_start, field_end)
                continue
            if field not in ('type', 'text', 'character', 'id'):
                continue
            token = _resource_scalar(tokens, field_start, field_end,
                                     ('string',) if field != 'id' else ('string', 'word'))
            if token is not None:
                fields[field] = token
        type_token, text_token = fields.get('type'), fields.get('text')
        if not type_token or not text_token or type_token[1] not in DIALOGUE_LINE_TYPES:
            continue
        ordinals[text_token[2]] = ordinal
        entries.append((str(key), len(entries), type_token[1], text_token[1], text_token,
                        fields.get('character'), tag_range))
    entries.sort(key=lambda item: (0, int(item[0])) if item[0].isdigit() else (1, item[1]))
    tag_entries = []
    for key, _, line_type, source, token, character, tag_range in entries:
        ordinal = ordinals[token[2]]
        context = {'file': file, 'line': text.count('\n', 0, token[2]) + 1,
                   'line_id': key, 'type': line_type}
        context[source_context.RAW_CONTEXT] = positions.context(ordinal, token[2], context['line'])
        if character is not None and character[1]:
            context['character'] = character[1]
        collector.add(file, formats.span(token[2], token[3], 'quoted'), source,
                      'choice' if line_type == 'response' else 'dialogue', context,
                      'godot_dialogue')
        if tag_range:
            tag_entries.append((tag_range, context, ordinal))
    # Collector IDs are ordinal within each file. Keep every existing line/choice ID first.
    for tag_range, context, ordinal in tag_entries:
        try:
            strings = list(_dialogue_tag_strings(tokens, *tag_range))
        except ValueError:
            continue  # An unsupported Variant in optional metadata leaves the dialogue intact.
        for tag_key, tag_token in strings:
            tag = _dialogue_tag_target(text, tag_token, tag_key)
            if tag:
                name, value, target = tag
                tag_context = {**context, 'tag': name, 'line': text.count('\n', 0, tag_token[2]) + 1}
                tag_context[source_context.RAW_CONTEXT] = positions.context(
                    ordinal, tag_token[2], tag_context['line'], attribute=name)
                collector.add(file, target, value, 'display_attribute', tag_context, 'godot_dialogue')
    return entries
