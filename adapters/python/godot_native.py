"""Godot PCK recovery and independent native-pack assembly via GDRETools."""
from __future__ import annotations

import ast
from contextlib import contextmanager
import csv
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import struct
import subprocess
import tempfile
from time import perf_counter_ns

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination, safe_relative
import asset_overlay
import adapter_overlay
import godot_canvas_lines
import godot_canvas_text
import godot_chapter_scene_build
import godot_csv_chapters
import godot_direct_scene
import godot_dialogue_context as source_context
import godot_gettext
import godot_spreadsheet
from godot_scene_bindings import (ATTRIBUTES, CHAPTER_CALL, HEADER_FIELDS, QUOTED, SECTIONS,
                                  _attributes, _resource_path, _scene_structure, nested_pack_name,
                                  translation_scenes)
import godot_source_trace
import godot_csv_sources
from carrier_cache import CarrierCache
from assist_transaction import InstallTransaction
from native_attempt import NativeAttempt

READY = 'native_godot_pack_roundtrip'
ROOT = Path(__file__).resolve().parents[2]
MAGIC = b'GDPC'
DISPLAY = r'text|title|placeholder_text|tooltip_text|hint_tooltip|dialog_text|item_\d+/text|tab_\d+/title'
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
DISPLAY_FIELDS = {'text', 'title', 'body', 'description', 'desc', 'caption', 'label',
                  'tooltip', 'hint', 'dialogue', 'dialog', 'message', 'prompt',
                  'say', 'pages', 'paragraphs', 'short', 'plea', 'summary'}
DISPLAY_CALLS = {'set_text': (0,), 'append_text': (0,), 'add_text': (0,),
                 'add_item': (0,), 'add_check_item': (0,), 'add_radio_check_item': (0,),
                 'set_item_text': (1,), 'set_tab_title': (1,), 'set_placeholder': (0,),
                 'set_tooltip': (0,), 'say': (0,), 'show_message': (0,), 'show_dialogue': (0,)}
# Godot 4 exports compiled Dialogue Manager scripts into the import cache by name.
IMPORTED_DIALOGUE_RESOURCE = re.compile(
    r'(?:^|/)\.godot/imported/[^/]*\.dialogue-[^/]*\.tres$', re.I)
DIALOGUE_RESOURCE_SECTIONS = {'gd_resource', 'ext_resource', 'sub_resource', 'resource',
                              'connection', 'editable'}
DIALOGUE_LINE_TYPES = {'dialogue', 'response'}


def executable(root=ROOT):
    configured = os.environ.get('PINHAO_GDRE')
    paths = [Path(configured)] if configured else []
    paths.extend((Path(root) / 'local/dependencies/gdre/gdre_tools.exe',
                  Path(__file__).parent / 'vendor/gdre/gdre_tools.exe',
                  Path(__file__).parents[1] / 'dependencies/gdre/gdre_tools.exe'))
    return next((path.resolve() for path in paths if path.is_file()), None)


def run(exe, args, timeout=600, attempt=None):
    result = subprocess.run([str(exe), '--headless', *args], capture_output=True,
                            timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    output = (result.stdout + result.stderr).decode('utf-8', errors='replace')
    if attempt:
        attempt.log('gdre-stdout.log', result.stdout)
        attempt.log('gdre-stderr.log', result.stderr)
    if result.returncode:
        raise ValueError('GDRETools failed: ' + output[-2400:])
    return output


def exact(stream, count):
    data = stream.read(count)
    if len(data) != count:
        raise ValueError('Truncated Godot PCK')
    return data


def integer(stream, size=4):
    return int.from_bytes(exact(stream, size), 'little')


def pack_start(stream):
    stream.seek(0, 2)
    size = stream.tell()
    stream.seek(0)
    if stream.read(4) == MAGIC:
        return 0
    if size >= 12:
        stream.seek(size - 12)
        length, magic = struct.unpack('<Q4s', stream.read(12))
        start = size - 12 - length
        if magic == MAGIC and start >= 0:
            stream.seek(start)
            if stream.read(4) == MAGIC:
                return start
    # Signed Windows exports keep their PCK in the PE section before the signature.
    stream.seek(0)
    if stream.read(2) == b'MZ' and size >= 64:
        stream.seek(60)
        pe = integer(stream)
        if pe <= size - 24:
            stream.seek(pe)
            if stream.read(4) == b'PE\0\0':
                stream.seek(pe + 6)
                count = integer(stream, 2)
                stream.seek(pe + 20)
                optional = integer(stream, 2)
                if count <= 96:
                    for index in range(count):
                        stream.seek(pe + 24 + optional + 40 * index)
                        section = exact(stream, 40)
                        if section[:8].rstrip(b'\0') == b'pck':
                            offset = struct.unpack_from('<I', section, 20)[0]
                            for shift in range(8):
                                stream.seek(offset + shift)
                                if stream.read(4) == MAGIC:
                                    return offset + shift
    return None


def pack_index(path, validate_path=safe_relative):
    """Read public PCK directory fields before invoking a recovery executable."""
    with Path(path).open('rb') as stream:
        size = Path(path).stat().st_size
        start = pack_start(stream)
        if start is None:
            raise ValueError('Godot PCK header was not found')
        stream.seek(start + 4)
        version, major, minor, patch = struct.unpack('<4I', exact(stream, 16))
        if version > 4 or major not in (2, 3, 4):
            raise ValueError('Unsupported Godot PCK format or engine version')
        flags, base = (integer(stream), integer(stream, 8)) if version >= 2 else (0, 0)
        if flags & 1:
            raise ValueError('Encrypted Godot directory requires its game-specific key recipe')
        if flags & 4:
            raise ValueError('Sparse Godot bundles require their base-pack recipe')
        if version >= 3 or version == 2 and flags & 2:
            base += start
        if version >= 3:
            directory = integer(stream, 8) + start
            if not start < directory < size:
                raise ValueError('Godot directory is outside its pack')
            stream.seek(directory)
        else:
            exact(stream, 64)
        count = integer(stream)
        if count > size // 36:
            raise ValueError('Invalid Godot PCK entry count')
        entries, removed, seen = [], [], set()
        for _ in range(count):
            length = integer(stream)
            if length == 0 or length > 65536:
                raise ValueError('Invalid Godot resource path')
            raw = exact(stream, length).rstrip(b'\0')
            name = raw.decode('utf-8')
            if name.startswith('res://'):
                name = name[6:]
            name = validate_path(name)
            if name.casefold() in seen:
                raise ValueError('Duplicate Godot resource path: ' + name)
            seen.add(name.casefold())
            offset_field = stream.tell() - start
            offset, length = struct.unpack('<QQ', exact(stream, 16))
            md5 = exact(stream, 16).hex()
            entry_flags = integer(stream) if version >= 2 else 0
            if entry_flags & ~2:
                raise ValueError('Encrypted or delta Godot resource requires a specific recipe: ' + name)
            if entry_flags & 2:
                removed.append(name)
                continue
            offset += base
            if offset < start or offset + length > size:
                raise ValueError('Godot resource is outside its pack: ' + name)
            entries.append({'file': name, 'offset': offset, 'bytes': length, 'md5': md5, 'offsetField': offset_field})
        files = {entry['file'].casefold() for entry in entries}
        if any(parent.as_posix().casefold() in files for entry in entries
               for parent in Path(entry['file']).parents if str(parent) != '.'):
            raise ValueError('Godot file/directory collision')
        return {'format': version, 'version': [major, minor, patch], 'offset': start, 'entries': entries,
                'removed': removed}


def embed_pack(runtime, pack, output):
    """Attach a standalone pack and update the executable's public PCK metadata."""
    index = pack_index(pack)
    if index['offset']:
        raise ValueError('Embedding requires a standalone PCK')
    with runtime.open('rb') as source:
        previous = pack_start(source)
        end = previous if previous is not None else runtime.stat().st_size
        source.seek(0)
        with output.open('xb') as target:
            remaining = end
            while remaining:
                data = exact(source, min(remaining, 1024 * 1024))
                target.write(data)
                remaining -= len(data)
            target.write(bytes(-end % 8))
            start = target.tell()
            with pack.open('rb') as resource:
                shutil.copyfileobj(resource, target, 1024 * 1024)
            size = target.tell() - start
            target.write(struct.pack('<Q4s', size, MAGIC))
    with output.open('r+b') as target:
        if index['format'] == 2:
            target.seek(start + 20)
            flags = integer(target)
            target.seek(start + 20)
            target.write(struct.pack('<I', flags | 2))
        elif index['format'] < 2:
            for entry in index['entries']:
                target.seek(start + entry['offsetField'])
                target.write(struct.pack('<Q', start + entry['offset']))
        target.seek(0)
        if target.read(2) != b'MZ':
            raise ValueError('Godot Windows output requires a PE runtime')
        target.seek(60)
        pe = integer(target)
        target.seek(pe)
        if exact(target, 4) != b'PE\0\0':
            raise ValueError('Invalid Godot Windows runtime')
        target.seek(pe + 6)
        sections = integer(target, 2)
        target.seek(pe + 20)
        optional_size = integer(target, 2)
        optional = pe + 24
        target.seek(optional)
        kind = integer(target, 2)
        # The original Authenticode signature no longer covers a modified resource pack.
        certificate = optional + (112 if kind == 0x20b else 96) + 8 * 4
        target.seek(certificate)
        target.write(bytes(8))
        for entry in range(sections):
            section = optional + optional_size + 40 * entry
            target.seek(section)
            if exact(target, 8).rstrip(b'\0') == b'pck':
                target.seek(section + 8)
                target.write(struct.pack('<I', 8))
                target.seek(section + 16)
                target.write(struct.pack('<II', size + 12, start))
                break
    return pack_index(output)


def probe(game):
    candidates = []
    for path in sorted(game.glob('*.pck')):
        try:
            index = pack_index(path)
            candidates.append((path, index))
        except ValueError:
            continue
    if not any(any(entry['file'] in ('project.binary', 'project.godot', 'engine.cfb', 'engine.cfg')
                   for entry in index['entries']) for _, index in candidates):
        for path in sorted(game.glob('*.exe')):
            try:
                index = pack_index(path)
                candidates.append((path, index))
            except ValueError:
                continue
    if candidates:
        main = [(path, index) for path, index in candidates
                if any(entry['file'] in ('project.binary', 'project.godot', 'engine.cfb', 'engine.cfg') for entry in index['entries'])]
        if len(main) != 1:
            return {'engine': 'Godot', 'root': '.', 'support': 'godot_pack_selection_required'}
        path, index = main[0]
        return {'engine': 'Godot', 'root': '.', 'support': READY if executable() else 'godot_codec_required',
                'archives': [path.name], 'packed': True, 'archiveFormat': 'godot',
                'additionalArchives': [other.name for other in sorted(game.glob('*.pck')) if other != path],
                'embedded': path.suffix.lower() == '.exe', 'version': '.'.join(map(str, index['version']))}
    if (game / 'project.godot').is_file() or (game / 'engine.cfg').is_file():
        return {'engine': 'Godot', 'root': '.', 'support': READY if executable() else 'godot_codec_required',
                'packed': False, 'archives': [], 'archiveFormat': 'godot'}
    if any(game.glob('*.pck')):
        return {'engine': 'Godot', 'root': '.', 'support': 'godot_invalid_or_encrypted_pack'}
    return None


def unpack(path, output, helpers, *, names=None):
    index = pack_index(path, helpers.safe_member)
    requested = None if names is None else set(names)
    if requested is not None and requested - {entry['file'] for entry in index['entries']}:
        raise ValueError('Requested Godot member is missing')
    output.mkdir(parents=True)
    with path.open('rb') as stream:
        for entry in index['entries']:
            if requested is not None and entry['file'] not in requested:
                continue
            unpack_entry(stream, entry, destination(output, entry['file']))
    return index


def unpack_entry(stream, entry, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    stream.seek(entry['offset'])
    remaining, md5 = entry['bytes'], hashlib.md5()
    with target.open('xb') as dest:
        while remaining:
            data = exact(stream, min(remaining, 1024 * 1024))
            remaining -= len(data)
            md5.update(data)
            dest.write(data)
    if md5.hexdigest() != entry['md5']:
        raise ValueError('Godot resource checksum mismatch: ' + entry['file'])


def legacy_remaps(pack, index, source):
    """Godot 2 stores export aliases in StringArray project settings."""
    entry = next((entry for entry in index.get('entries', []) if entry['file'] == 'engine.cfb'), None)
    if pack and entry:
        with pack.open('rb') as stream:
            stream.seek(entry['offset'])
            raw = exact(stream, entry['bytes'])
        if hashlib.md5(raw).hexdigest() != entry['md5']:
            raise ValueError('Godot 2 configuration checksum mismatch')
    elif (source / 'engine.cfb').is_file():
        raw = (source / 'engine.cfb').read_bytes()
    else:
        text = (source / 'engine.cfg').read_text(encoding='utf-8-sig')
        section, values = '', {}
        for line in text.splitlines():
            if line.startswith('['):
                section = line.strip('[] ')
            if section == 'remap' and '=' in line:
                key, value = line.split('=', 1)
                parsed = ast.literal_eval(value.strip())
                if isinstance(parsed, list) and all(isinstance(item, str) for item in parsed):
                    values[key.strip()] = parsed
        return values
    stream = io.BytesIO(raw)
    if exact(stream, 4) != b'ECFG':
        raise ValueError('Invalid Godot 2 project settings')
    values = {}
    for _ in range(integer(stream)):
        key = exact(stream, integer(stream)).decode('utf-8')
        value = exact(stream, integer(stream))
        if not key.startswith('remap/'):
            continue
        array = io.BytesIO(value)
        if integer(array) != 25:
            raise ValueError('Godot 2 export remap requires a StringArray')
        items = []
        for _ in range(integer(array)):
            length = integer(array)
            items.append(exact(array, length).rstrip(b'\0').decode('utf-8'))
            exact(array, -length % 4)
        if len(items) % 2:
            raise ValueError('Godot 2 export remap has an unpaired path')
        values[key[6:]] = items
    return values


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


def chapter_loads(text, *, nested=False, root_names=False):
    literals, code = script_literals(text)
    at = {start: value for start, _, value in literals}
    if nested:
        if re.search(r'\b(?:var|const|class|func)\s+(?:OS|ProjectSettings)\b', code):
            return
        # Only a directly reached load in a mounted startup callback can select a nested physical pack.
        code = ''.join(char if char in '\r\n' else masked for char, masked in zip(text, code))
        callback, indent = False, ''
        for line in re.finditer(r'[^\n]+', code):
            value = line[0].strip()
            if not value:
                continue
            prefix = line[0][:len(line[0]) - len(line[0].lstrip())]
            if not prefix:
                callback = bool(re.fullmatch(r'func\s+(?:_init|_enter_tree|_ready)\s*\(\s*\)\s*(?:->\s*void\s*)?:', value))
                indent = ''
                continue
            if not callback:
                continue
            if not indent:
                indent = prefix
            if indent != prefix:
                continue
            if re.match(r'return\b', value):
                callback = False
                continue
            match = CHAPTER_CALL.search(line[0])
            if not match or not match['join']:
                continue
            before, after = line[0][:match.start()].strip(), line[0][match.end():].strip()
            if not ((not before and not after) or (after == ':' and re.fullmatch(r'if(?:\s+not|\s*!)?', before))):
                continue
            value = at[line.start() + match.start('name')].removeprefix('./')
            name = nested_pack_name(value)
            if root_names and not name and re.fullmatch(r'[^/\\:\x00]+[.]pck', value, re.I):
                name = value
            if name:
                yield name
        return
    for match in CHAPTER_CALL.finditer(code):
        name = at[match.start('name')].removeprefix('./')
        if '/' not in name and '\\' not in name:
            yield name


def chapter_scene_target(raw, helpers):
    if len(raw) > 65536:
        raise ValueError('Oversized scene remap')
    lines = [line.strip() for line in raw.decode('utf-8-sig').splitlines()
             if line.strip() and not line.lstrip().startswith((';', '#'))]
    if not lines or lines[0] != '[remap]':
        raise ValueError('Missing scene remap section')
    fields = {}
    for line in lines[1:]:
        field = re.fullmatch(r'(path|type|uid)\s*=\s*"([^"\\]+)"', line)
        if not field or field[1] in fields:
            raise ValueError('Scene remap needs a single unconditional target')
        fields[field[1]] = field[2]
    target = fields.get('path', '')
    if not target.startswith('res://') or not target.endswith('.scn'):
        raise ValueError('Scene remap does not target a binary scene')
    return helpers.safe_member(target[6:])


def recover_chapter_scenes(pack, source, index, eligible, unresolved, helpers):
    """Recover only same-pack remap/binary pairs. Keep every other exported asset out of the recovery job."""
    entries = {row['file']: row for row in index['entries']}
    remaps = [name for name in unresolved if name.endswith('.tscn.remap') and entries[name]['bytes'] <= 65536
              and eligible(name) and eligible(name.removesuffix('.remap'))]
    if not remaps or index['version'][0] != 4:
        return {}
    with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
        root = Path(scratch)
        view, recovered = root / 'input', root / 'recovered'
        unpack(pack, view, helpers, names=remaps)
        scene_targets = {}
        for remap in remaps:
            try:
                target = chapter_scene_target((view / remap).read_bytes(), helpers)
            except ValueError:
                (view / remap).unlink()
                continue
            if target not in entries or target not in unresolved or not eligible(target, internal=True):
                (view / remap).unlink()
                continue
            scene_targets[remap] = target
        if not scene_targets:
            return {}
        binaries = root / 'binaries'
        unpack(pack, binaries, helpers, names=set(scene_targets.values()))
        for target in set(scene_targets.values()):
            output = view / target
            output.parent.mkdir(parents=True, exist_ok=True)
            (binaries / target).rename(output)
        detail = run(executable(helpers.ROOT), ['--recover=' + str(view), '--output=' + str(recovered)])
        if re.search(r'(?:Failed conversions|Not converted|Lossy):\s+[1-9]', detail):
            raise ValueError('Unverified scene conversion')
        outputs = dict(helpers.files_in(recovered))
        result = {}
        for remap, target in scene_targets.items():
            logical = remap.removesuffix('.remap')
            converted = outputs.get(logical)
            if not converted:
                continue
            text, _, _ = formats.decode_source(converted.read_bytes())
            if not re.match(r'^\[gd_scene[\s\]]', text):
                continue
            result[logical] = {'target': target, 'remapSha256': helpers.digest_file(view / remap),
                               'targetSha256': helpers.digest_file(view / target),
                               'sourceSha256': helpers.digest_file(converted)}
        for logical in result:
            path = source / logical
            path.parent.mkdir(parents=True, exist_ok=True)
            outputs[logical].rename(path)
        return result


def chapter_sources(game, source, main, archives, helpers, *, game_files=(), direct_members=None, csv_sources=None):
    """Mount directly readable, unambiguous chapter members at their original res:// paths."""
    occupied, directories = {}, {}

    def register(name):
        key = name.casefold()
        keys = [key, key.rsplit('.', 1)[0]] if key.endswith(('.remap', '.import')) else [key]
        for resource in keys:
            occupied[resource] = occupied.get(resource, 0) + 1
        for parent in Path(name).parents:
            spelling = parent.as_posix()
            folded = spelling.casefold()
            if directories.setdefault(folded, spelling) != spelling:
                directories[folded] = None

    # Validate the recovered filesystem even for games that have no external chapters.
    direct_members = direct_members or {}
    archives = sorted(set(archives) | direct_members.keys())
    loads, nested_scripts, scripts, button_packs = set(direct_members), {}, {}, {}
    button_candidates = False
    csv_scripts, csv_loaders, csv_confirmed = {}, set(), set()
    check_csv_mounts = bool(csv_sources and csv_sources.archives - {csv_sources.main})
    # The game fingerprint already contains physical paths. Only inspect packs named by the recovered script.
    nested_packs = {rel for rel in game_files if '/' in rel and rel.lower().endswith('.pck')
                    and not helpers.excluded(rel)} if main.get('entries') and main['version'][0] == 4 else set()
    source_paths = dict(helpers.files_in(source))
    for rel, path in source_paths.items():
        if archives or nested_packs or check_csv_mounts:
            register(rel)
            if path.suffix.lower() == '.gd' and not rel.startswith('.') and not helpers.excluded(rel):
                script = formats.decode_source(path.read_bytes())[0]
                if archives:
                    loads.update(chapter_loads(script))
                if check_csv_mounts:
                    scripts[rel] = script
                    if 'load_resource_pack' in script:
                        csv_loaders.add(rel)
                    names = set(chapter_loads(script, nested=True, root_names=True)) & (nested_packs | set(archives))
                    if names:
                        csv_scripts[rel] = names
                if nested_packs:
                    scripts[rel] = script
                    if 'load_resource_pack' in script and 'change_scene_to_file' in script:
                        button_candidates = True
                    names = set(chapter_loads(script, nested=True)) & nested_packs
                    if names:
                        nested_scripts[rel] = names
    if (nested_scripts or button_candidates or csv_loaders) and 'project.godot' in source_paths:
        documents = {rel: formats.decode_source(path.read_bytes())[0]
                     for rel, path in source_paths.items() if rel.endswith(('.tscn', '.gd.uid'))
                     and not rel.startswith('.') and not helpers.excluded(rel)}
        documents.update(scripts)
        trace = None
        if button_candidates:
            navigation = [(source_paths[file], file, text) for file, text in scripts.items() if 'change_scene_to_' in text]
            trace = godot_source_trace.analyze(navigation, script_literals, value_at, DISPLAY, DISPLAY_CALLS)
        mounted = translation_scenes(source_paths['project.godot'].read_text(encoding='utf-8-sig'),
                                     documents, trace, pack_requests=button_packs)[0]
        confirmed = {archive for script in mounted & nested_scripts.keys() for archive in nested_scripts[script]}
        button_packs = {archive: scenes for archive, scenes in button_packs.items()
                        if archive in nested_packs and archive not in confirmed}
        csv_confirmed = {archive for script in mounted & csv_scripts.keys() for archive in csv_scripts[script]}
        csv_confirmed.update(button_packs)
        for script in csv_loaders & mounted:
            csv_sources.mount_hints(scripts[script], script_literals, CHAPTER_CALL)
        confirmed.update(button_packs)
        archives = sorted(set(archives) | confirmed)
        loads.update(confirmed)
    if not archives:
        return {}, {}, [], [], {}
    for name in [row['file'] for row in main['entries']] + main['removed']:
        register(name)

    def eligible(name, internal=False, unmounted_copies=0):
        key = name.casefold()
        imported_dialogue = bool(IMPORTED_DIALOGUE_RESOURCE.match(name))
        hidden_target = (internal and key.startswith('.godot/exported/')) or imported_dialogue
        return ((not key.startswith('.') or hidden_target)
                and not helpers.excluded(name) and occupied[key] == 1 + unmounted_copies and key not in directories
                and all(parent.as_posix().casefold() not in occupied
                        and directories[parent.as_posix().casefold()] == parent.as_posix()
                        for parent in Path(name).parents))

    issues, indexes, members, remapped, catalogs = [], {}, {}, {}, {}
    plain_extensions = ('.tscn', '.tres', '.gd', '.json')
    unmounted_counts = {}

    def pending(archive, message, names=()):
        issues.append({'kind': 'godot_additional_packs', 'file': archive, 'message': message,
                       **({'memberCount': len(names), 'members': sorted(names)[:8]} if names else {})})

    for archive in archives:
        try:
            index = pack_index(game / archive, helpers.safe_member)
        except ValueError as error:
            pending(archive, '无法读取章节包目录：' + str(error))
            continue
        if csv_sources is not None:
            csv_sources.observe(archive, index)
        unmounted_godot3_pack = (direct_members and archive not in loads and main['version'][0] == index['version'][0] == 3
                                 and not index['offset'] and not index['removed'])
        for name in [row['file'] for row in index['entries']] + index['removed']:
            register(name)
            if unmounted_godot3_pack and name.lower().endswith(plain_extensions):
                unmounted_counts[name] = 1 + unmounted_counts.get(name, 0)
        if archive not in loads:
            pending(archive, '未能从主包脚本确认这个附加包的加载路径，需要核对后再接入。')
        elif index['offset'] or index['removed'] or index['version'][0] != main['version'][0]:
            pending(archive, '章节包的位置、删除操作或引擎版本需要单独核对。')
        else:
            indexes[archive] = index

    for archive, index in indexes.items():
        if archive in button_packs:
            paths = {entry['file'] for entry in index['entries']}
            if not any((scene in paths or scene + '.remap' in paths) and eligible(scene)
                       for scene in button_packs[archive]):
                pending(archive, '按钮指定的场景未能唯一定位到这个章节包。', button_packs[archive])
                continue
        if csv_sources and archive in csv_confirmed:
            csv_sources.mounted.add(archive)
        selected, unresolved = [], []
        for entry in index['entries']:
            name = entry['file']
            extension = Path(name).suffix.lower()
            if name in direct_members.get(archive, ()):
                continue
            if helpers.excluded(name) or extension in ('.wav', '.ogg', '.mp3', '.flac', '.ttf', '.otf',
                                                       '.woff', '.woff2', '.gdshader', '.shader', '.glsl', '.uid'):
                continue
            if index['version'][0] == 4 and extension in ('.mo', '.po', '.translation') and eligible(name):
                # The scene that registers the language table may itself live in this chapter.
                catalogs[name] = (archive, entry)
            # An edit to an ordinary member stays in its proven physical chapter. An
            # unmounted namesake still needs investigation but does not own that edit.
            elif extension in plain_extensions and eligible(
                    name, unmounted_copies=unmounted_counts.get(name, 0) if archive in direct_members else 0):
                selected.append(name)
            else:
                unresolved.append(name)
        if selected:
            with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
                stage = Path(scratch) / 'members'
                try:
                    unpack(game / archive, stage, helpers, names=selected)
                except ValueError as error:
                    pending(archive, '章节资源校验失败：' + str(error), selected + unresolved)
                    continue
                accepted = []
                for name in selected:
                    staged = stage / name
                    try:
                        formats.decode_source(staged.read_bytes())
                    except UnicodeError:
                        unresolved.append(name)
                        continue
                    target = source / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    staged.rename(target)
                    accepted.append(name)
                if accepted:
                    members[archive] = sorted(accepted)
        reason = '这些成员的格式、编码或装载归属需要单独核对，尚未接入自动提取。'
        unresolved = set(unresolved)
        try:
            scenes = recover_chapter_scenes(game / archive, source, index, eligible, unresolved, helpers)
        except (ValueError, subprocess.TimeoutExpired):
            scenes = {}
            reason = '编译场景未能通过还原与校验，剩余成员需要技术核对。'
        if scenes:
            remapped[archive] = scenes
            members[archive] = sorted([*members.get(archive, []), *scenes])
            for name, scene in scenes.items():
                unresolved.discard(name + '.remap')
                unresolved.discard(scene['target'])
        if unresolved:
            pending(archive, reason, unresolved)
            if csv_sources and archive in csv_sources.mounted:
                csv_sources.chapter_reviews.append((issues[-1], unresolved))
    return members, remapped, issues, archives, catalogs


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


def display_value(value):
    return (isinstance(value, str) and bool(value.strip())
            and not re.match(r'^(?:res|user)://|^[a-z]+://|^#[0-9a-fA-F]{3,8}$', value)
            and not re.fullmatch(r'[\w./\\-]+\.(?:png|jpe?g|webp|svg|ogg|wav|mp3|ttf|otf|gd|tscn|tres|cfg)', value, re.I))


def prose_value(value):
    return display_value(value) and (bool(re.search(r'[^\x00-\x7f]', value))
                                     or bool(re.search(r'\b[A-Za-z]+\s+[A-Za-z]+\b', value)))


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


def message_catalog(source, collector, messages, current=None):
    if not messages:
        return
    path = source / '.pinhao/messages.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    lines, targets, cursor = ['[\n'], [], 2
    for index, ((key, context, plural), locations) in enumerate(sorted(messages.items(), key=lambda item: str(item[0]))):
        initial = (current or {}).get(key, key)
        fields = [('source', key), ('context', context), ('translation', initial)]
        if plural is not None:
            fields.extend((('pluralSource', plural), ('plural', plural)))
        prefix = '  {'
        line = prefix
        for field, value in fields:
            if line != prefix:
                line += ', '
            line += json.dumps(field) + ': '
            start = cursor + len(line)
            literal = json.dumps(value, ensure_ascii=False)
            line += literal
            if field in ('translation', 'plural'):
                targets.append((start, start + len(literal), value, field, locations, context))
        line += '}' + (',' if index + 1 < len(messages) else '') + '\n'
        lines.append(line)
        cursor += len(line)
    lines.append(']\n')
    path.write_bytes(''.join(lines).encode('utf-8'))
    file, _ = collector.document(path)
    for start, end, value, field, locations, context in targets:
        collector.add(file, formats.span(start, end, 'quoted'), value, 'translation_message',
                      {'locations': locations, 'message_context': context, 'plural': field == 'plural'}, 'renpy')


def translation_tables(source, messages, collector, native_messages=(), compiled_csv=(), *, excluded=None):
    values = {}
    for path in sorted(source.rglob('*.csv')):
        rel = path.relative_to(source).as_posix()
        if (rel in compiled_csv or excluded and excluded(rel)
                or rel.startswith(('.godot/', '.import/', '.autoconverted/'))):
            continue
        try:
            with path.open(encoding='utf-8-sig', newline='') as stream:
                rows = list(csv.reader(stream))
        except (OSError, UnicodeError, csv.Error):
            continue
        if not rows or len(rows[0]) < 2 or not all(re.fullmatch(r'[a-z]{2,3}(?:[_-][A-Za-z0-9]+)*', locale) for locale in rows[0][1:]):
            continue
        locales = rows[0]
        preferred = next((index for locale in ('zh_CN', 'zh_Hans', 'zh', 'en', 'en_US', 'ja', 'ja_JP')
                          for index, actual in enumerate(locales[1:], 1) if actual.replace('-', '_') == locale), 1)
        for number, row in enumerate(rows[1:], 2):
            if len(row) != len(locales) or not row[0] or not row[preferred].strip():
                continue
            key, current = row[0], row[preferred]
            if (key, '') in native_messages or godot_spreadsheet.GENERATED_KEY.fullmatch(key):
                continue
            if key in values and values[key] != current:
                raise ValueError('Conflicting Godot translation key requires its locale priority recipe: ' + key)
            values[key] = current
            messages.setdefault((key, '', None), []).append({'file': rel, 'line': number, 'locale': locales[preferred]})
    return values


def convert_image(exe, source, target, major, temp):
    script = temp / 'pinhao-texture.gd'
    if not script.is_file():
        shutil.copyfile(Path(__file__).parent / 'templates/godot_texture.gd.txt', script)
    target.parent.mkdir(parents=True, exist_ok=True)
    run(exe, ['--script', str(script), '--', str(source), str(target), str(major)])
    if not target.is_file() or not target.read_bytes().startswith(b'[gd_resource type="ImageTexture"'):
        raise ValueError('Godot image conversion did not produce an ImageTexture')


def is_managed(path):
    try:
        with path.open('rb') as stream:
            if exact(stream, 2) != b'MZ':
                return False
            stream.seek(60)
            pe = integer(stream)
            stream.seek(pe)
            if exact(stream, 4) != b'PE\0\0':
                return False
            stream.seek(pe + 24)
            kind = integer(stream, 2)
            if kind not in (0x10b, 0x20b):
                return False
            stream.seek(pe + 24 + (112 if kind == 0x20b else 96) + 14 * 8)
            return integer(stream) != 0 and integer(stream) != 0
    except (ValueError, OSError):
        return False


def extract(game, work, info, helpers, args):
    attempt = NativeAttempt(work, 'Godot', helpers, {'name': 'GDRETools', 'expectedVersion': '2.7.4'})
    try:
        result = _extract(game, work, info, helpers, args, attempt)
        partial = any(row.get('category') == 'extraction-failure'
                      or row.get('kind') in ('godot_recovery_partial', 'godot_additional_packs')
                      for row in result['reviewItems'])
        return {**result, 'nativeAttempt': attempt.finish('partial' if partial else 'complete')}
    except Exception as error:
        attempt.fail(error, 'recover')
        raise


def _extract(game, work, info, helpers, args, attempt):
    exe = executable(helpers.ROOT)
    if not exe:
        raise helpers.WorkerError('CODEC_MISSING', 'GDRETools is required for Godot resources')
    source = helpers.fresh(work.parent / (work.name + '-native-source'), (game, work))
    source_files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(game) if not helpers.excluded(rel)}
    attempt.document['inputs'] = source_files
    attempt.save()
    pack = game / info['archives'][0] if info.get('packed') else None
    if pack:
        index = pack_index(pack, helpers.safe_member)
        for entry in index['entries']:
            attempt.resource(entry['file'], file=entry['file'], archive=info['archives'][0],
                             phase='recover', status='unexamined')
        try:
            detail = run(exe, ['--recover=' + str(pack), '--output=' + str(source)], attempt=attempt)
        finally:
            log = source / 'gdre_export.log'
            if log.is_file():
                attempt.log('gdre_export.log', helpers.clean_path(log).read_bytes())
            attempt.recovered_files(source)
        for entry in index['entries']:
            rel = entry['file']
            aliases = [rel]
            if Path(rel).suffix.lower() in ('.gdc', '.gde'):
                aliases.append(str(Path(rel).with_suffix('.gd')).replace('\\', '/'))
            elif Path(rel).suffix.lower() in ('.scn', '.res'):
                aliases.append(str(Path(rel).with_suffix('.tscn' if rel.endswith('.scn') else '.tres')).replace('\\', '/'))
            recovered = next((name for name in aliases if (source / name).is_file()), None)
            attempt.resource(rel, status='extracted_unverified' if recovered else 'not_recovered',
                             recoveredFile=recovered, originalPreserved=True)
        configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
        if not configuration.is_file():
            raise helpers.WorkerError('GODOT_RECOVERY_FAILED', 'Godot project configuration was not recovered')
        (source / 'gdre_export.log').unlink(missing_ok=True)
    else:
        shutil.copytree(game, source)
        legacy = not (source / 'project.godot').is_file()
        config = (source / ('engine.cfg' if legacy else 'project.godot')).read_text(encoding='utf-8-sig')
        feature = re.search(r'config/features\s*=\s*(?:PackedStringArray|PoolStringArray)\("(\d+)\.(\d+)', config)
        major, minor = map(int, feature.groups()) if feature else (2, 1) if legacy else (4, 0) if 'config_version=5' in config else (3, 0)
        index = {'format': 2 if major == 4 else 1 if major == 3 else 0, 'version': [major, minor, 0]}
        detail = ''
    collector = formats.Collector(source, 'Godot', 'spans', int(args.get('batchSize', 120)))
    configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
    config_file, config_text = collector.document(configuration)
    configuration_entries(config_text, collector, config_file)
    direct_scenes = godot_direct_scene.recover_main(
        pack, index, source, config_text, collector, helpers, exe, run, unpack_entry,
        additional_archives=(rel for rel in source_files if rel.lower().endswith('.pck')
                             and rel not in info.get('archives', ())),
        read_index=pack_index, script_literals=script_literals)
    scene_by_editable = {scene['editable']: scene for scene in direct_scenes}
    direct_members = {}
    for scene in direct_scenes:
        if scene['archive'] not in info['archives']:
            direct_members.setdefault(scene['archive'], set()).add(scene['original'])
    csv_sources = godot_csv_sources.TableSources(
        game, source, pack, index, helpers, source_files, pack_index) if index['version'][0] == 4 else None
    chapters, chapter_remaps, chapter_issues, chapter_archives, chapter_catalogs = chapter_sources(
        game, source, index, info.get('additionalArchives', []), helpers,
        game_files=source_files, direct_members=direct_members, csv_sources=csv_sources)
    chapter_by_member = {name: archive for archive, names in chapters.items() for name in names}
    messages, documents, candidates = {}, [], []
    dialogue_resources = set()
    for path in sorted(source.rglob('*')):
        if not path.is_file():
            continue
        rel = path.relative_to(source).as_posix()
        if not native_text_document(rel) or helpers.excluded(rel):
            continue
        declared = False
        if rel.startswith('.godot/'):
            try:
                preview = formats.decode_source(path.read_bytes())[0]
            except UnicodeError:
                continue
            if not dialogue_resource_candidate(preview):
                continue
            declared = True
        file, text = collector.document(path)
        documents.append((path, file, text))
        if path.suffix.lower() == '.tres' and (declared or dialogue_resource_candidate(text)):
            dialogue_resources.add(rel)
    wrappers = display_wrappers([text for path, _, text in documents if path.suffix.lower() == '.gd'])
    provenance = godot_source_trace.analyze(documents, script_literals, value_at, DISPLAY, DISPLAY_CALLS)
    canvas_sites = {}
    if index['version'][0] == 4:
        translation_calls = any(godot_gettext.TRANSLATION_CALL.search(code) for _, code in provenance.lexed.values())
        chapter_reads = any(re.search(r'\.\s*get_csv_line\s*\(', code) for _, code in provenance.lexed.values())
        canvas_calls = any(godot_canvas_text.DRAW_METHOD.search(code) for _, code in provenance.lexed.values())
        if translation_calls or chapter_reads or canvas_calls:
            bindings = dict(provenance.documents)
            for file in provenance.lexed:
                uid_file = helpers.clean_path(source / (file + '.uid'))
                if uid_file.is_file() and uid_file.stat().st_size <= 128:
                    bindings[file + '.uid'] = uid_file.read_bytes().decode('ascii', errors='replace')
            scene_nodes = {} if canvas_calls else None
            startup, main, scenes, edges = translation_scenes(config_text, bindings, provenance, collector.review,
                                                              chapter_owners=chapter_by_member, scene_nodes=scene_nodes)
            if canvas_calls:
                canvas_sites = godot_canvas_text.sites(scene_nodes, provenance.lexed, call_arguments)
    for path, file, text in documents:
        if path.suffix.lower() == '.gd':
            candidates.extend(script_entries(text, collector, file, messages, wrappers, provenance, canvas_sites.get(file)))
        elif path.suffix.lower() == '.json':
            try:
                candidates.extend(json_display_entries(text, collector, file, provenance))
            except (ValueError, RecursionError) as error:
                collector.review.append({'file': file, 'kind': 'godot_json_resource', 'message': str(error)[:300]})
        elif path.suffix.lower() == '.tres' and file in dialogue_resources:
            try:
                dialogue_resource_entries(text, collector, file)
            except ValueError as error:
                collector.review.append({'file': file, 'kind': 'godot_dialogue_resource',
                                         'category': 'extraction-failure',
                                         'message': 'DialogueResource 结构无法安全解析，已保留原数据：' + str(error)[:240]})
        elif file.startswith('.godot/'):
            # Import-cache members that are not DialogueResource stay in their original bytes.
            continue
        else:
            scene_entries(text, collector, file, index['version'][0])
    remove_instanced_button_proofs(documents, collector.units.values())
    native_messages, fallback_locales = set(), set()
    compiled_csv = set()
    if index['version'][0] == 4:
        compiled_csv, recovered_keys = godot_spreadsheet.spreadsheet_sources(source, helpers)
        def read_table(rel):
            return csv_sources.read(rel, compiled_csv, chapters, chapter_by_member)
        if canvas_sites:
            godot_canvas_lines.record(candidates, provenance, scene_nodes, collector, read_table)
        identities = {(key, '') for key in recovered_keys} | {identity[:2] for identity in messages}
        def prepare_catalog(rel):
            if rel not in chapter_catalogs:
                return
            archive, entry = chapter_catalogs[rel]
            with tempfile.TemporaryDirectory(dir=source.parent) as scratch:
                verified = Path(scratch) / 'catalog'
                with destination(game, archive).open('rb') as stream:
                    unpack_entry(stream, entry, verified)
                target = destination(source, rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                verified.rename(target)
            chapters.setdefault(archive, []).append(rel)
            chapter_by_member[rel] = archive

        if chapter_reads:
            import godot_csv_readers
            mounted = startup.union(*scenes.values())
            readers = godot_csv_readers.contracts(provenance, mounted)
            csv_sources.prepare(reader['relativePath'] for reader in readers if reader['displayQualified'])
            found = godot_csv_chapters.collect(collector, readers, read_table)
            csv_sources.resolve_reviews(found, chapter_by_member, chapter_issues)
            candidates = [item for item in candidates if not
                          (item['kind'] == 'godot_missing_resource' and item.get('resource') in found)]
        if translation_calls:
            native_messages, fallback_locales = godot_gettext.collect_scenes(
                config_text, collector, helpers, provenance.lexed, provenance.documents, startup, main, scenes, edges,
                messages, prepare_catalog=prepare_catalog, identities=identities)
        else:
            native_messages = godot_gettext.collect(config_text, collector, helpers,
                                                    prepare_catalog=prepare_catalog, identities=identities)
    current = translation_tables(source, messages, collector, native_messages, compiled_csv, excluded=helpers.excluded)
    # A generated Translation would mask the native resource's locale, context and plural selectors.
    messages = {k: locations for k, locations in messages.items() if k[:2] not in native_messages}
    message_catalog(source, collector, messages, current)
    recovery_summary = {name: int(match[1]) for name, pattern in (
        ('failedConversions', r'Failed conversions:\s+(\d+)'),
        ('scriptsNotDecompiled', r'Scripts not decompiled:\s+(\d+)'))
        if (match := re.search(pattern, detail))}
    attempt.document['recoverySummaryCounts'] = recovery_summary
    attempt.save()
    if re.search(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail):
        collector.review.append({'kind': 'godot_recovery_partial', 'message': 'Some compiled resources need a recovery recipe',
                                 'diagnosticArtifactId': attempt.id})
    managed = [rel for rel, path in helpers.files_in(game)
               if path.suffix.lower() in ('.cs', '.csproj') or path.suffix.lower() == '.dll' and is_managed(path)]
    if managed:
        collector.review.append({'kind': 'godot_managed_code', 'files': managed,
                                 'message': 'Scene and translation resources are writable; managed-only literals retain their assembly'})
    collector.review.extend(chapter_issues)
    for item in collector.review:
        member = item.get('file')
        if member in chapter_catalogs and item.get('kind') in (
                'godot_mo_unresolved', 'godot_po_unresolved', 'godot_compiled_translation_unresolved'):
            # Give the investigation the original physical PCK, even if recovery produced no usable file.
            item.update(file=chapter_catalogs[member][0], members=[member], memberCount=1,
                        reasonKind=item['kind'], kind='godot_additional_packs',
                        message='章节语言表需要核对：' + str(item.get('detail', member)))
    for unit in collector.units.values():
        if unit['file'] in chapter_by_member:
            for context in unit['contexts']:
                context['carrier'] = chapter_by_member[unit['file']]
        elif unit['file'] in scene_by_editable:
            scene = scene_by_editable[unit['file']]
            for context in unit['contexts']:
                context.update(carrier=scene['archive'], member=scene['original'])
    main_scene_remaps = source_context.pack_scene_origins(
        pack, index.get('entries', ()), lambda raw: chapter_scene_target(raw, helpers))
    source_context.bind_origins(collector.units.values(), source_files, pack.name if pack else None,
                                attempt.resources.values(), chapter_by_member, scene_by_editable,
                                main_scene_remaps, chapter_remaps)
    report = collector.finish(work, allow_empty=args.get('allowEmpty') is True)
    manifest, sheets = core.load_work(work)
    fingerprint = core.sha(core.serialized(source_files))
    configuration = source / ('engine.cfg' if index['version'][0] == 2 else 'project.godot')
    remaps = legacy_remaps(pack, index, source) if index['version'][0] == 2 else {}
    helpers.json_write(work / 'technical/product-source.json', {
        'schema': 'pinhao-native-source-v1', 'engine': 'Godot', 'root': '.',
        'sourceFiles': source_files, 'sourceFingerprint': fingerprint, 'packed': bool(pack),
        'nativeSource': str(source), 'archives': info.get('archives', []),
        'godot': {'format': index['format'], 'version': index['version'],
                  'configuration': configuration.name,
                  'additionalArchives': chapter_archives,
                  'chapterPacks': chapters,
                  'chapterRemaps': chapter_remaps,
                  'directScenes': direct_scenes,
                  'legacyRemaps': remaps,
                  'embedded': bool(info.get('embedded')), 'configurationSha256': helpers.digest_file(configuration),
                  'messageCatalog': '.pinhao/messages.json' if messages else None,
                  'hasNativeMessages': bool(native_messages) or
                                       any(meta.get('format') in ('godot_optimized', 'godot_translation')
                                           for meta in collector.meta.values()),
                  'fallbackLocales': sorted(fallback_locales),
                  'recoverySummaryCounts': recovery_summary,
                  'recoveryWarnings': len(re.findall(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail))}})
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file']}
            for sheet in sheets.values() for row in sheet['units']]
    original_paths = {entry['file'] for entry in index.get('entries', [])}
    aliases = {path[6:] for items in remaps.values() for path in items[::2] if path.startswith('res://')}
    images = [{'file': rel, 'kind': 'image_candidate', 'writable': False}
              for rel, path in helpers.files_in(source) if path.suffix.lower() in ('.png', '.jpg', '.jpeg', '.webp')
              and not rel.startswith(('.godot/', '.import/', '.autoconverted/')) and not helpers.excluded(rel)
              and (not pack or rel in original_paths or rel + '.import' in original_paths
                   or rel + '.remap' in original_paths or rel in aliases)]
    helpers.json_write(work / 'image-inventory.json', images)
    resources = []
    unresolved = [item for item in candidates
                  if item.get('classification', 'display_unresolved') in ('display_unresolved', 'adapter_required')]
    candidate_files = {item['file'] for item in unresolved}
    image_files = {item['file'] for item in images}
    direct_files = set(scene_by_editable) | {scene['original'] for scene in direct_scenes}
    for rel, path in helpers.files_in(source):
        if rel.startswith(('.import/', '.autoconverted/', '.pinhao/')) or helpers.excluded(rel):
            continue
        if rel.startswith('.godot/') and rel not in dialogue_resources:
            continue
        if rel in direct_files:
            continue
        units = collector.counts[rel]
        preserved = path.suffix.lower() in ('.wav', '.ogg', '.mp3', '.flac', '.ttf', '.otf', '.woff', '.woff2',
                                           '.gdshader', '.shader', '.glsl')
        if rel in dialogue_resources:
            status = ('display_candidates' if rel in candidate_files else
                      'extracted' if units else 'text_scanned')
        else:
            status = ('display_candidates' if rel in candidate_files else 'text_extracted' if units
                      else 'text_scanned' if rel in collector.files else 'image_candidate' if rel in image_files
                      else 'asset_preserved' if preserved else 'format_unclassified')
        resources.append({'file': rel, 'bytes': path.stat().st_size, 'status': status, 'units': units,
                          **({'dialogueResource': True} if rel in dialogue_resources else {}),
                          **({'archive': chapter_by_member[rel]} if rel in chapter_by_member else {})})
    for scene in direct_scenes:
        original, editable, archive = scene['original'], scene['editable'], scene['archive']
        units = collector.counts[editable]
        status = 'text_extracted' if units else 'text_scanned'
        key = original if archive in info['archives'] else archive + '::' + original
        attempt.resource(key, file=original, archive=archive, status=status, recoveredFile=editable, units=units)
        resources.append({'file': original, 'archive': archive, 'recoveredFile': editable,
                          'status': status, 'units': units, 'originalPreserved': True})
    recovered_paths = {row['file'] for row in resources}
    for member, (archive, entry) in chapter_catalogs.items():
        if member not in recovered_paths:
            resources.append({'file': member, 'archive': archive, 'bytes': entry['bytes'], 'units': 0,
                              'status': 'format_unclassified', 'originalPreserved': True})
    for entry in index.get('entries', []):
        if entry['file'] not in recovered_paths:
            record = attempt.resources[entry['file']]
            resources.append({'file': entry['file'], 'status': 'format_unclassified', 'units': 0,
                              'recoveryStatus': record['status'], 'recoveredFile': record.get('recoveredFile'),
                              'originalPreserved': True, 'diagnosticArtifactId': attempt.id})
    coverage = {'schema': 'pinhao-extraction-coverage-v1', 'engine': 'Godot',
                'resources': resources, 'units': len(rows), 'dynamicCandidates': len(candidates),
                'unresolvedCandidates': len(unresolved),
                'recoverySummaryCounts': recovery_summary,
                'structuralRecoveryWarnings': len(re.findall(r'Failed conversions:\s+[1-9]|Scripts not decompiled:\s+[1-9]', detail))}
    helpers.json_write(work / 'extraction-coverage.json', coverage)
    helpers.json_write(work / 'dynamic-candidates.json', candidates)
    return {**report, 'engine': 'Godot', 'workDir': str(work), 'workspaceDir': str(work),
            'manifestPath': str(work / 'manifest.json'), 'sourceFingerprint': fingerprint,
            'units': rows, 'reviewItems': collector.review, 'dynamicCandidates': candidates, 'images': images,
            'coverage': coverage,
            'capabilities': helpers.capabilities('Godot')}


def config_setting(text, section, key, value, first=False):
    header = re.search(r'^\[' + re.escape(section) + r'\]\s*$', text, re.M)
    line = key + '=' + value + '\n'
    if not header:
        return text.rstrip() + '\n\n[' + section + ']\n\n' + line
    end = re.search(r'^\[', text[header.end():], re.M)
    finish = header.end() + end.start() if end else len(text)
    body = text[header.end():finish]
    body = re.sub(r'^' + re.escape(key) + r'\s*=.*\n?', '', body, flags=re.M)
    body = '\n' + line + body.lstrip('\r\n') if first else body.rstrip() + '\n' + line + '\n'
    return text[:header.end()] + body + text[finish:]


def stage_fallback_messages(baseline, catalog, baseline_sha256=None):
    raw_baseline = baseline.read_bytes()
    if baseline_sha256 is not None and hashlib.sha256(raw_baseline).hexdigest() != baseline_sha256:
        raise ValueError('Godot message catalog baseline changed during assembly')
    original = {(r['source'], r['context'], r.get('pluralSource')): r for r in core.parse_json(raw_baseline)}
    raw = catalog.read_bytes()
    try:
        prepared = json.loads(raw)  # The verified adapter overlay may also be UTF-16.
    except UnicodeDecodeError:
        prepared = json.loads(raw.decode('cp932'))
    changed = []
    for row in prepared:
        key = row['source'], row['context'], row.get('pluralSource')
        before = original.get(key, {'translation': row['source'], 'plural': row.get('pluralSource')})
        fields = {field: row[field] for field in ('translation', 'plural')
                  if field in row and before.get(field) != row[field]}
        if fields:
            changed.append({field: row[field] for field in ('source', 'context', 'pluralSource')
                            if field in row} | fields)
    if changed:
        catalog.with_name('fallback-messages.json').write_text(json.dumps(changed, ensure_ascii=False), encoding='utf-8')
    return bool(changed)


def runtime_script(major, catalog, font_name, keep_locale=False, fallback_locales=()):
    script = ['extends Node', '', 'var chinese_font', '', 'func _enter_tree():']
    if major == 4 and fallback_locales and catalog:
        # Godot's base Translation drops context and plural forms. Empty virtual results
        # let the engine keep looking in the game's own translation resources.
        script[2:2] = [
            'class FallbackMessages extends Translation:',
            '\tvar singles: Dictionary', '\tvar plurals: Dictionary', '',
            '\tfunc _get_message(src_message: StringName, context: StringName) -> StringName:',
            '\t\tif locale != TranslationServer.get_locale():',
            '\t\t\treturn &""',
            '\t\treturn singles.get([String(src_message), String(context)], &"")', '',
            '\tfunc _get_plural_message(src_message: StringName, src_plural_message: StringName, n: int, context: StringName) -> StringName:',
            '\t\tif locale != TranslationServer.get_locale():',
            '\t\t\treturn &""',
            '\t\tvar row: Dictionary = plurals.get([String(src_message), String(src_plural_message), String(context)], {})',
            '\t\treturn row.get("translation" if n == 1 else "plural", &"")', '',
            'var fallback_resources: Array[Translation] = []', '',
            'func _exit_tree():', '\tfor resource in fallback_resources:',
            '\t\tTranslationServer.remove_translation(resource)', '']
        script.extend([
            '\tvar rows = JSON.parse_string(FileAccess.get_file_as_string("res://.pinhao/fallback-messages.json"))',
            '\tvar singles := {}', '\tvar plurals := {}',
            '\tfor row in rows:',
            '\t\tif row.has("pluralSource"):',
            '\t\t\tplurals[[row.source, row.pluralSource, row.context]] = row',
            '\t\telse:',
            '\t\t\tsingles[[row.source, row.context]] = row.translation',
            '\tfor language in ' + json.dumps(sorted({'zh_CN', *fallback_locales})) + ':',
            '\t\tvar translated := FallbackMessages.new()',
            '\t\ttranslated.locale = language',
            '\t\ttranslated.singles = singles', '\t\ttranslated.plurals = plurals',
            '\t\tfallback_resources.append(translated)',
            '\t\tTranslationServer.add_translation(translated)'])
    elif catalog:
        if major >= 4:
            script.extend(['\tvar rows = JSON.parse_string(FileAccess.get_file_as_string("res://.pinhao/messages.json"))'])
        elif major == 3:
            script.extend(['\tvar file = File.new()', '\tfile.open("res://.pinhao/messages.json", File.READ)',
                           '\tvar rows = JSON.parse(file.get_as_text()).result', '\tfile.close()'])
        else:
            script.extend(['\tvar file = File.new()', '\tfile.open("res://.pinhao/messages.json", File.READ)',
                           '\tvar rows = str2var(file.get_as_text())', '\tfile.close()'])
        locale = 'TranslationServer.get_locale()' if keep_locale else '"zh_CN"'
        script.extend(['\tvar translated = Translation.new()', '\ttranslated.set_locale(' + locale + ')', '\tfor row in rows:'])
        if major >= 4:
            script.extend(['\t\tif row.has("plural"):',
                           '\t\t\ttranslated.add_plural_message(row.source, PackedStringArray([row.translation, row.plural]), row.context)',
                           '\t\telse:', '\t\t\ttranslated.add_message(row.source, row.translation, row.context)'])
        else:
            script.append('\t\ttranslated.add_message(row.source, row.translation)')
        script.append('\tTranslationServer.add_translation(translated)')
        if not keep_locale:
            script.append('\tTranslationServer.set_locale("zh_CN")')
    if font_name:
        if major >= 4:
            script.extend(['\tchinese_font = FontFile.new()',
                           '\tchinese_font.data = FileAccess.get_file_as_bytes(' + json.dumps('res://.pinhao/' + font_name) + ')',
                           '\tThemeDB.fallback_font = chinese_font',
                           '\tget_tree().node_added.connect(_apply_font)'])
        else:
            script.extend(['\tvar data = DynamicFontData.new()',
                           '\tdata.set_font_path(' + json.dumps('res://.pinhao/' + font_name) + ')',
                           '\tchinese_font = DynamicFont.new()', '\tchinese_font.set_font_data(data)',
                           '\tchinese_font.set_size(20)',
                           '\tget_tree().connect("tree_changed", self, "_refresh_fonts")' if major == 2
                           else '\tget_tree().connect("node_added", self, "_apply_font")'])
        script.extend(['', 'func _apply_font(node):', '\tif node ' + ('extends' if major == 2 else 'is') + ' Control:',
                       '\t\tfor key in ["font", "normal_font", "bold_font", "italics_font", "bold_italics_font", "mono_font"]:',
                       '\t\t\tnode.' + ('add_theme_font_override' if major >= 4 else 'add_font_override') + '(key, chinese_font)'])
        if major == 2:
            script.extend(['', 'func _exit_tree():', '\tget_tree().disconnect("tree_changed", self, "_refresh_fonts")', '',
                           'func _refresh_fonts():', '\t_visit(get_tree().get_root())', '',
                           'func _visit(node):', '\t_apply_font(node)', '\tfor child in node.get_children():', '\t\t_visit(child)'])
    if not catalog and not font_name:
        script.append('\tpass')
    return '\n'.join(script) + '\n'


def packed_sha256(stream, entry, *, check_md5=False):
    stream.seek(entry['offset'])
    remaining, digest = entry['bytes'], hashlib.sha256()
    md5 = hashlib.md5() if check_md5 else None
    while remaining:
        data = exact(stream, min(remaining, 1024 * 1024))
        digest.update(data)
        if md5 is not None:
            md5.update(data)
        remaining -= len(data)
    if md5 is not None and md5.hexdigest() != entry['md5']:
        raise ValueError('Godot resource checksum mismatch: ' + entry['file'])
    return digest.hexdigest()


def final_direct_scene(args, helpers):
    """Read the editable scene from the published pack, including a compiled replacement."""
    archive = helpers.clean_path(helpers.path_arg(args, 'archive'))
    reference = helpers.clean_path(helpers.path_arg(args, 'originalArchive'))
    output = helpers.fresh(helpers.path_arg(args, 'outputDir'), (archive, reference))
    scene = args['binding']
    owner = helpers.safe_member(scene['archive'])
    original, editable = (helpers.safe_member(scene[key]) for key in ('original', 'editable'))
    if (not original.lower().endswith('.scn') or archive.name != Path(owner).name
            or reference.name != archive.name or editable != godot_direct_scene._editable_name(original, owner)
            or helpers.excluded(original)):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品场景与提取记录的资源路径不一致。')
    def entries(pack):
        index = pack_index(pack, helpers.safe_member)
        if index['version'][0] != 3 or index['removed']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '资源包不符合提取时的 Godot 场景格式。')
        return {row['file']: row for row in index['entries']}

    source_entries, final_entries = entries(reference), entries(archive)
    if original not in source_entries or original not in final_entries:
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原版或成品缺少对应的二进制场景。')
    with reference.open('rb') as stream:
        if packed_sha256(stream, source_entries[original]) != scene['originalSha256']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '原版场景与这个翻译条目的来源不一致。')
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch, archive.open('rb') as stream:
        temp = Path(scratch)
        remap = final_entries.get(original + '.remap')
        if any(name in final_entries for name in (original + '.import', editable + '.remap', editable + '.import')):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品包含未经确认的场景重映射。')
        if remap:
            expected = godot_direct_scene._remap(editable).encode('utf-8')
            stream.seek(remap['offset'])
            if (scene.get('binaryOverride') or editable not in final_entries or remap['bytes'] > 65536
                    or exact(stream, remap['bytes']).replace(b'\r\n', b'\n') != expected
                    or packed_sha256(stream, final_entries[original]) != scene['originalSha256']):
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品的实际场景映射与译入方式不符。')
            visible = temp / 'final.tscn'
            unpack_entry(stream, final_entries[editable], visible)
        else:
            if editable in final_entries:
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', '成品含有未绑定到游戏入口的译入场景。')
            binary = temp / 'final.scn'
            unpack_entry(stream, final_entries[original], binary)
            visible = godot_chapter_scene_build.read_binary_scene(binary, original, editable, temp / 'readback', helpers)
        target = destination(output, editable)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(visible, target)
    return {'outputDir': str(output), 'archiveHash': helpers.digest_file(archive), 'files': 1}


def check_chapter_remap(stream, rel, baseline_sha, binding, entries, original_names, helpers):
    remap = entries.get(rel + '.remap')
    target = entries.get(binding.get('target'))
    if (rel.casefold() in original_names or (rel + '.import').casefold() in original_names
            or not rel.lower().endswith('.tscn') or not remap or not target
            or remap['bytes'] > 65536 or binding.get('sourceSha256') != baseline_sha):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter scene remap layout differs: ' + rel)
    stream.seek(remap['offset'])
    raw = exact(stream, remap['bytes'])
    if (hashlib.sha256(raw).hexdigest() != binding.get('remapSha256')
            or chapter_scene_target(raw, helpers) != target['file']
            or packed_sha256(stream, target) != binding.get('targetSha256')):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter scene remap source differs: ' + rel)


def take_chapter_edits(game, stage, scratch, changed, main_index, metadata, manifest, helpers):
    """Move edited logical resources out of the main pack and back to their verified owners."""
    edits = {}
    touched = {name.removeprefix('res://') for name in changed}
    godot = metadata['godot']
    if not touched or not godot.get('chapterPacks'):
        return edits
    occupied = {row['file'].casefold() for row in main_index['entries']} | {
        rel.casefold() for rel in main_index.get('removed', ())}
    occupied.update(name.rsplit('.', 1)[0] for name in list(occupied) if name.endswith(('.remap', '.import')))
    for archive, members in godot['chapterPacks'].items():
        selected = sorted(touched.intersection(members))
        if not selected:
            continue
        if (archive not in godot['additionalArchives'] or archive not in metadata['sourceFiles']
                or archive in metadata['archives'] or not archive.lower().endswith('.pck')):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter pack source is unverified: ' + archive)
        original = destination(game, archive)
        index = pack_index(original, helpers.safe_member)
        if index['offset'] or index['removed']:
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter needs a standalone resource pack: ' + archive)
        entries = {row['file']: row for row in index['entries']}
        original_names = {name.casefold() for name in entries}
        bindings = godot.get('chapterRemaps', {}).get(archive, {})
        changes, omitted = destination(scratch, archive), []
        with original.open('rb') as stream:
            for rel in selected:
                if rel.casefold() in occupied or rel not in manifest['files']:
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter resource ownership differs: ' + rel)
                baseline = manifest['files'][rel]['sha256']
                if rel in bindings and index['version'][0] == 4:
                    check_chapter_remap(stream, rel, baseline, bindings[rel], entries, original_names, helpers)
                elif (rel in bindings or rel not in entries or (rel + '.remap').casefold() in original_names
                      or packed_sha256(stream, entries[rel]) != baseline):
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Chapter resource ownership differs: ' + rel)
                occupied.add(rel.casefold())
                staged = destination(stage, rel)
                if helpers.digest_file(staged) == baseline:
                    staged.unlink()
                    continue
                if rel in bindings:
                    omitted.append(rel + '.remap')
                target = destination(changes, rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                staged.replace(target)
        if changes.is_dir():
            edits[archive] = (changes, omitted)
    return edits


def carrier_text_plan(files, manifest):
    # Built SHA-256 commits to all effective strings in each edited resource.
    # Retain the verified baseline and physical spans as separate dependencies.
    bindings = {rel: [] for rel in files}
    for ident, unit in manifest['units'].items():
        if unit['file'] in bindings:
            bindings[unit['file']].append([ident, unit['targets'], unit.get('contexts', ())])
    return {rel: [sha, manifest['files'][rel], bindings[rel]] for rel, sha in files.items()}


def carrier_codec(exe):
    # Cache eligibility is tied to the Windows GDRE 2.7.4 build qualified by
    # the byte-parity fixtures and pinned by scripts/prepare-godot-tools.mjs.
    return {
        'gdre': (exe, 'dbcda88ded28b4c9cd0252ba5a4e9af416f91766d9067ca930876e7d4e07215a'),
        'gdreData': (exe.with_suffix('.pck'), '150c5f4d585e88d113d71c3e479cc1cf8c56d563a03ac36dd011204558609150'),
        'gdreManaged': (exe.with_name('GodotMonoDecompNativeAOT.dll'),
                        '9e5325bdb219331048b3ae7a6fc7e4737e00157383095d73f141bf4ecfb2c54d'),
    }


def pack_preserves_members(original, original_index, members, targets):
    source = {row['file']: row for row in original_index['entries']}
    if (set(source) ^ set(members)) - targets:
        return False
    with original.open('rb') as stream:
        return all(members[rel] == packed_sha256(stream, row) for rel, row in source.items() if rel not in targets)


def carrier_pack_layout(index):
    members = [(row['file'], row['offset'], row['bytes'], row['md5']) for row in index['entries']]
    return [index['format'], index['version'], index['offset'], members]


def copy_pack_edits(built, stage, files, helpers):
    changed = set()
    for rel, digest in files.items():
        target = destination(stage, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(destination(built, rel), target)
        if helpers.digest_file(target) != digest:
            raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot resource changed: ' + rel)
        Path(str(target) + '.remap').unlink(missing_ok=True)
        changed.add('res://' + rel)
    return changed


def main_carrier_entry(cache, pack, exe, config, font, built, files, manifest, metadata, args, helpers):
    # A simple Godot 4 PCK can be encoded deterministically. Adapter overlays and
    # compiled-scene rewrites need their own complete write plan before reuse.
    godot = metadata['godot']
    if (not cache.enabled or not pack or godot['version'][0] != 4 or godot['format'] != 2
            or args.get('adapterOverlayFiles') or args.get('assetOverlayFiles')):
        return None, None
    original_sha = metadata['sourceFiles'].get(pack.name)
    if not original_sha:
        return None, None
    scenes = [godot.get('directMainScene'), *godot.get('directScenes', ())]
    index = pack_index(pack, helpers.safe_member)
    chapters = {rel for members in godot.get('chapterPacks', {}).values() for rel in members}
    if (index['removed'] or any(scene and scene['editable'] in files for scene in scenes)
            or chapters.intersection((config.name, godot['messageCatalog']))
            or (built / config.name).is_file() and config.name not in manifest['files']):
        return None, None
    main_files = {rel: digest for rel, digest in files.items() if rel not in chapters}
    sources = {**carrier_codec(exe), 'original': (pack, original_sha),
               'configuration': (config, godot['configurationSha256']),
               'copyPolicy': Path(__file__).with_name('private-paths.json')}
    if args.get('assistEnabled') is True:
        from assist_script import TEMPLATES
        sources.update(assistTemplate=TEMPLATES / 'assist_script.gd',
                       assistRenderer=Path(__file__).with_name('assist_script.py'))
    if font:
        sources['font'] = font
    for rel, digest in main_files.items():
        # For an unchanged catalog the baseline proof is checked by the worker;
        # the intermediate file can be a workspace hardlink.
        if digest != manifest['files'][rel]['sha256']:
            sources['built:' + rel] = (destination(built, rel), digest)
    entry = cache.entry('main/' + pack.name, sources=sources, inputs={
        'recipe': 'godot4-pack-v1', 'physicalLayout': carrier_pack_layout(index),
        'godot': godot, 'mainFiles': carrier_text_plan(main_files, manifest),
        'builtConfiguration': manifest['files'].get(config.name),
        'fontSuffix': font.suffix.lower() if font else None})
    return entry, index


def install_chapter_packs(cache, chapter_edits, game, output, exe, metadata, manifest, cacheable, helpers):
    # Keep tool receipts private and publish only fully read-back chapter packs.
    with tempfile.TemporaryDirectory(prefix='.pinhao-chapters-', dir=output) as checked:
        for archive, (changes, omitted) in chapter_edits.items():
            original = destination(game, archive)
            rebuilt = destination(Path(checked), archive)
            entry = None
            index = pack_index(original, helpers.safe_member) if cacheable else None
            if index and index['format'] == 2 and index['version'][0] == 4:
                files = {rel: helpers.digest_file(path) for rel, path in helpers.files_in(changes)}
                sources = {**carrier_codec(exe), 'original': (original, metadata['sourceFiles'][archive]),
                           **{'built:' + rel: (destination(changes, rel), digest) for rel, digest in files.items()}}
                entry = cache.entry('chapter/' + archive, sources=sources, inputs={
                    'recipe': 'godot4-chapter-v1', 'repack': helpers.archive_tools.VERSION,
                    'physicalLayout': carrier_pack_layout(index), 'files': carrier_text_plan(files, manifest),
                    'remaps': metadata['godot'].get('chapterRemaps', {}).get(archive, {}), 'omitted': sorted(omitted)})
            if entry is None or entry.restore(rebuilt) is None:
                result = helpers.archive_tools.repack({'inputDir': str(changes), 'format': 'pck',
                                                       'originalArchive': str(original),
                                                       'outputFile': str(rebuilt)}, helpers, omit_pck_remaps=omitted)
                if entry is not None and entry.key:
                    members = {row['path']: row['sha256'] for row in result['members']}
                    if (result['memberReadback'] and all(members.get(rel) == digest for rel, digest in files.items())
                            and all(rel not in members for rel in omitted)
                            and pack_preserves_members(original, index, members, set(files) | set(omitted))):
                        entry.seal(rebuilt, {'members': members}, expected_sha256=result['sha256'])
            chapter_output = destination(output, archive)
            chapter_output.parent.mkdir(parents=True, exist_ok=True)
            rebuilt.replace(chapter_output)


class AssemblyTiming:
    def __init__(self):
        self.phases = {phase: {'ns': 0, 'bytes': 0}
                       for phase in ('extract', 'write', 'gdre', 'verify', 'copy_tree')}
        self.phases['gdre']['calls'] = 0

    def record(self, phase, start, size=0):
        row = self.phases[phase]
        row['ns'] += perf_counter_ns() - start
        row['bytes'] += size

    @contextmanager
    def measure(self, phase, size=0):
        start = perf_counter_ns()
        try:
            yield self.phases[phase]
        finally:
            self.record(phase, start, size)

    def report(self):
        return {phase: {'ms': round(row['ns'] / 1_000_000, 3),
                        **{key: value for key, value in row.items() if key != 'ns'}}
                for phase, row in self.phases.items()}


def verify_staged_pack(target, files, helpers):
    index = pack_index(target, helpers.safe_member)
    indexed = {row['file']: row for row in index['entries']}
    expected = {rel: helpers.digest_file(path) for rel, path in files}
    if index['removed'] or set(indexed) != set(expected):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot packed file inventory differs')
    with target.open('rb') as stream:
        for rel, digest in expected.items():
            if packed_sha256(stream, indexed[rel], check_md5=True) != digest:
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot packed payload differs: ' + rel)
    return expected


def copy_bypass(game, output, inventory, timing, helpers, **options):
    with timing.measure('copy_tree') as phase:
        helpers.copy_tree(game, output, inventory, **options)
        copied = list(helpers.files_in(output))
        for rel, path in copied:
            key = 'packBytes' if rel.lower().endswith('.pck') else 'bytes'
            phase[key] = phase.get(key, 0) + path.stat().st_size
    return copied


def pack_stage(stage, candidate, pack, godot, exe, timing, helpers):
    files = list(helpers.files_in(stage))
    size = sum(path.stat().st_size for _, path in files)
    embedded = pack and godot['embedded']
    packed = candidate.with_suffix('.pck') if embedded else candidate
    candidate.unlink(missing_ok=True)
    if embedded:
        packed.unlink(missing_ok=True)
    with timing.measure('gdre', size) as phase:
        phase['calls'] += 1
        run(exe, ['--pck-create=' + str(stage), '--output=' + str(packed),
                  '--pck-version=' + str(godot['format']),
                  '--pck-engine-version=' + '.'.join(map(str, godot['version']))])
    with timing.measure('verify', size * 2):
        if embedded:
            embed_pack(pack, packed, candidate)
            packed.unlink()
        return verify_staged_pack(candidate, files, helpers)


def assist_readback(expected, receipt, config):
    return {'engine': 'Godot', 'verified': True, 'enabled': False, 'supported': False,
            'templateSha256': None, **receipt,
            'memberReadback': {rel: expected[rel] for rel in (config, 'project.binary', 'engine.cfb') if rel in expected}}


def pack_with_assist(stage, config, major, build_pack, timing, helpers):
    from assist_script import godot_source, stage_godot_assist

    template_sha, expected = None, None

    def install(transaction):
        nonlocal template_sha, expected
        with timing.measure('write') as phase:
            script = godot_source(major).encode('utf-8')
            template_sha = hashlib.sha256(script).hexdigest()
            try:
                members = stage_godot_assist(stage, major, config, script, transaction)
            finally:
                phase['bytes'] += sum(path.stat().st_size for path in transaction.files if path.is_file())
        expected = build_pack()
        if (any(expected.get(rel) != digest for rel, digest in members.items())
                or ('engine.cfb' if major == 2 else 'project.binary') in expected):
            raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot staged assistance differs from the verified pack')
        return {'engine': 'Godot', 'enabled': True, 'requested': True, 'verified': True,
                'supported': True, 'transport': 'file', 'templateSha256': template_sha, 'memberReadback': members,
                'detail': '游玩辅助已随 Godot 游戏打包。'}

    receipt = InstallTransaction(stage, helpers).run(install, scratch=stage.parent)
    if receipt['status'] == 'install_failed':
        expected = build_pack()
        if '.pinhao/assist.gd' in expected:
            raise helpers.WorkerError('ASSIST_INSTALL_RECOVERY_REQUIRED', 'Godot baseline already contains the assistance script')
        receipt = assist_readback(expected, {**receipt, 'requested': True, 'templateSha256': template_sha}, config.name)
    return expected, receipt


def assemble(args, helpers):
    game = helpers.clean_path(helpers.path_arg(args, 'gameDir'))
    work = helpers.clean_path(helpers.path_arg(args, 'workspaceDir', 'workDir'))
    built = helpers.clean_path(helpers.path_arg(args, 'buildDir'))
    protected = (game, work, built)
    output = helpers.fresh(helpers.path_arg(args, 'outputDir', 'outDir'), protected)
    output.parent.mkdir(parents=True, exist_ok=True)
    # Stage on the destination volume so a failed pack leaves no partial game.
    with tempfile.TemporaryDirectory(prefix='.pinhao-godot-', dir=output.parent) as pending:
        staged = Path(pending) / 'game'
        result = assemble_staged(args, helpers, game, work, built, staged)
        helpers.fresh(output, protected)
        staged.rename(output)
    return {**result, 'outputDir': str(output), 'reportPath': str(output / 'PinHao-build-report.json'),
            'launchPath': str(output / result['launchers'][0])}


def assemble_staged(args, helpers, game, work, built, output):
    timing = AssemblyTiming()
    extract_start = perf_counter_ns()
    manifest, _ = core.load_work(work)
    metadata = core.read(work / 'technical/product-source.json')
    helpers.source_unchanged(game, metadata)
    report = core.read(built / 'build-report.json')
    if report['manifest_sha256'] != helpers.digest_file(work / 'manifest.json'):
        raise helpers.WorkerError('WRONG_BUILD', 'Build belongs to another workbench revision')
    files = report['files_sha256']
    if set(files) != set(manifest['files']):
        raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot file inventory differs from the manifest')
    for rel, digest in files.items():
        if helpers.digest_file(destination(built, rel)) != digest:
            raise helpers.WorkerError('BUILD_CHANGED', 'Built Godot resource changed: ' + rel)
    source = helpers.clean_path(Path(metadata['nativeSource']))
    config = source / metadata['godot'].get('configuration', 'project.godot')
    if helpers.digest_file(config) != metadata['godot']['configurationSha256']:
        raise helpers.WorkerError('SOURCE_CHANGED', 'Recovered Godot configuration changed')
    # Logical payload bytes for original/built validation and verified extraction.
    extract_bytes = (sum(destination(game, rel).stat().st_size for rel in metadata['sourceFiles'])
                     + sum(destination(built, rel).stat().st_size for rel in files)
                     + (work / 'manifest.json').stat().st_size + config.stat().st_size)
    exe = executable(helpers.ROOT)
    if not exe:
        raise helpers.WorkerError('CODEC_MISSING', 'GDRETools is required for Godot resources')
    font = helpers.path_arg(args, 'fontSnapshotPath', 'fontPath') if args.get('fontPath') else None
    if font:
        helpers.font_family(font)
    inventory = {'engine': 'Godot', 'copied': 0, 'excluded': [], 'warnings': [], 'runtimeVerified': False,
                 'sourceFingerprint': metadata['sourceFingerprint'], 'nativeFiles': len(manifest['files'])}
    godot = metadata['godot']
    for item in core.read(work / 'review-required.json'):
        if item.get('kind') == 'godot_additional_packs':
            inventory['warnings'].append(item['file'] + ': ' + item['message'])
        elif item.get('kind') in ('godot_managed_code', 'godot_recovery_partial'):
            inventory['warnings'].append(item['message'])
    pack = game / metadata['archives'][0] if metadata['packed'] else None
    configured_runtime = os.environ.get('PINHAO_GODOT_RUNTIME') if not pack else None
    if not pack and (not configured_runtime or not Path(configured_runtime).is_file()):
        raise helpers.WorkerError('GODOT_RUNTIME_MISSING', 'A matching Godot runtime is required for source-only projects')
    edits = {rel: files[rel] for rel, meta in manifest['files'].items()
             if files[rel] != meta['sha256'] or rel == godot['messageCatalog']}
    cache = CarrierCache(args.get('carrierCache'), 'godot')
    entry, original_index = main_carrier_entry(cache, pack, exe, config, font, built, edits,
                                               manifest, metadata, args, helpers)
    assist = args.get('assistEnabled')
    assist_receipt = None
    with tempfile.TemporaryDirectory(prefix='pinhao-godot-', dir=work.parent) as temp:
        temp = Path(temp)
        stage, reused = temp / 'pack', temp / 'reused-pack'
        timing.record('extract', extract_start, extract_bytes)
        main_proof = None
        if entry is not None:
            with timing.measure('verify') as phase:
                main_proof = entry.restore(reused)
                if main_proof is not None:
                    phase['bytes'] += reused.stat().st_size
        if main_proof is not None:
            write_start = perf_counter_ns()
            touched = set()
            chapter_members = {rel for members in godot.get('chapterPacks', {}).values() for rel in members}
            changed = copy_pack_edits(built, stage, {rel: digest for rel, digest in edits.items()
                                                     if rel in chapter_members}, helpers)
            chapter_edits = take_chapter_edits(game, stage, temp / 'chapters', changed,
                                               original_index, metadata, manifest, helpers)
            if main_proof.get('font'):
                inventory['font'] = {key: main_proof['font'][key] for key in ('family', 'file', 'sha256')}
            if main_proof.get('runtime'):
                inventory['runtime'] = main_proof['runtime']
        else:
            main_index = {'entries': []}
            if pack:
                with timing.measure('extract') as phase:
                    main_index = unpack(pack, stage, helpers)
                    phase['bytes'] += sum(row['bytes'] for row in main_index['entries'])
            else:
                stage.mkdir()
                copy_bypass(game, stage, inventory, timing, helpers)
            # Only edited source resources replace their compiled/remapped counterparts.
            write_start = perf_counter_ns()
            changed = copy_pack_edits(built, stage, edits, helpers)
            touched = {name for rel in edits for name in (rel, rel + '.remap')}
            line_targets = {row['file'] for row in args.get('adapterOverlayFiles', ())
                            if isinstance(row, dict) and 'allowedLineSpans' in row and isinstance(row.get('file'), str)}
            line_sources = godot_canvas_lines.verified_sources(work, manifest, helpers, line_targets) if line_targets else {}
            adapted = adapter_overlay.apply(stage, args, helpers, inventory, baseline_root=built,
                                            allow_recovered_source=True, line_sources=line_sources)
            for rel in adapted:
                Path(str(destination(stage, rel)) + '.remap').unlink(missing_ok=True)
                changed.add('res://' + rel)
                touched.add(rel)
            scenes = [godot.get('directMainScene'), *(scene for scene in godot.get('directScenes', ())
                                                    if not scene.get('binaryOverride'))]
            for scene in scenes:
                godot_direct_scene.stage_remap(stage, scene, changed, manifest, helpers)
                if scene and 'res://' + scene.get('editable', '') in changed:
                    touched.add(scene['original'] + '.remap')
            chapter_edits = take_chapter_edits(game, stage, Path(temp) / 'chapters', changed,
                                               main_index, metadata, manifest, helpers)
            godot_chapter_scene_build.stage_scene_edits(
                game, stage, Path(temp) / 'chapters', changed, metadata, manifest, chapter_edits, helpers)
            catalog = godot['messageCatalog']
            fallback_locales = godot.get('fallbackLocales', ())
            if godot['version'][0] == 4 and fallback_locales and catalog:
                if stage_fallback_messages(destination(work / 'baseline', catalog), destination(stage, catalog),
                                           manifest['files'][catalog]['sha256']):
                    touched.add('.pinhao/fallback-messages.json')
                else:
                    catalog = None
            needs_runtime = bool(catalog or font)
            configuration_file = (stage / config.name if config.name in adapted
                                  else built / config.name if (built / config.name).is_file() else config)
            configuration = configuration_file.read_text(encoding='utf-8-sig')
            if godot['version'][0] == 2:
                for key, remaps in godot.get('legacyRemaps', {}).items():
                    pairs = [value for index in range(0, len(remaps), 2) if remaps[index] not in changed
                             for value in remaps[index:index + 2]]
                    configuration = config_setting(configuration, 'remap', key, json.dumps(pairs, ensure_ascii=False))
            if needs_runtime:
                support = stage / '.pinhao'
                support.mkdir(exist_ok=True)
                font_name = 'font' + font.suffix.lower() if font else None
                if font:
                    shutil.copyfile(font, support / font_name)
                    inventory['font'] = {'family': helpers.font_family(font), 'file': '.pinhao/' + font_name,
                                         'sha256': helpers.digest_file(font)}
                    touched.add(inventory['font']['file'])
                (support / 'startup.gd').write_text(runtime_script(godot['version'][0], catalog, font_name,
                                                                   godot.get('hasNativeMessages', False),
                                                                   fallback_locales), encoding='utf-8')
                configuration = config_setting(configuration, 'autoload', 'PinHaoLocalization', '"*res://.pinhao/startup.gd"', first=True)
                inventory['runtime'] = '.pinhao/startup.gd'
                touched.add(inventory['runtime'])
            overlays = asset_overlay.entries(args, helpers)
            for rel, _ in overlays:
                target = destination(stage, rel)
                restored = source / rel
                if restored.is_file():
                    record = next(row for row in args['assetOverlayFiles'] if row['file'] == rel)
                    if record.get('sourceHash') and helpers.digest_file(restored) != record['sourceHash']:
                        raise helpers.WorkerError('ASSET_OVERLAY', 'Recovered Godot image baseline changed: ' + rel)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(restored, target)
            asset_overlay.apply(stage, args, helpers, inventory)
            for rel, png in overlays:
                texture = '.pinhao/images/' + hashlib.sha256(rel.encode('utf-8')).hexdigest()[:20] + '.tres'
                convert_image(exe, png, destination(stage, texture), godot['version'][0], Path(temp))
                touched.update((rel, texture, rel + '.remap'))
                if godot['version'][0] == 2:
                    original = godot.get('legacyRemaps', {}).get('all', [])
                    pairs = [value for index in range(0, len(original), 2) if original[index] not in changed
                             and original[index] not in ['res://' + name for name, _ in overlays]
                             for value in original[index:index + 2]]
                    for name, _ in overlays:
                        resource = '.pinhao/images/' + hashlib.sha256(name.encode('utf-8')).hexdigest()[:20] + '.tres'
                        pairs.extend(('res://' + name, 'res://' + resource))
                    configuration = config_setting(configuration, 'remap', 'all', json.dumps(pairs, ensure_ascii=False))
                else:
                    Path(str(destination(stage, rel)) + '.remap').write_text('[remap]\npath=' + json.dumps('res://' + texture) + '\n', encoding='utf-8')
            if needs_runtime or godot['version'][0] == 2 and overlays or helpers.digest_file(configuration_file) != helpers.digest_file(config):
                (stage / config.name).write_text(configuration, encoding='utf-8')
                (stage / ('engine.cfb' if godot['version'][0] == 2 else 'project.binary')).unlink(missing_ok=True)
                touched.update((config.name, 'project.binary'))
        timing.record('write', write_start, sum(path.stat().st_size for rel in touched
                                               if (path := destination(stage, rel)).is_file())
                      + sum(path.stat().st_size for changes, _ in chapter_edits.values()
                            for _, path in helpers.files_in(changes)))
        output.mkdir(parents=True)
        copied = copy_bypass(game, output, inventory, timing, helpers,
                             omitted=metadata['archives'], replacement_files=chapter_edits)
        launchers = [rel for rel, _ in copied if '/' not in rel and rel.lower().endswith('.exe')
                     and not re.search(r'console|crash|install|unins|setup|redist', rel, re.I)]
        if pack and godot['embedded']:
            target = output / pack.name
            launch = target
        elif pack:
            target = output / pack.name
            matching = next((name for name in launchers if Path(name).stem.casefold() == pack.stem.casefold()), None)
            launch = output / (matching or launchers[0]) if matching or launchers else None
        else:
            target = output / 'PinHaoGame.pck'
            launch = output / 'PinHaoGame.exe'
            with timing.measure('copy_tree', Path(configured_runtime).stat().st_size):
                shutil.copyfile(configured_runtime, launch)
        if launch is None:
            raise helpers.WorkerError('GODOT_RUNTIME_MISSING', 'Godot pack has no Windows game executable')
        if main_proof is not None:
            try:
                reused.replace(target)
            except OSError as error:
                if error.errno != errno.EXDEV:
                    raise
                shutil.copyfile(reused, target)
                if helpers.digest_file(target) != main_proof['sha256']:
                    raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Copied cached Godot pack differs from verified bytes')
            inventory['excluded'].extend(main_proof['excluded'])
            expected = main_proof['members']
            assist_receipt = main_proof.get('assist') if assist is True else None
        else:
            with timing.measure('write'):
                packed_excluded = []
                for rel, path in helpers.files_in(stage):
                    if helpers.excluded(rel):
                        path.unlink()
                        packed_excluded.append(rel)
            inventory['excluded'].extend(packed_excluded)
            with tempfile.TemporaryDirectory(prefix='.pinhao-pack-', dir=output) as pending:
                candidate = Path(pending) / target.name

                def build_pack():
                    return pack_stage(stage, candidate, pack, godot, exe, timing, helpers)

                if assist is True:
                    expected, assist_receipt = pack_with_assist(stage, config, godot['version'][0], build_pack, timing, helpers)
                else:
                    expected = build_pack()
                candidate.replace(target)
            if assist_receipt and assist_receipt['enabled']:
                touched.update((*assist_receipt['memberReadback'], 'project.binary'))
            if (entry is not None and entry.key and (not assist_receipt or assist_receipt['enabled'])
                    and pack_preserves_members(pack, original_index, expected, touched)):
                packed_sha = helpers.digest_file(target)
                entry.seal(target, {'members': expected, 'excluded': packed_excluded, 'assist': assist_receipt,
                                    'font': inventory.get('font'), 'runtime': inventory.get('runtime'),
                                    'sha256': packed_sha}, expected_sha256=packed_sha)
        if chapter_edits:
            install_chapter_packs(cache, chapter_edits, game, output, exe, metadata, manifest, entry is not None, helpers)
            inventory['localizedChapterPacks'] = sorted(chapter_edits)
    inventory.update(status='assembled_structurally_checked', launchers=[launch.name],
                     pack=target.name, packFormat=godot['format'], godotVersion=godot['version'],
                     sourceOnly=False, packagedFiles=len(expected))
    if assist is False:
        assist_receipt = assist_readback(expected, {'status': 'disabled', 'requested': False,
                                                   'detail': '本次生成未开启游玩辅助。'}, config.name)
    if assist_receipt:
        inventory['godotAssistReceipt'] = assist_receipt
    inventory['godotAssemblyTiming'] = timing.report()
    helpers.json_write(output / 'PinHao-build-report.json', inventory)
    if args.get('share', True):
        (output / '\u4f7f\u7528\u8bf4\u660e-\u62fc\u597d\u6c49\u5316.txt').write_text(
            '\u672c\u6c49\u5316\u6210\u679c\u7531\u62fc\u597d\u6c49\u5316\u514d\u8d39\u5206\u4eab\u3002\n'
            '\u5207\u52ff\u4ed8\u8d39\u8d2d\u4e70\uff1b\u5982\u5df2\u4ed8\u6b3e\uff0c\u8bf7\u8054\u7cfb\u4ea4\u6613\u5e73\u53f0\u7533\u8bf7\u9000\u6b3e\u3002\n'
            '\u542f\u52a8 ' + launch.name + ' \u5373\u53ef\u6e38\u73a9\u3002\n', encoding='utf-8')
    return {**inventory, 'carrierCacheReceipts': cache.receipts}
