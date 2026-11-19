"""Player-facing alternatives in Unity Localization StringTable Smart Strings."""
from collections import defaultdict
import re


SMART_TAG = {'class': 'SmartFormatTag', 'ns': 'UnityEngine.Localization.Metadata', 'asm': 'Unity.Localization'}
SELECTOR = r'[\w]+(?:\.[\w]+)*'
# Keep common numeric presentation formats as a whole placeholder, e.g. {amount:N2}.
ARGUMENT = re.compile(r'\{(?:' + SELECTOR + r')?(?::(?:[CcDdEeFfGgNnPpRrXx]\d*|0+(?:\.0+)?))?\}')
# Only explicit built-in formatters. An unnamed formatter may be selected by a custom extension.
PLURAL = re.compile(r'\{(' + SELECTOR + r'):(?:plural|p)(?:\([\w-]+\))?:')
SPECIAL = re.compile(r'[{}|\\]')


def metadata_ids(record):
    metadata = record.get('m_Metadata', {})
    items = metadata.get('m_Items', []) if isinstance(metadata, dict) else []
    if not isinstance(items, list):
        return []
    return [item['rid'] for item in items if isinstance(item, dict) and type(item.get('rid')) is int]


def smart_tags(tree):
    registry = tree.get('references', {})
    refs = registry.get('RefIds', []) if isinstance(registry, dict) and registry.get('version') == 2 else []
    if not isinstance(refs, list):
        return set(), set()
    tags = {ref['rid']: ref.get('data') for ref in refs if isinstance(ref, dict)
            and ref.get('type') == SMART_TAG and type(ref.get('rid')) is int}
    # Table.GetMetadata<T> selects the first tag in the table's own metadata order.
    data = next((tags[rid] for rid in metadata_ids(tree) if rid in tags), None)
    shared_entries = set()
    if isinstance(data, dict):
        old_ids = data.get('m_Entries')
        if isinstance(old_ids, list):
            shared_entries.update(i for i in old_ids if type(i) is int)
        members = data.get('m_SharedEntries')
        if isinstance(members, list):
            shared_entries.update(row['id'] for row in members if isinstance(row, dict) and type(row.get('id')) is int)
    return set(tags), shared_entries


def plural_spans(text):
    """Return the source spans of the outer prose and each choice; reject unsupported grammar as a unit."""
    parts = []
    pos = start = 0
    selector = None
    form = 0
    while match := SPECIAL.search(text, pos):
        pos = match.start()
        if match[0] == '{':
            argument = ARGUMENT.match(text, pos)
            if argument:
                pos = argument.end()
                continue
            header = PLURAL.match(text, pos)
            if not header or selector is not None:
                return None
            if start < pos:
                parts.append((start, pos, None, 0))
            selector, form = header[1], 1
            pos = start = header.end()
            continue
        if match[0] == '\\' or selector is None:
            return None
        if match[0] == '}' and form < 2:
            return None
        parts.append((start, pos, selector, form))
        form += 1
        if match[0] == '}':
            selector, form = None, 0
        pos = start = match.end()
    if selector is not None:
        return None
    if start < len(text):
        parts.append((start, len(text), None, 0))
    return parts


def entries(tree, visible_text, *, unresolved=None):
    rows = tree.get('m_TableData')
    if not isinstance(rows, list):
        return [], 'unity_string_table_schema_required'
    tags, registered = smart_tags(tree)
    locale = tree.get('m_LocaleId') or {}
    language = locale.get('m_Code') if isinstance(locale, dict) else None
    result, issue = [], None
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or not isinstance(row.get('m_Localized'), str):
            issue = 'unity_string_table_schema_required'
            continue
        value, key = row['m_Localized'], row.get('m_Id')
        context = {'key': str(key)} if type(key) is int else {}
        if isinstance(language, str) and language:
            context['language'] = language
        entry = {'path': ['m_TableData', index, 'm_Localized'], 'kind': 'localized_string', **context}
        is_smart = type(key) is int and key in registered or not tags.isdisjoint(metadata_ids(row))
        if not is_smart:
            if visible_text(value):
                result.append({**entry, 'source': value})
            continue
        spans = plural_spans(value)
        if spans is None:
            issue = 'unity_smart_format_requires_review'
            if unresolved is not None and len(unresolved) < 8:
                unresolved.append({'row': index, **context})
            continue
        for first, last, selector, form in spans:
            raw = value[first:last]
            if not visible_text(raw):
                continue
            first += len(raw) - len(raw.lstrip())
            last -= len(raw) - len(raw.rstrip())
            piece = {**entry, 'source': value[first:last], 'span': [first, last], 'syntax': 'unity_smart'}
            if selector:
                piece['branch'] = f'{selector} · 复数形式 {form}'
            elif len(spans) > 1:
                piece['branch'] = '复数句的固定文字'
            result.append(piece)
    return result, issue


def apply(tree, updates):
    # Multiple confirmed forms can belong to the same physical string.
    by_row = defaultdict(list)
    for entry, text in updates:
        by_row[entry['path'][1]].append((entry, text))
    for index, edits in by_row.items():
        row = tree['m_TableData'][index]
        value = row['m_Localized']
        patches = [(entry.get('span', [0, len(value)]), entry['source'], text) for entry, text in edits]
        limit = len(value)
        for (first, last), source, text in sorted(patches, reverse=True):
            if not 0 <= first < last <= limit or value[first:last] != source:
                raise ValueError('Unity localization string changed before applying an edit')
            value = value[:first] + text + value[last:]
            limit = first
        row['m_Localized'] = value
