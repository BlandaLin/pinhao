"""Bind Godot's compiled spreadsheet cells to the files and hash slots used by TranslationServer."""
import csv
import json
import re

from godot_optimized import Catalog, decode_string
from rgss_archive import destination


GENERATED_KEY = re.compile(r'^<!MissingKey:.*>$', re.S)


def spreadsheet_sources(root, helpers):
    """Recovery can recreate a CSV with invented keys. Its imported resources retain the real cells."""
    skipped, known = set(), set()
    for marker in root.rglob('*.csv.import'):
        rel = marker.relative_to(root).with_suffix('').as_posix()
        if helpers.excluded(rel) or helpers.excluded(rel + '.import'):
            continue
        try:
            content = marker.read_text(encoding='utf-8-sig')
        except (OSError, UnicodeError):
            continue
        if not re.search(r'^importer="csv_translation"\s*$', content, re.M):
            continue
        files = re.search(r'^dest_files=(\[[^\r\n]+\])\s*$', content, re.M)
        if not files:
            continue
        try:
            urls = json.loads(files[1])
            if not isinstance(urls, list) or not any(
                    isinstance(url, str) and url.startswith('res://') and url.endswith('.translation')
                    and not helpers.excluded(url[6:]) and destination(root, url[6:]).is_file() for url in urls):
                continue
        except (OSError, ValueError):
            continue
        # Godot's default compression creates OptimizedTranslation; the uncompressed importer
        # preserves all original message keys and retains its existing CSV route.
        if re.search(r'^compress=false\s*$', content, re.M):
            continue
        for candidate in (rel, '.assets/' + rel):
            if helpers.excluded(candidate):
                continue
            skipped.add(candidate)
            path = root / candidate
            if path.is_file():
                try:
                    with path.open(encoding='utf-8-sig', newline='') as stream:
                        rows = csv.reader(stream)
                        next(rows, None)
                        known.update(row[0] for row in rows if row and row[0] and not GENERATED_KEY.fullmatch(row[0]))
                except (OSError, UnicodeError, csv.Error):
                    pass
    return skipped, known


def add_catalogs(optimized, catalogs, collector, identities):
    candidates = {(key, '') for key, _ in identities} | set(identities)
    for _, entries in catalogs.values():
        for key, context in entries:
            candidates.update(((key, context), (key, '')))
    for rel, catalog in optimized.items():
        aliases = {}
        for key, context in sorted(candidates):
            slot = catalog.lookup(key)
            if slot is not None:
                aliases.setdefault(slot, []).append((key, context))
        rows = {}
        try:
            for slot, (offset, stored, size) in catalog.slots.items():
                value = decode_string(catalog.pool[offset:offset + stored], size)
                # An opaque identity is only meaningful in this physical file; never synthesize a message key.
                for identity in aliases.get(slot, [((rel, slot), '')]):
                    rows[identity] = [('cell', value, slot, 0)]
        except (ValueError, UnicodeError) as error:
            collector.review.append({'file': rel, 'kind': 'godot_optimized_unresolved',
                                     'category': 'extraction-failure', 'detail': str(error)[:240]})
            continue
        collector.files[rel] = catalog.raw
        collector.meta[rel] = {'format': 'godot_optimized'}
        catalogs[rel] = catalog.locale.replace('-', '_'), rows
