"""Structural language-column identity; filenames never authorize arbitrary strings."""
from collections import Counter
import csv

import text_formats as formats


LANGUAGES = {'ja': 'ja', 'jp': 'ja', 'japanese': 'ja', 'en': 'en', 'english': 'en',
             'zh': 'zh', 'zh-cn': 'zh-hans', 'zh-hans': 'zh-hans'}
DISPLAY_CONTROLS = formats.control_pattern('unity_display')


def valid_text(text):
    return isinstance(text, str) and not any(ord(char) < 32 and char not in '\r\n\t' or
                                             0xD800 <= ord(char) <= 0xDFFF for char in text)


def visible_text(text):
    """A confirmed display field can contain labels like Save/Load as well as protected syntax."""
    return valid_text(text) and any(c.isalpha() for c in DISPLAY_CONTROLS.sub('', text))


def language_columns(keys, source_language=None):
    columns = {key: LANGUAGES[key.lower()] for key in keys if key.lower() in LANGUAGES}
    if not columns:
        return [], None
    if len(set(columns.values())) != len(columns):
        return [], 'duplicate_language_columns'
    if source_language is not None:
        language = LANGUAGES.get(source_language.lower(), source_language.lower())
        selected = [key for key, locale in columns.items() if locale == language]
        return selected, None if selected else 'source_language_missing'
    if len(columns) > 1:
        return [], 'language_selection_required'
    return list(columns), None


def json_entries(value, display_keys, resource_keys, readable, source_language=None):
    entries, issues = [], []

    def visit(item, path=(), allowed=False):
        if isinstance(item, dict):
            identity = any(key.lower() in ('key', 'id') and isinstance(val, (str, int))
                           for key, val in item.items())
            languages, issue = language_columns(item, source_language) if identity else ([], None)
            if issue:
                issues.append('json_' + issue)
            explicit = any(key.lower() in display_keys - {'name'} for key in item)
            for key, child in item.items():
                normalized = key.lower()
                if normalized in resource_keys:
                    continue
                if key in languages and isinstance(child, str):
                    if visible_text(child):
                        entries.append({'path': list(path + (key,)), 'source': child,
                                        'kind': 'localized_string', 'language': LANGUAGES[normalized],
                                        'key': next(val for name, val in item.items() if name.lower() in ('key', 'id'))})
                    continue
                child_allowed = normalized in display_keys and (normalized != 'name' or explicit)
                visit(child, path + (key,), child_allowed)
        elif isinstance(item, list):
            for index, child in enumerate(item):
                visit(child, path + (index,), allowed)
        elif allowed and readable(item):
            entries.append({'path': list(path), 'source': item, 'kind': 'localized_string'})

    visit(value)
    return entries, next(iter(issues), None)


def table_delimiter(first_line, display_keys):
    """Recognize a complete ID/display header in an indexed resource whose source suffix is unavailable."""
    candidates = []
    for delimiter in (',', '\t'):
        if delimiter not in first_line:
            continue
        try:
            header = [key.lower() for key in next(csv.reader([first_line], delimiter=delimiter, strict=True))]
        except csv.Error:
            continue
        if (all(header) and len(set(header)) == len(header) and sum(key in ('key', 'id') for key in header) == 1
                and any(key in display_keys - {'name'} or key in LANGUAGES for key in header)):
            candidates.append(delimiter)
    return candidates[0] if len(candidates) == 1 else None


def csv_entries(text, delimiter, display_keys, readable, source_language=None):
    rows = formats.csv_cells(text, delimiter=delimiter)
    if not rows:
        return None
    headers = [cell[0] for cell in rows[0]]
    if len({key.lower() for key in headers}) != len(headers):
        return {'format': 'csv-spans'}, [], 'csv_unique_display_headers_required'
    if any(len(row) != len(headers) for row in rows[1:]):
        return {'format': 'csv-spans'}, [], 'csv_row_width_mismatch'
    keys = [index for index, key in enumerate(headers) if key.lower() in ('key', 'id')]
    languages, issue = language_columns(headers, source_language) if len(keys) == 1 else ([], None)
    named_display = any(key.lower() in display_keys - {'name'} for key in headers)
    columns = [index for index, key in enumerate(headers)
               if key.lower() in display_keys - {'name'} or key.lower() == 'name' and named_display or key in languages]
    if issue and not columns:
        return {'format': 'csv-spans'}, [], 'csv_' + issue
    entries = []
    for row_index, row in enumerate(rows[1:], 1):
        for index in columns:
            value, start, end = row[index]
            language_cell = headers[index] in languages
            if not (visible_text(value) if language_cell else readable(value)):
                continue
            entry = {'path': [row_index, index], 'span': [start, end], 'source': value, 'kind': 'table_cell'}
            if len(keys) == 1:
                entry['key'] = row[keys[0]][0]
            if language_cell:
                entry['language'] = LANGUAGES[headers[index].lower()]
                entry['syntax'] = 'unity_display'
            entries.append(entry)
    counts = Counter(row[keys[0]][0] for row in rows[1:]) if len(keys) == 1 else {}
    binding = {'format': 'csv-spans', 'delimiter': delimiter,
               'duplicateKeys': sorted(key for key, count in counts.items() if count > 1),
               'sourceLanguage': source_language}
    return binding, entries, ('csv_' + issue if issue else None) or (None if entries else 'csv_display_headers_required')
