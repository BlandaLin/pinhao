"""Collect editable control captions and configuration strings from text scenes."""
from __future__ import annotations

import posixpath
import re

import godot_dialogue_context as source_context
from godot_scene_bindings import (
    ATTRIBUTES, HEADER_FIELDS, QUOTED, SECTIONS, _attributes, _resource_path, _scene_structure,
)
import text_formats as formats

from .literals import DISPLAY, call_arguments, value_at


PLAIN_TEXT_NODES = {'Label', 'Button', 'CheckBox', 'CheckButton', 'MenuButton',
                    'OptionButton', 'ColorPickerButton', 'ToolButton', 'LinkButton'}
# These property names are display bindings on specific engine controls.
SCENE_CONTROL_TEXT = {
    3: {'bbcode_text': {'RichTextLabel'}},
    4: {'ok_button_text': {'AcceptDialog', 'ConfirmationDialog'},
        'cancel_button_text': {'ConfirmationDialog'},
        ('popup/item', 'text'): {'OptionButton', 'MenuButton'},
        ('tab', 'tooltip'): {'TabBar'}},
}
CONFIRMATION_NODE = re.compile(rf'(?:[ \t]+(?:(?:name|parent|type)={QUOTED}|unique_id=\d+))+[ \t]*')
CONFIRMATION_TEXT = {'title', 'dialog_text', 'ok_button_text', 'cancel_button_text'}
CONFIRMATION_FLAGS = {'dialog_close_on_escape': ('true', 'false'), 'dialog_hide_on_ok': ('true', 'false'),
                      'auto_translate_mode': ('0', '1', '2')}
CONFIRMATION_PROPERTIES = CONFIRMATION_TEXT | CONFIRMATION_FLAGS.keys()
SCENE_ASSIGNMENT_END = re.compile(r'[ \t\r]*(?:;[^\n]*)?(?=\n|\Z)')
GODOT3_ITEM_FIELDS = {
    'OptionButton': ('caption', 'icon', 'bool', 'int', 'metadata'),
    'ItemList': ('caption', 'icon', 'bool'),
    'PopupMenu': ('caption', 'icon', 'checkable', 'bool', 'bool', 'int', 'int', 'metadata', 'submenu', 'bool'),
}
GODOT3_ITEM_FIELDS['MenuButton'] = GODOT3_ITEM_FIELDS['PopupMenu']
GODOT3_ITEM_SCALARS = {
    'icon': r'null|(?:Ext|Sub)Resource\(\s*\d+\s*\)',
    'int': r'-?\d+',
    'checkable': r'true|false|[012]',
    'bool': r'true|false',
}


def menu_captions(text, arguments, node_type, number):
    """Godot 3 serializes these controls as a flat array of fixed-width records."""
    fields = GODOT3_ITEM_FIELDS[node_type]
    if len(arguments) == 1 and not text[arguments[0][0]:arguments[0][1]].strip():
        return []
    if len(arguments) % len(fields):
        return None
    rows, previous = [], arguments[0][0]
    for index, (left, right) in enumerate(arguments):
        field = fields[index % len(fields)]
        if field == 'metadata':
            # An arbitrary Godot Variant, including nested arrays or dictionaries.
            continue
        slot = text[left:right]
        literal = slot.strip()
        if field in ('caption', 'submenu'):
            start = left + len(slot) - len(slot.lstrip())
            value = value_at(text, start)
            if value is None or value[1] != start + len(literal):
                return None
            if field == 'caption':
                number += text.count('\n', previous, start)
                previous = start
                rows.append((f'items/{index // len(fields)}/text', value[0], start, value[1], number))
        elif not re.fullmatch(GODOT3_ITEM_SCALARS[field], literal):
            return None
    return rows


def scene_field_key(field):
    indexed = re.fullmatch(r'(popup/item|tab)_[0-9]+/(text|tooltip)', field)
    return indexed.groups() if indexed else field


def confirmation_nodes(text, file, major):
    if major != 4 or not file.lower().endswith('.tscn') or 'cancel_button_text' not in text:
        return set()
    # Proof is restricted to static scenes. A script, inherited node, or custom
    # cancellation connection can change what pressing the captioned button does.
    locations, paths, scene = set(), set(), False
    for token in SECTIONS.finditer(text):
        kind, header, prop, _ = token.groups()
        if kind == 'gd_scene':
            if scene:
                return set()
            scene = True
        if prop == 'script':
            return set()
        if kind not in ('node', 'connection'):
            continue
        attributes = list(ATTRIBUTES.finditer(header))
        fields = {match[1]: match[2] for match in attributes if match[1]}
        if kind == 'connection':
            signal = value_at(fields.get('signal', ''), 0)
            if not signal or signal[0] in ('canceled', 'close_requested'):
                return set()
            continue
        if not scene or not CONFIRMATION_NODE.fullmatch(header):
            return set()
        if len(attributes) != len(fields) or 'name' not in fields or 'type' not in fields:
            return set()
        name = value_at(fields['name'], 0)
        if not name or not name[0] or re.search(r'[/.:@"%\\]', name[0]):
            return set()
        identity = ''
        if 'parent' in fields:
            parent = value_at(fields['parent'], 0)
            if not parent:
                return set()
            parent_path = '' if parent[0] == '.' else parent[0]
            if parent_path not in paths:
                return set()
            identity = '/'.join(filter(None, (parent_path, name[0])))
        if identity in paths:
            return set()
        paths.add(identity)
        if fields['type'] == '"ConfirmationDialog"':
            locations.add(token.start())
    return locations


def remove_instanced_button_proofs(documents, units):
    candidates = [unit for unit in units if 'button_equivalence_proof' in unit]
    if not candidates:
        return
    scenes = {file: text for path, file, text in documents if path.suffix.lower() == '.tscn'}
    known = {file.casefold(): file for file in scenes}
    uids = {}
    for file, text in scenes.items():
        header = re.match(r'(?:\s|;[^\n]*(?:\n|\Z))*\[gd_scene\b' + HEADER_FIELDS, text)
        uid = _attributes(header[1]).get('uid') if header else None
        if uid:
            uids.setdefault(uid, set()).add(file)

    def resolve(file, path, uid=''):
        if path.startswith('uid://'):
            return uids.get(path)
        target = posixpath.normpath(_resource_path(file, path)).casefold()
        locations = set(uids.get(uid, ()))
        for name in (target, target.removesuffix('.scn') + '.tscn' if target.endswith('.scn') else target):
            if name in known:
                locations.add(known[name])
        return locations or None

    instanced, unresolved = set(), False
    for file, text in scenes.items():
        if 'instance' not in text:
            continue
        _, _, instances, _, _ = _scene_structure(file, text, resolve)
        for targets in instances.values():
            if targets is None:
                unresolved = True
            else:
                instanced.update(targets)
    for unit in candidates:
        # A containing scene may connect cancellation to arbitrary actions.
        if unresolved or unit['file'] in instanced:
            del unit['button_equivalence_proof']


def scene_entries(text, collector, file, major=None):
    control_fields = SCENE_CONTROL_TEXT.get(major, {})
    confirmation_locations = confirmation_nodes(text, file, major)
    node_positions = source_context.scene_positions(file, text)
    confirmation_context = None
    node, node_type, header = '', None, None
    option_count, option_selected, caption_reset = 0, -1, -1
    fields = []

    def collect_node():
        # Godot 3 serializes both properties on some labels. Nonempty BBCode
        # supplies the visible text; an explicit empty value clears earlier text.
        bbcode = None
        if major == 3 and node_type == 'RichTextLabel':
            bbcode = next((row for row in fields if row[0] == 'bbcode_text'), None)
        for field, source, start, end, number in fields:
            if field == 'text' and bbcode and (bbcode[1] or start < bbcode[2]):
                continue
            if field == 'text' and start < caption_reset:
                continue
            context = {'node': node, 'property': field, 'line': number}
            field_key = scene_field_key(field)
            if field_key not in control_fields or node_type in control_fields[field_key]:
                context[source_context.RAW_CONTEXT] = source_context.scene_context(
                    file, node_positions, header, field, start, number)
                plain_caption = isinstance(field_key, tuple) or field == 'text' and node_type in PLAIN_TEXT_NODES
                markup = 'godot_plain' if plain_caption or field.startswith('items/') else 'renpy'
                target = formats.span(start, end, 'quoted')
                ident = collector.add(file, target, source, 'ui_text', context, markup)
                if ident and field == 'cancel_button_text' and confirmation_context is not None:
                    collector.units[ident]['button_equivalence_proof'] = {
                        'version': 'godot-confirmation-cancel-1', 'controlClass': 'ConfirmationDialog',
                        'action': 'cancel', 'semanticScope': 'confirmation-dialog',
                        'constraints': {key: value for key, value in confirmation_context.items()
                                        if key != 'cancel_button_text'},
                        'locator': {'file': file, 'target': target},
                    }
            elif node and node_type is None and source.strip():
                collector.review.append({'file': file, 'kind': 'godot_control_type_required', **context})
        fields.clear()

    string_end = 0
    for number, line in enumerate(re.finditer(r'[^\n]*\n|[^\n]+$', text), 1):
        if line.start() < string_end:
            continue
        if line[0].startswith('['):
            collect_node()
            header = line.start()
            confirmation_context = {} if line.start() in confirmation_locations else None
            option_count, option_selected, caption_reset = 0, -1, -1
            node = line[0].strip() if line[0].startswith('[node ') else ''
            type_match = re.search(r'\stype="(\w+)"', node)
            node_type = type_match[1] if type_match else None
            continue
        assignment = re.match(r'''\s*([^\s=]+)\s*=\s*''', line[0])
        if not assignment:
            continue
        offset = line.start() + assignment.end()
        field = assignment[1]
        if major == 3 and node_type == 'OptionButton' and field == 'selected':
            value = line[0][assignment.end():].partition(';')[0].strip()
            if re.fullmatch(r'-?[0-9]{1,19}', value) and option_count is not None:
                index = int(value)
                if -1 <= index < option_count:
                    # Setting the current index again keeps a custom button caption.
                    if option_selected is not None and index != option_selected:
                        caption_reset = offset
                    option_selected = index
            else:
                option_selected = None
        if major == 3 and field == 'items':
            arguments = call_arguments(text, offset + 1, ']') if text.startswith('[', offset) else None
            if arguments is not None:
                string_end = arguments[-1][1] + 1
            else:
                string_value = value_at(text, offset)
                if string_value:
                    string_end = string_value[1]
            if node_type in GODOT3_ITEM_FIELDS:
                rows = menu_captions(text, arguments, node_type, number) if arguments is not None else None
                if rows is not None:
                    fields.extend(rows)
                    if node_type == 'OptionButton':
                        # The engine clears the button even when the new item array is empty.
                        option_count = len(rows)
                        option_selected = 0 if rows else -1
                        caption_reset = offset
                else:
                    if node_type == 'OptionButton':
                        option_count, option_selected = None, None
                    collector.review.append({'file': file, 'kind': 'godot_menu_items_layout',
                                             'category': 'extraction-failure', 'node': node, 'property': field,
                                             'line': number, 'message': '菜单项目的存储格式待核对，已保留原数据。'})
            elif node and node_type is None:
                collector.review.append({'file': file, 'kind': 'godot_control_type_required',
                                         'category': 'extraction-failure', 'node': node, 'property': field,
                                         'line': number, 'message': '该实例的控件类型待确认，选项文字的位置需要核对。'})
            continue
        value = value_at(text, offset)
        if confirmation_context is not None and field in CONFIRMATION_PROPERTIES:
            if field in CONFIRMATION_TEXT:
                proven = value[0] if value and SCENE_ASSIGNMENT_END.match(text, value[1]) else None
            else:
                literal = line[0][assignment.end():].partition(';')[0].strip()
                proven = literal if literal in CONFIRMATION_FLAGS[field] else None
            if proven is None or field in confirmation_context:
                confirmation_context = None
            else:
                confirmation_context[field] = proven
        if value:
            source, string_end = value
            if scene_field_key(field) in control_fields or re.fullmatch(DISPLAY, field):
                fields.append((field, source, offset, string_end, number))
    collect_node()


def configuration_entries(text, collector, file):
    section = ''
    for line in re.finditer(r'[^\n]*\n|[^\n]+$', text):
        header = re.match(r'\[([^\]]+)\]', line[0])
        if header:
            section = header[1]
        title = re.match(r'\s*(?:config/name|name)\s*=\s*', line[0]) if section == 'application' else None
        if title:
            start = line.start() + title.end()
            value = value_at(text, start)
            if value:
                collector.add(file, formats.span(start, value[1], 'quoted'), value[0], 'game_title',
                              {'section': section, 'property': 'name', 'line': text.count('\n', 0, start) + 1})
