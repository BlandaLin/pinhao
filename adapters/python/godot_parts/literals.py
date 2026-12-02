"""Lex Godot strings and calls and recognize displayable values."""
from __future__ import annotations

import ast
import re


DISPLAY = r'text|title|placeholder_text|tooltip_text|hint_tooltip|dialog_text|item_\d+/text|tab_\d+/title'
DISPLAY_FIELDS = {'text', 'title', 'body', 'description', 'desc', 'caption', 'label',
                  'tooltip', 'hint', 'dialogue', 'dialog', 'message', 'prompt',
                  'say', 'pages', 'paragraphs', 'short', 'plea', 'summary'}
DISPLAY_CALLS = {'set_text': (0,), 'append_text': (0,), 'add_text': (0,),
                 'add_item': (0,), 'add_check_item': (0,), 'add_radio_check_item': (0,),
                 'set_item_text': (1,), 'set_tab_title': (1,), 'set_placeholder': (0,),
                 'set_tooltip': (0,), 'say': (0,), 'show_message': (0,), 'show_dialogue': (0,)}


def value_at(text, start):
    quote = next((quote for quote in ('"""', "'''", '"', "'") if text.startswith(quote, start)), None)
    if not quote:
        return None
    cursor = start + len(quote)
    parts, segment = [], start
    while cursor < len(text):
        if text[cursor] == '\\':
            cursor += 3 if text[cursor + 1:cursor + 3] == '\r\n' else 2
        elif text.startswith(quote, cursor):
            end = cursor + len(quote)
            try:
                return ast.literal_eval(''.join(parts) + text[segment:end]), end
            except (ValueError, SyntaxError):
                return None
        elif len(quote) == 1 and text[cursor] in '\r\n':
            # Godot text resources allow physical newlines in ordinary quotes.
            parts.extend((text[segment:cursor], '\\r' if text[cursor] == '\r' else '\\n'))
            cursor += 1
            segment = cursor
        else:
            cursor += 1
    return None


def call_arguments(text, start, closing=')'):
    result, cursor, beginning, nesting = [], start, start, []
    while cursor < len(text):
        if text[cursor] in ('"', "'"):
            value = value_at(text, cursor)
            if value is None:
                return None
            cursor = value[1]
            continue
        char = text[cursor]
        if char == closing and not nesting:
            result.append((beginning, cursor))
            return result
        if char == ',' and not nesting:
            result.append((beginning, cursor))
            beginning = cursor + 1
        elif char in '([{':
            nesting.append(char)
        elif char in ')]}':
            if not nesting or nesting.pop() != {')': '(', ']': '[', '}': '{'}[char]:
                return None
        cursor += 1
    return None


def script_literals(text):
    """Keep source offsets while removing strings and comments from code matching."""
    literals, masked, cursor = [], list(text), 0
    while cursor < len(text):
        quoted = False
        if text[cursor] == '#':
            end = text.find('\n', cursor)
            end = len(text) if end < 0 else end
        elif text[cursor] in ('"', "'"):
            value = value_at(text, cursor)
            if not value:
                cursor += 1
                continue
            literals.append((cursor, value[1], value[0]))
            end = value[1]
            quoted = True
        else:
            cursor += 1
            continue
        masked[cursor:end] = [' ' for _ in text[cursor:end]]
        if quoted:
            masked[cursor] = '\0'
        cursor = end
    return literals, ''.join(masked)


def display_value(value):
    return (isinstance(value, str) and bool(value.strip())
            and not re.match(r'^(?:res|user)://|^[a-z]+://|^#[0-9a-fA-F]{3,8}$', value)
            and not re.fullmatch(r'[\w./\\-]+\.(?:png|jpe?g|webp|svg|ogg|wav|mp3|ttf|otf|gd|tscn|tres|cfg)', value, re.I))


def prose_value(value):
    return display_value(value) and (bool(re.search(r'[^\x00-\x7f]', value))
                                     or bool(re.search(r'\b[A-Za-z]+\s+[A-Za-z]+\b', value)))
