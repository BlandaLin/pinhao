"""Godot 4 registered gettext resources. Preserve the engine's locale and plural selection."""
import collections
import json
import re

from rgss_archive import destination
import text_formats as formats
import godot_mo
import godot_spreadsheet


SERVER = r'(?<![\w.])TranslationServer\s*\.\s*'
TRANSLATION_CALL = re.compile(SERVER + r'(?:(?:add|remove)_translation|set_locale)\s*\(')
LITERAL_CALL = re.compile(SERVER + r'(?P<action>add|remove)_translation\s*\(\s*'
                          r'(?:preload|load|ResourceLoader\s*\.\s*load)\s*\(\s*(?P<url>\x00)\s*\)\s*\)')
SET_LOCALE = re.compile(SERVER + r'set_locale\s*\(\s*(?P<locale>\x00)\s*\)')
LIFECYCLE = re.compile(r'func\s+(_init|_enter_tree|_ready|_exit_tree)\s*\(\s*\)\s*(?:->\s*void\s*)?:')


def _script_effects(script_names, lexed, documents, review, include_exit):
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
        callback, certain, body_indent = None, False, None
        for number, line in enumerate(re.finditer(r'[^\n]*\n|[^\n]+$', code), 1):
            statement = line[0].strip()
            if not statement:
                continue
            indent = len(line[0]) - len(line[0].lstrip(' \t'))
            if indent == 0:
                method = LIFECYCLE.fullmatch(statement)
                callback = None
                if method and (include_exit or method[1] != '_exit_tree'):
                    callback = script, ('exit' if method[1] == '_exit_tree' else 'enter'), number
                certain = bool(callback)
                body_indent = None
            elif callback and body_indent is None:
                body_indent = indent
            if callback and indent and re.search(r'\b(?:return|await)\b', statement):
                certain = False
            if not TRANSLATION_CALL.search(statement):
                continue
            start = line.start() + indent
            direct = certain and indent == body_indent and not shadows
            if direct:
                locale_call = SET_LOCALE.fullmatch(statement)
                if locale_call:
                    locale = at.get(start + locale_call.start('locale'), '')
                    if callback[1] == 'enter' and re.fullmatch(r'[a-zA-Z]{2,3}(?:[_-][a-zA-Z0-9]{2,8}){0,3}', locale):
                        locales.add(locale)
                    continue
            recorded = False
            if callback and not shadows and (direct or include_exit):
                for match in LITERAL_CALL.finditer(statement):
                    url = at.get(start + match.start('url'), '')
                    if url.startswith('res://') and url.lower().endswith(('.mo', '.po', '.translation')):
                        path, action = url[6:], match['action']
                        if direct and match.span() == (0, len(statement)):
                            callbacks[callback][path] = {action}, number
                            recorded = True
                        elif include_exit:
                            # A conditional call can shadow a later chapter without
                            # establishing that its own catalog was ever displayed.
                            prior, _ = callbacks[callback].get(path, ({'keep'}, number))
                            callbacks[callback][path] = prior | {action}, number
            if recorded:
                continue
            if re.search(SERVER + r'set_locale\s*\(', statement):
                # A user preference or an optional branch does not prove the startup locale.
                continue
            review.append({'file': script, 'line': number, 'kind': 'godot_script_translation_unresolved',
                           'category': 'extraction-failure',
                           'message': 'Verify which translation resource this call loads or removes during play.'})
    return callbacks, locales


def script_registrations(script_names, lexed, documents, review):
    callbacks, locales = _script_effects(script_names, lexed, documents, review, False)
    paths, withdrawn = set(), set()
    for (script, _, _), resources in callbacks.items():
        for path, (actions, number) in resources.items():
            if actions == {'add'}:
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
                              and p.lower().endswith(('.po', '.mo', '.translation'))))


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


def _configured(config, collector):
    try:
        return translations_setting(config)
    except ValueError:
        collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                 'category': 'extraction-failure'})
        return []


def _read_catalogs(paths, collector, helpers, prepare_catalog=None, identities=()):
    catalogs, optimized = {}, {}
    for rel in paths:
        try:
            rel = helpers.safe_member(rel)
        except ValueError:
            collector.review.append({'file': 'project.godot', 'kind': 'godot_translation_registration_unresolved',
                                     'category': 'extraction-failure'})
            continue
        if rel in catalogs or rel in optimized or helpers.excluded(rel) or rel.startswith(('.godot/', '.import/', '.pinhao/')):
            continue
        binary = rel.lower().endswith('.mo')
        try:
            if prepare_catalog:
                prepare_catalog(rel)
            path = destination(collector.root, rel)
            if rel.lower().endswith('.translation'):
                raw = path.read_bytes()
                if b'OptimizedTranslation\0' in raw[:96]:
                    optimized[rel] = godot_spreadsheet.Catalog(raw)
                else:
                    # Uncompressed CSV imports retain the existing keyed spreadsheet route.
                    if b'Translation\0' not in raw[:96]:
                        raise ValueError('Unsupported compiled Godot translation resource')
                continue
            elif binary:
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
            kind = ('godot_optimized_unresolved' if rel.lower().endswith('.translation') else
                    'godot_mo_unresolved' if binary else 'godot_po_unresolved')
            collector.review.append({'file': rel, 'kind': kind,
                                     'category': 'extraction-failure',
                                     'detail': error.strerror if isinstance(error, OSError) else str(error)[:240]})
            continue
        catalogs[rel] = locale.replace('-', '_'), entries
    godot_spreadsheet.add_catalogs(optimized, catalogs, collector, identities)
    return catalogs


def _collect_scope(catalogs, active, certain, collector, emitted, scene=None):
    by_locale = collections.defaultdict(list)
    optimized_by_locale = collections.defaultdict(set)
    for rel, (locale, entries) in catalogs.items():
        if rel in active:
            if collector.meta[rel].get('format') == 'godot_optimized':
                optimized_by_locale[locale].add(rel)
            for (key, context), slots in entries.items():
                if slots[0][0] in ('msgstr', 'cell') and not slots[0][1]:
                    continue  # A blank singular lookup falls through to the next resource.
                by_locale[locale, key, context].append((rel, slots))
    # Godot's optimized resource ignores context. An uncontested alias must not unlock a
    # physical cell whose other alias collides with another active catalog.
    contested_cells = {(file, slots[0][2]) for bindings in by_locale.values() if len(bindings) > 1
                       for file, slots in bindings if slots[0][0] == 'cell'}
    location = {'scene': scene} if scene else {}
    bound, certain_keys = set(), set()
    for (locale, key, context), bindings in by_locale.items():
        if isinstance(key, tuple) and len(optimized_by_locale[locale]) > 1:
            collector.review.append({'kind': 'godot_optimized_key_unresolved', 'file': key[0], 'slot': key[1],
                                     'category': 'extraction-failure', 'locale': locale, **location})
            continue
        if not any(value.strip() for _, slots in bindings for _, value, _, _ in slots):
            continue
        bound.add((key, context))
        if any(file in certain for file, _ in bindings):
            certain_keys.add((key, context))
        if len(bindings) > 1:
            for file, _ in bindings:
                collector.review.append({'kind': 'godot_gettext_locale_collision', 'file': file, 'category': 'extraction-failure',
                                         'locale': locale, 'key': key, 'context': context, **location})
            continue
        file, slots = bindings[0]
        optimized = collector.meta[file].get('format') == 'godot_optimized'
        identity = (file, slots[0][2]) if optimized else (file, key, context)
        if file not in certain or identity in emitted or identity in contested_cells:
            continue
        emitted.add(identity)
        for field, value, first, second in slots:
            if not value and field != 'msgstr':
                collector.review.append({'file': file, 'kind': 'godot_plural_fallback_unresolved',
                                         'category': 'extraction-failure', 'locale': locale,
                                         'key': key, 'context': context, 'field': field, **location})
                continue
            # Compiled catalogs bind the original message row and plural form. PO binds a quoted text span.
            target = ([first] if optimized else [first, second] if collector.meta[file].get('format') == 'gettext_mo'
                      else formats.span(first, second, 'quoted'))
            collector.add(file, target, value, 'translation_message',
                          {'locale': locale, 'field': field, **({'key': key} if isinstance(key, str) else {}),
                           'message_context': context,
                           'label': ' · '.join(filter(None, (locale, context, field))), **location}, 'formatted')
    return bound, certain_keys


def collect(config, collector, helpers, script_paths=(), withdrawn=(), *, prepare_catalog=None, identities=()):
    paths = [path for path in dict.fromkeys([*_configured(config, collector), *sorted(script_paths)]) if path not in withdrawn]
    catalogs = _read_catalogs(paths, collector, helpers, prepare_catalog, identities)
    return _collect_scope(catalogs, catalogs, catalogs, collector, set())[0]


def _changes(callbacks, scripts, phase):
    possible_add, possible_remove, certain_add, certain_remove = set(), set(), set(), set()
    for (script, when, _), resources in callbacks.items():
        if when == phase and script in scripts:
            for path, (actions, _) in resources.items():
                if 'add' in actions:
                    possible_add.add(path)
                if 'remove' in actions:
                    possible_remove.add(path)
                if actions == {'add'}:
                    certain_add.add(path)
                elif actions == {'remove'}:
                    certain_remove.add(path)
    return possible_add, possible_remove, certain_add, certain_remove


def _apply(state, changes):
    possible, certain = state
    possible_add, possible_remove, certain_add, certain_remove = changes
    # Independent callbacks may run in either order. Conditional changes affect
    # possible competitors without manufacturing a writable chapter binding.
    return (possible - certain_remove) | possible_add, (certain | certain_add) - possible_remove


def collect_scenes(config, collector, helpers, lexed, documents, startup, main, scenes, edges, messages=None,
                   *, prepare_catalog=None, identities=()):
    if not main or not edges.get(main):
        added, removed, locales = script_registrations(startup, lexed, documents, collector.review)
        return collect(config, collector, helpers, added, removed,
                       prepare_catalog=prepare_catalog, identities=identities), locales

    reachable, pending = {main}, [main]
    while pending:
        for target in edges.get(pending.pop(), ()):
            if target in scenes and target not in reachable:
                reachable.add(target)
                pending.append(target)
    scripts = set(startup).union(*(scenes[scene] for scene in reachable))
    callbacks, locales = _script_effects(scripts, lexed, documents, collector.review, True)
    enter = {scene: _changes(callbacks, scenes[scene], 'enter') for scene in reachable}
    leave = {scene: _changes(callbacks, scenes[scene], 'exit') for scene in reachable}
    configured = _configured(config, collector)
    initial = _apply((set(configured), set(configured)), _changes(callbacks, startup, 'enter'))
    states, pending = {main: initial}, collections.deque([main])
    while pending:
        origin = pending.popleft()
        after_exit = _apply(states[origin], leave[origin])
        for target in sorted(edges.get(origin, ())):
            if target not in enter:
                continue
            incoming = _apply(after_exit, enter[target])
            if target in states:
                possible, certain = states[target]
                incoming = possible | incoming[0], certain & incoming[1]
            if incoming != states.get(target):
                states[target] = incoming
                pending.append(target)

    # Keep the independently established first visit to the menu even when a
    # return trip to it can carry other catalogs. Each merge only widens bounds.
    visits = [(main, initial), *((scene, state) for scene, state in states.items()
                                  if scene != main or state != initial)]
    active = set().union(*(state[0] for _, state in visits))
    catalogs = _read_catalogs([p for p in configured if p in active] + sorted(active - set(configured)),
                              collector, helpers, prepare_catalog, identities)
    references = collections.defaultdict(list)
    for (key, context, _), locations in (messages or {}).items():
        for loc in locations:
            references[loc['file']].append(((key, context), loc.get('line')))
    autoload = startup - scenes[main]
    bound, emitted, gaps = set(), set(), set()
    for scene, (possible, certain) in visits:
        for path in sorted((possible - certain) & catalogs.keys()):
            collector.review.append({'kind': 'godot_translation_lifetime_unresolved', 'category': 'extraction-failure',
                                     'file': path, 'scene': scene,
                                     'message': 'Check which route into this scene leaves the translation resource active.'})
        found, covered = _collect_scope(catalogs, possible, certain, collector, emitted, scene)
        bound.update(found)
        for script in scenes[scene] | autoload:
            for identity, line in references.get(script, ()):
                if identity not in covered:
                    gaps.add((identity, script, line, scene))
    for (key, context), file, line, scene in sorted(gaps, key=str):
        if (key, context) in bound:
            collector.review.append({'kind': 'godot_scene_message_fallback_unresolved', 'category': 'extraction-failure',
                                     'file': file, 'line': line, 'scene': scene, 'key': key, 'context': context,
                                     'message': 'This call may display a fallback here and a native translation in another scene.'})
    return bound, locales
