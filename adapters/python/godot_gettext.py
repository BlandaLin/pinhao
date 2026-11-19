"""Godot 4 registered PO resources. Keep the engine's locale and plural selection intact."""
import collections
import json
import re

from rgss_archive import destination
import text_formats as formats


def translations_setting(config):
    section = re.search(r'^\[internationalization\][ \t]*\r?$(.*?)(?=^\[|\Z)', config, re.M | re.S)
    if not section:
        return []
    if not re.search(r'^locale/translations[. \t=]', section[1], re.M):
        return []
    if re.search(r'^locale/translations\.', section[1], re.M):
        raise ValueError('Platform-specific translation registrations')
    setting = re.search(r'^locale/translations[ \t]*=[ \t]*PackedStringArray\(((?:[^()";]|"(?:\\.|[^"\\])*")*)\)'
                        r'[ \t]*(?:;[^\n]*)?\r?$', section[1], re.M)
    if not setting:
        raise ValueError('Unsupported translation registration')
    paths = json.loads('[' + setting[1] + ']')
    return list(dict.fromkeys(p[6:] for p in paths if isinstance(p, str) and p.startswith('res://')
                              and p.lower().endswith(('.po', '.mo'))))


def records(text):
    fields, fuzzy, next_fuzzy, last = {}, False, False, None
    for line in re.finditer(r'[^\n]+', text):
        clean = line[0].strip()
        if not clean or clean.startswith('#'):
            if clean.startswith('#') and 'fuzzy' in clean:
                next_fuzzy = True
            continue
        token = re.fullmatch(r'[ \t]*(?:(msgctxt|msgid_plural|msgid|msgstr(?:\[\d+\])?)[ \t]+)?'
                             r'("(?:[^"\\]|\\["\\/bfnrt])*")[ \t]*\r?', line[0])
        if not token:
            raise ValueError('Unsupported gettext directive or escape')
        field = token[1]
        if field == 'msgctxt' or field == 'msgid' and 'msgid' in fields:
            if fields:
                yield fields, fuzzy
            fields = {}
        start, end = line.start() + token.start(2), line.start() + token.end(2)
        value = json.loads(token[2])
        if field:
            if field in fields:
                raise ValueError('Repeated gettext field')
            if field == 'msgid':
                fuzzy, next_fuzzy = next_fuzzy, False
            fields[field] = [value, start, end]
            last = field
        elif last in fields and text[fields[last][2]:start].isspace():
            fields[last][0] += value
            fields[last][2] = end
        else:
            raise ValueError('Unsupported gettext continuation')
    if fields:
        yield fields, fuzzy


def catalog_entries(text):
    entries, locale, plural_forms = {}, None, None
    for fields, fuzzy in records(text):
        key = fields['msgid'][0]
        if not key:
            header = fields['msgstr'][0]
            locales = re.findall(r'^(?:X-Language|Language):[ \t]*(\S+)[ \t]*$', header, re.M)
            locale = locales[-1] if locales else None
            plural = re.search(r'^Plural-Forms:[ \t]*nplurals[ \t]*=[ \t]*(\d+)\s*;', header, re.M)
            plural_forms = int(plural[1]) if plural else None
            continue
        if fuzzy:
            continue
        context = fields.get('msgctxt', ('',))[0]
        slots = [(field, *data) for field, data in fields.items() if field.startswith('msgstr')]
        if not slots or ('msgid_plural' not in fields and [s[0] for s in slots] != ['msgstr']):
            raise ValueError('Incomplete gettext entry')
        # Godot indexes plural forms in file order and looks up tr_n by its singular key.
        if 'msgid_plural' in fields and (len(slots) != plural_forms or any(
                row[0] != 'msgstr[%d]' % i for i, row in enumerate(slots))):
            raise ValueError('Invalid gettext plural slot order')
        entries[key, context] = slots
    if not locale:
        raise ValueError('Missing gettext language header')
    return locale, entries


def collect(config, collector, helpers):
    by_locale = collections.defaultdict(list)
    try:
        paths = translations_setting(config)
    except ValueError:
        collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                 'category': 'extraction-failure'})
        return set()
    for rel in paths:
        try:
            rel = helpers.safe_member(rel)
        except ValueError:
            collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                     'category': 'extraction-failure'})
            continue
        if helpers.excluded(rel) or rel.startswith(('.godot/', '.import/', '.pinhao/')):
            continue
        if rel.lower().endswith('.mo'):
            collector.review.append({'file': rel, 'kind': 'godot_binary_gettext_requires_reader',
                                     'category': 'extraction-failure'})
            continue
        try:
            path = destination(collector.root, rel)
            file, text = collector.document(path, 'utf-8')
            if collector.meta[file]['encoding'] != 'utf-8':
                raise ValueError('PO resource is not UTF-8')
            locale, entries = catalog_entries(text)
        except (ValueError, KeyError, OSError):
            collector.files.pop(rel, None)
            collector.meta.pop(rel, None)
            collector.review.append({'file': rel, 'kind': 'godot_po_unresolved', 'category': 'extraction-failure'})
            continue
        for (key, context), slots in entries.items():
            by_locale[locale.replace('-', '_'), key, context].append((file, slots))
    bound = set()
    for (locale, key, context), bindings in by_locale.items():
        if not any(value.strip() for _, slots in bindings for _, value, _, _ in slots):
            continue
        bound.add((key, context))
        if len(bindings) > 1:
            for file, _ in bindings:
                collector.review.append({'kind': 'godot_po_locale_collision', 'file': file, 'category': 'extraction-failure',
                                         'locale': locale, 'key': key, 'context': context})
            continue
        file, slots = bindings[0]
        for field, value, start, end in slots:
            collector.add(file, formats.span(start, end, 'quoted'), value, 'translation_message',
                          {'locale': locale, 'field': field, 'key': key, 'message_context': context,
                           'label': ' · '.join(filter(None, (locale, context, field)))}, 'formatted')
    return bound
