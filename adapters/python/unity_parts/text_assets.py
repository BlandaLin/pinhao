"""Classify, decode and render reversible TextAsset entries."""
from __future__ import annotations

import csv
import io
import json
from pathlib import Path
import re

import rpgmaker as core
import text_formats as formats
import unity_textasset_policy
from unity_textasset_policy import valid_text
import unity_textasset_markup


DISPLAY_KEYS = {'text', 'm_text', 'dialogue', 'dialog', 'line', 'message', 'description', 'displayname',
                'display_name', 'title', 'subtitle', 'caption', 'label', 'prompt', 'tooltip', 'speaker', 'name'}
RESOURCE_KEYS = {'id', 'key', 'guid', 'path', 'file', 'filename', 'asset', 'resource', 'prefab', 'icon', 'sprite',
                 'audio', 'sound', 'voice', 'command', 'script', 'expression', 'condition', 'target', 'type'}
LOCALIZATION_NAME = re.compile(r'locali[sz]|dialog|scenario|story|strings|messages|subtitles|translation|language', re.I)
CODE_NAME = re.compile(r'\.(?:cs|js|lua|nani|yarn|ink|shader|cginc|hlsl|sql|xml|html|uss|uxml)$', re.I)
CODE_LINE = re.compile(r'^\s*(?:[@#;]|//|/\*|(?:using|import|class|function|return|if|else|var|let|const)\b)', re.M)


def readable(text):
    if not valid_text(text):
        return False
    plain = re.sub(r'<[^>]+>|\{[^{}]*\}', '', text).strip()
    if not plain or re.fullmatch(r'[\d\W_]+', plain):
        return False
    if re.search(r'(?i)(?:https?://|^[\w.-]+[/\\]|\.(?:png|jpg|prefab|asset|wav|ogg|mp3|ttf|otf)$)', plain):
        return False
    return True


def json_entries(value, localized=False, path=(), allowed=False):
    entries, _ = unity_textasset_policy.json_entries(value, DISPLAY_KEYS, RESOURCE_KEYS, readable)
    yield from entries


def text_asset_entries(name, text, source_language=None, *, indexed=False):
    if not isinstance(text, str):
        return None, [], 'script_or_binary_textasset'
    try:
        decoded, encoding, bom = formats.decode_source(text.encode('utf-8', 'surrogateescape'))
    except (UnicodeError, ValueError):
        return None, [], 'script_or_binary_textasset'
    binding, entries, issue = decoded_text_entries(name, decoded, source_language=source_language, indexed=indexed)
    if binding:
        binding.update(encoding=encoding, bom=bom)
    return binding, entries, issue


def decoded_text_entries(name, text, source_language=None, *, indexed=False):
    if not valid_text(text) or not text.strip():
        return None, [], 'script_or_binary_textasset'
    localized = bool(LOCALIZATION_NAME.search(name))
    suffix = Path(name).suffix.lower()

    def markup_or(issue):
        entries = [] if suffix in ('.csv', '.tsv') else unity_textasset_markup.parse(text)
        return ({'format': 'markup-spans'}, entries, None) if entries else (None, [], issue)

    if CODE_NAME.search(name):
        if suffix == '.xml':
            return markup_or('script_or_binary_textasset')
        return None, [], 'script_or_binary_textasset'
    if suffix == '.json' or text.lstrip().startswith(('{', '[')):
        try:
            value = core.parse_json(text.encode('utf-8'))
        except (ValueError, UnicodeError):
            return markup_or('unparsed_json_textasset')
        entries, issue = unity_textasset_policy.json_entries(value, DISPLAY_KEYS, RESOURCE_KEYS, readable, source_language)
        return {'format': 'json'}, entries, issue or (None if entries else 'json_display_schema_required')
    first_line = re.match(r'[^\r\n]*', text)[0]
    detected = unity_textasset_policy.table_delimiter(first_line, DISPLAY_KEYS) if indexed and not suffix else None
    table_without_extension = not suffix and localized and any(delimiter in first_line for delimiter in (',', '\t'))
    if suffix in ('.csv', '.tsv') or table_without_extension or detected:
        delimiter = detected or ('\t' if suffix == '.tsv' or table_without_extension and '\t' in first_line else ',')
        try:
            table = unity_textasset_policy.csv_entries(text, delimiter, DISPLAY_KEYS, readable, source_language)
        except (csv.Error, ValueError):
            table = None
        if not table:
            table = None, [], 'csv_display_headers_required'
        if table_without_extension and not detected and not table[1]:
            markup = markup_or(table[2])
            if markup[1]:
                return markup
        return table
    if not (suffix in ('.txt', '.text') or not suffix and localized) or CODE_LINE.search(text) or re.search(r'[{};]|(?:==|=>|:=)', re.sub(r'\{[^{}]*\}|<[^>]*>', '', text)):
        return markup_or('textasset_format_requires_adapter')
    entries = []
    for match in re.finditer(r'[^\r\n]+(?:\r?\n(?!\r?\n)[^\r\n]+)*', text):
        if readable(match[0]):
            entries.append({'path': [match.start(), match.end()], 'source': match[0], 'kind': 'paragraph'})
    unity_textasset_markup.protect_paragraphs(text, entries)
    return {'format': 'txt'}, entries, None if entries else 'empty_textasset'


def at(value, path):
    for step in path:
        value = value[step]
    return value


def put(value, path, text):
    target = value
    for step in path[:-1]:
        target = target[step]
    target[path[-1]] = text


def render_text_asset(original, binding, updates):
    raw = original.encode('utf-8', 'surrogateescape')
    bom = bytes.fromhex(binding.get('bom', ''))
    encoding = binding.get('encoding', 'utf-8')
    decoded = raw[len(bom):].decode(encoding)
    result = render_decoded_text(decoded, binding, updates)
    return (bom + result.encode(encoding)).decode('utf-8', 'surrogateescape')


def render_decoded_text(original, binding, updates):
    kind = binding['format']
    if kind == 'markup-spans':
        return unity_textasset_markup.render(original, updates)
    if kind == 'csv-spans':
        chunks, cursor = [], 0
        for entry, text in sorted(updates, key=lambda pair: pair[0]['span'][0]):
            start, end = entry['span']
            if not cursor <= start <= end <= len(original):
                raise ValueError('Overlapping or invalid Unity spreadsheet cell')
            stream = io.StringIO(newline='')
            quoting = csv.QUOTE_ALL if original[start:end].startswith('"') else csv.QUOTE_MINIMAL
            csv.writer(stream, delimiter=binding['delimiter'], quoting=quoting, lineterminator='\r\n').writerow([text])
            chunks.extend((original[cursor:start], stream.getvalue()[:-2]))
            cursor = end
        chunks.append(original[cursor:])
        return ''.join(chunks)
    if kind == 'json':
        value = core.parse_json(original.encode('utf-8'))
        for entry, text in updates:
            put(value, entry['path'], text)
        return json.dumps(value, ensure_ascii=False, indent=2) + ('\n' if original.endswith('\n') else '')
    if kind == 'csv':
        rows = list(csv.reader(io.StringIO(original, newline=''), delimiter=binding['delimiter'], strict=True))
        for entry, text in updates:
            put(rows, entry['path'], text)
        stream = io.StringIO(newline='')
        csv.writer(stream, delimiter=binding['delimiter'], lineterminator=binding['newline']).writerows(rows)
        result = stream.getvalue()
        return result if binding['finalNewline'] else result[:-len(binding['newline'])]
    result = original
    for entry, text in sorted(updates, key=lambda pair: pair[0]['path'][0], reverse=True):
        start, end = entry['path']
        result = result[:start] + text + result[end:]
    if any('lockedSpans' in entry for entry, _ in updates):
        if unity_textasset_markup.paragraph_structure(original) != unity_textasset_markup.paragraph_structure(result):
            raise ValueError('Unity markup paragraph changed protected structure')
    return result
