"""Collect display strings and translation candidates from GDScript and JSON."""
from __future__ import annotations

import json
import re

import godot_canvas_text
import godot_dialogue_context as source_context
from rgss_archive import safe_relative
import rpgmaker as core
import text_formats as formats

from .literals import (
    DISPLAY, DISPLAY_CALLS, DISPLAY_FIELDS, call_arguments, display_value, prose_value, script_literals, value_at,
)


def display_wrappers(scripts):
    """Infer custom helper parameters directly forwarded to a Godot text property."""
    definitions = {}
    for text in scripts:
        _, masked = script_literals(text)
        headers = list(re.finditer(r'^([ \t]*)(?:static\s+)?func\s+(\w+)\s*\(', masked, re.M))
        for index, header in enumerate(headers):
            arguments = call_arguments(masked, header.end())
            if not arguments:
                continue
            following = next((item.start() for item in headers[index + 1:]
                              if len(item[1]) <= len(header[1])), len(text))
            body = masked[arguments[-1][1] + 1:following]
            params = []
            for begin, end in arguments:
                param = re.match(r'\s*(\w+)', masked[begin:end])
                params.append(param[1] if param else '')
            visible = set()
            for number, name in enumerate(params):
                if name and re.search(r'\.(?:' + DISPLAY + r')\s*=\s*' + re.escape(name) + r'\b', body):
                    visible.add(number)
            definitions.setdefault(header[2], []).append(visible)
    return {name: tuple(sorted(set.intersection(*uses))) for name, uses in definitions.items()
            if set.intersection(*uses)}


def expression_end(masked, start):
    nesting = []
    for cursor in range(start, len(masked)):
        char = masked[cursor]
        if not nesting and char in ',\n)]}':
            return cursor
        if char in '([{':
            nesting.append(char)
        elif char in ')]}':
            if not nesting or nesting.pop() != {')': '(', ']': '[', '}': '{'}[char]:
                return cursor
    return len(masked)


def script_entries(text, collector, file, messages, wrappers=None, provenance=None, canvas_sites=None):
    literals, masked = script_literals(text)
    selected, catalog_spans = {}, set()

    def select(begin, end, evidence, nested=False):
        # Conditional tests, dictionary keys and lookup indices retain their game identities.
        condition = re.search(r'\bif\b([\s\S]*?)\belse\b', masked[begin:end])
        ignored = []
        if condition:
            ignored.append((begin + condition.start(), begin + condition.end()))
        for call in re.finditer(r'\b(\w+)\s*\(', masked[begin:end]):
            if call[1] in ('str', 'String', 'format', 'join', 'capitalize', 'to_upper', 'to_lower'):
                continue
            arguments = call_arguments(masked, begin + call.end())
            if arguments:
                ignored.append((begin + call.end(), min(end, arguments[-1][1])))
        for start, finish, value in literals:
            if not begin <= start < finish <= end or (start, finish) in catalog_spans:
                continue
            if any(a <= start < b for a, b in ignored):
                continue
            before, after = masked[begin:start], masked[finish:end]
            if re.match(r'\s*:', after) or re.search(r'[\w\]\)]\s*\[\s*$', before):
                continue
            if start and text[start - 1] in '&^':
                continue
            if display_value(value) and (not nested or prose_value(value) or value[:1].isupper()):
                selected.setdefault((start, finish), (value, evidence))

    # Explicit tr() calls become catalog values. Their original message keys stay intact.
    for call in re.finditer(r'\b(tr|tr_n)\s*\(\s*', masked):
        arguments = call_arguments(masked, call.end())
        if not arguments:
            continue
        catalog_spans.update((a, b) for a, b, _ in literals
                             if call.end() <= a < b <= arguments[-1][1])
        def literal(number):
            if number >= len(arguments):
                return None
            begin, finish = arguments[number]
            begin += len(text[begin:finish]) - len(text[begin:finish].lstrip())
            value = value_at(text, begin)
            return value[0] if value and not text[value[1]:finish].strip() else None
        source = literal(0)
        if source is None:
            collector.review.append({'file': file, 'line': text.count('\n', 0, call.start()) + 1,
                                     'kind': 'dynamic_translation_message'})
            continue
        context, plural = '', None
        if call[1] == 'tr_n':
            plural = literal(1)
            if plural is None or len(arguments) < 3:
                continue
        context_index = 3 if call[1] == 'tr_n' else 1
        if len(arguments) > context_index:
            context = literal(context_index)
            if context is None:
                collector.review.append({'file': file, 'line': text.count('\n', 0, call.start()) + 1,
                                         'kind': 'dynamic_translation_context'})
                continue
        key = (source, context, plural)
        messages.setdefault(key, []).append({'file': file, 'line': text.count('\n', 0, call.start()) + 1})
    for display in re.finditer(r'\.(?:' + DISPLAY + r')\s*=(?!=)\s*', masked):
        select(display.end(), expression_end(masked, display.end()), 'display_property')
    calls = {**DISPLAY_CALLS, **(wrappers or display_wrappers([text]))}
    for call in re.finditer(r'\b(\w+)\s*\(', masked):
        if call[1] not in calls or re.search(r'\bfunc\s*$', masked[max(0, call.start() - 20):call.start()]):
            continue
        arguments = call_arguments(masked, call.end())
        if arguments:
            for number in calls[call[1]]:
                if number < len(arguments):
                    select(*arguments[number], 'display_call:' + call[1])
    for start, end, field in literals:
        if field not in DISPLAY_FIELDS or not re.match(r'\s*:', masked[end:]):
            continue
        begin = end + re.match(r'\s*:\s*', masked[end:]).end()
        select(begin, expression_end(masked, begin), 'display_field:' + field,
               nested=masked[begin:begin + 1] in '[{')
    if provenance:
        selected = {target: value for target, value in selected.items()
                    if not provenance.blocked(file, *target)}
        for start, end, source, uses in provenance.accepted(file):
            if display_value(source) and (start, end) not in catalog_spans:
                selected.setdefault((start, end), (source, {'kind': 'display_source_trace', 'consumers': uses}))
    candidates = []
    if canvas_sites:
        canvas, candidates = godot_canvas_text.entries(file, text, (literals, masked), canvas_sites,
                                                      call_arguments, core.sha(collector.files[file]))
        selected.update(canvas)
    else:
        canvas = {}
    paint_pairs = godot_canvas_text.paint_pairs(masked, canvas, call_arguments)
    fills = set(paint_pairs.values())
    positions = source_context.script_positions(file, provenance)
    for (start, end), (source, evidence) in sorted(selected.items()):
        if (start, end) in fills:
            continue
        fill = paint_pairs.get((start, end))
        syntax = 'godot_plain' if (start, end) in canvas else 'renpy'
        line = text.count('\n', 0, start) + 1
        ident = collector.add(file, formats.span(start, end, 'quoted'), source, 'script_display',
                              {'line': line, 'evidence': evidence, source_context.RAW_CONTEXT:
                               source_context.script_context(file, positions, start, line, evidence)}, syntax)
        if ident and fill:
            collector.link_span(ident, formats.span(*fill, 'quoted'))
    for start, end, value in literals:
        if (start, end) not in selected and (start, end) not in catalog_spans and prose_value(value):
            if re.match(r'\s*:', masked[end:]):
                continue
            candidates.append({'file': file, 'line': text.count('\n', 0, start) + 1,
                               'kind': 'godot_script_literal_candidate', 'source': value,
                               'target': formats.span(start, end, 'quoted'),
                               'classification': script_candidate_kind(masked, start, end),
                               **(provenance.evidence(file, start, end) if provenance else {})})
        if isinstance(value, str) and value.startswith('res://') and value.endswith(('.json', '.csv', '.res', '.scn', '.gdc')):
            relative = safe_relative(value[6:])
            if not (collector.root / relative).is_file():
                candidates.append({'file': file, 'line': text.count('\n', 0, start) + 1,
                                   'kind': 'godot_missing_resource', 'resource': relative,
                                   'target': formats.span(start, end, 'quoted')})
    return candidates


def script_candidate_kind(masked, start, end):
    line = masked[masked.rfind('\n', 0, start) + 1:start]
    if re.search(r'\b(?:print|prints|print_debug|printerr|push_warning|push_error|assert)\s*\([^)]*$', line):
        return 'debug_output'
    if (re.search(r'(?:==|!=|\bin)\s*$', line) or re.match(r'\s*(?:==|!=)', masked[end:])
            or re.search(r'\.(?:has|has_method|has_signal|get_node|find_node|compile|connect|emit_signal)\s*\([^)]*$', line)):
        return 'logic_identity'
    return 'display_unresolved'


def json_display_entries(text, collector, file, provenance=None):
    """Bind JSON string leaves to exact spans; keys and structural fields stay unchanged."""
    decoder, leaves = json.JSONDecoder(), []
    whitespace = re.compile(r'\s*')

    def visit(cursor, path, depth=0):
        if depth > 128:
            raise ValueError('Godot JSON nesting exceeds the supported resource depth')
        cursor = whitespace.match(text, cursor).end()
        if cursor >= len(text):
            raise ValueError('Truncated Godot JSON resource')
        if text[cursor] not in '[{':
            value, end = decoder.raw_decode(text, cursor)
            if isinstance(value, str):
                leaves.append((path, cursor, end, value))
            return value, end
        container = text[cursor]
        result = {} if container == '{' else []
        cursor += 1
        while True:
            cursor = whitespace.match(text, cursor).end()
            if text[cursor:cursor + 1] == ('}' if container == '{' else ']'):
                return result, cursor + 1
            if container == '{':
                key, cursor = decoder.raw_decode(text, cursor)
                if not isinstance(key, str) or key in result:
                    raise ValueError('Godot JSON requires unique string keys')
                cursor = whitespace.match(text, cursor).end()
                if text[cursor:cursor + 1] != ':':
                    raise ValueError('Godot JSON object separator is missing')
                value, cursor = visit(cursor + 1, path + [key], depth + 1)
                result[key] = value
            else:
                value, cursor = visit(cursor, path + [len(result)], depth + 1)
                result.append(value)
            cursor = whitespace.match(text, cursor).end()
            if text[cursor:cursor + 1] == ',':
                cursor += 1
                continue
            if text[cursor:cursor + 1] != ('}' if container == '{' else ']'):
                raise ValueError('Godot JSON collection separator is missing')

    # Validate standard JSON before collecting any target, including trailing commas/data.
    json.loads(text)
    value, end = visit(0, [])
    if text[end:].strip():
        raise ValueError('Unexpected data after Godot JSON resource')
    candidates = []
    proven = {(start, end): uses for start, end, _, uses in provenance.accepted(file)} if provenance else {}
    for path, start, end, source in leaves:
        field = next((part for part in reversed(path) if isinstance(part, str)), '')
        parent = core.at(value, path[:-1]) if path else None
        visible = field in DISPLAY_FIELDS or (field == 'name' and isinstance(parent, dict)
                                              and bool(set(parent) & DISPLAY_FIELDS))
        if (visible or (start, end) in proven) and display_value(source) and not (provenance and provenance.blocked(file, start, end)):
            collector.add(file, formats.span(start, end, 'quoted'), source, 'data_display',
                          {'path': path, 'field': field, **({'consumers': proven[(start, end)]} if (start, end) in proven else {})}, 'renpy')
        elif prose_value(source):
            classification = ('resource_identity' if field in {'path', 'file', 'texture', 'image', 'cg', 'asset', 'script'}
                              else 'logic_identity' if field in {'id', 'trigger', 'type', 'mode', 'condition', 'tags', 'flags'}
                              else 'display_unresolved')
            candidates.append({'file': file, 'kind': 'godot_json_literal_candidate',
                               'source': source, 'path': path, 'target': formats.span(start, end, 'quoted'),
                               'classification': classification,
                               **(provenance.evidence(file, start, end, field) if provenance else {})})
    return candidates
