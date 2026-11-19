"""Godot 4 registered gettext resources. Preserve the engine's locale and plural selection."""
import collections
import json
import re

from rgss_archive import destination
import text_formats as formats
import godot_mo


SERVER = r'(?<![\w.])TranslationServer\s*\.\s*'
TRANSLATION_CALL = re.compile(SERVER + r'(?:(?:add|remove)_translation|set_locale)\s*\(')
LITERAL_CALL = re.compile(SERVER + r'(?P<action>add|remove)_translation\s*\(\s*'
                          r'(?:preload|load|ResourceLoader\s*\.\s*load)\s*\(\s*(?P<url>\x00)\s*\)\s*\)')
SET_LOCALE = re.compile(SERVER + r'set_locale\s*\(\s*(?P<locale>\x00)\s*\)')
STARTUP_CALLBACK = re.compile(r'func\s+(?:_init|_enter_tree|_ready)\s*\(\s*\)\s*(?:->\s*void\s*)?:')


def script_registrations(script_names, lexed, documents, review):
    callbacks = collections.defaultdict(dict)
    locales = set()
    for script in sorted(script_names & lexed.keys()):
        literals, masked = lexed[script]
        if not TRANSLATION_CALL.search(masked):
            continue
        at = {start: value for start, _, value in literals}
        # String and comment contents are masked, but line boundaries and source positions are needed.
        code = ''.join(char if char in '\r\n' else mask for char, mask in zip(documents[script], masked))
        shadows = re.search(r'\b(?:var|const|class|func)\s+(?:TranslationServer|ResourceLoader|load)\b', code)
        callback, body_indent = False, None
        for number, line in enumerate(re.finditer(r'[^\n]*\n|[^\n]+$', code), 1):
            statement = line[0].strip()
            if not statement:
                continue
            indent = len(line[0]) - len(line[0].lstrip(' \t'))
            if indent == 0:
                callback = number if STARTUP_CALLBACK.fullmatch(statement) else None
                body_indent = None
            elif callback and body_indent is None:
                body_indent = indent
            if callback and indent and re.search(r'\b(?:return|await)\b', statement):
                callback = False
            if not TRANSLATION_CALL.search(statement):
                continue
            if callback and indent == body_indent and not shadows:
                start = line.start() + indent
                locale_call = SET_LOCALE.fullmatch(statement)
                if locale_call:
                    locale = at.get(start + locale_call.start('locale'), '')
                    if re.fullmatch(r'[a-zA-Z]{2,3}(?:[_-][a-zA-Z0-9]{2,8}){0,3}', locale):
                        locales.add(locale)
                    continue
                match = LITERAL_CALL.fullmatch(statement)
                if match:
                    url = at.get(start + match.start('url'), '')
                    if url.startswith('res://') and url.lower().endswith(('.mo', '.po')):
                        callbacks[script, callback][url[6:]] = match['action'], number
                        continue
            if re.search(SERVER + r'set_locale\s*\(', statement):
                # A user preference or an optional branch does not prove the startup locale.
                continue
            review.append({'file': script, 'line': number, 'kind': 'godot_script_translation_unresolved',
                           'category': 'extraction-failure',
                           'message': 'Verify which translation resource this call loads or removes during play.'})
    paths, withdrawn = set(), set()
    for (script, _), resources in callbacks.items():
        for path, (action, number) in resources.items():
            if action == 'add':
                paths.add(path)
            else:
                # Independent callbacks can run in a different order across scene instances.
                withdrawn.add(path)
                review.append({'file': script, 'line': number, 'resource': path,
                               'kind': 'godot_translation_lifetime_unresolved', 'category': 'extraction-failure',
                               'message': 'The startup script removes this translation resource. Check which scenes still use it.'})
    return paths, withdrawn, locales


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


def collect(config, collector, helpers, script_paths=(), withdrawn=()):
    by_locale = collections.defaultdict(list)
    try:
        paths = translations_setting(config)
    except ValueError:
        collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                 'category': 'extraction-failure'})
        paths = []
    for rel in dict.fromkeys([*paths, *sorted(script_paths)]):
        try:
            rel = helpers.safe_member(rel)
        except ValueError:
            collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                     'category': 'extraction-failure'})
            continue
        if rel in withdrawn or helpers.excluded(rel) or rel.startswith(('.godot/', '.import/', '.pinhao/')):
            continue
        binary = rel.lower().endswith('.mo')
        try:
            path = destination(collector.root, rel)
            if binary:
                raw = path.read_bytes()
                if raw.startswith(godot_mo.BIG_ENDIAN_MAGIC):
                    raise ValueError('Godot 4 gettext loader requires a little-endian MO')
                locale, entries = godot_mo.catalog_entries(raw)
                collector.files[rel] = raw
                collector.meta[rel] = {'format': 'gettext_mo'}
            else:
                _, text = collector.document(path, 'utf-8')
                if collector.meta[rel]['encoding'] != 'utf-8':
                    raise ValueError('PO resource is not UTF-8')
                locale, entries = catalog_entries(text)
        except (ValueError, KeyError, OSError) as error:
            collector.files.pop(rel, None)
            collector.meta.pop(rel, None)
            collector.review.append({'file': rel, 'kind': 'godot_mo_unresolved' if binary else 'godot_po_unresolved',
                                     'category': 'extraction-failure',
                                     'detail': error.strerror if isinstance(error, OSError) else str(error)[:240]})
            continue
        for (key, context), slots in entries.items():
            by_locale[locale.replace('-', '_'), key, context].append((rel, slots))
    bound = set()
    for (locale, key, context), bindings in by_locale.items():
        # A blank singular translation falls through to the next registered resource.
        if all(slots[0][0] == 'msgstr' for _, slots in bindings):
            bindings = [(file, slots) for file, slots in bindings if slots[0][1] != '']
        if not any(value.strip() for _, slots in bindings for _, value, _, _ in slots):
            continue
        bound.add((key, context))
        if len(bindings) > 1:
            for file, _ in bindings:
                collector.review.append({'kind': 'godot_gettext_locale_collision', 'file': file, 'category': 'extraction-failure',
                                         'locale': locale, 'key': key, 'context': context})
            continue
        file, slots = bindings[0]
        for field, value, first, second in slots:
            if not value and field != 'msgstr':
                collector.review.append({'file': file, 'kind': 'godot_plural_fallback_unresolved',
                                         'category': 'extraction-failure', 'locale': locale,
                                         'key': key, 'context': context, 'field': field})
                continue
            # Compiled catalogs bind the original message row and plural form. PO binds a quoted text span.
            target = [first, second] if collector.meta[file].get('format') == 'gettext_mo' else formats.span(first, second, 'quoted')
            collector.add(file, target, value, 'translation_message',
                          {'locale': locale, 'field': field, 'key': key, 'message_context': context,
                           'label': ' · '.join(filter(None, (locale, context, field)))}, 'formatted')
    return bound
