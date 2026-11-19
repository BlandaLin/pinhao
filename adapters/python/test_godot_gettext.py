import gettext
import io
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest import mock

import worker
import godot_gettext
import godot_native
from test_godot_mo import HEADER, fixture


class RegisteredPoTests(unittest.TestCase):
    def setUp(self):
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.collector = godot_native.formats.Collector(self.root, 'Godot', 'spans', 100)

    def catalog(self, name, locale, body):
        header = 'msgid ""\nmsgstr ""\n"Language: ' + locale + '\\n"\n"Plural-Forms: nplurals=2; plural=n != 1;\\n"\n'
        (self.root / name).write_bytes((header + body).replace('\n', '\r\n').encode())

    def register(self, *names):
        paths = ',\n'.join(json.dumps('res://' + n) for n in names)
        config = '[other]\nlocale/translations=PackedStringArray("res://draft.po")\n[internationalization]\n'
        return godot_gettext.collect(config + 'locale/translations=PackedStringArray(' + paths + ')\n', self.collector, worker)

    def test_registered_context_plural_and_multiline_read_the_display_value(self):
        body = ('msgctxt "gate"\nmsgid "OPEN"\nmsgstr ""\n"Unlatch "\n"the gate"\n'
                'msgctxt "sea"\nmsgid "OPEN"\nmsgstr "Open water"\n'
                'msgid "BOAT"\nmsgid_plural "BOATS"\nmsgstr[0] "One boat"\nmsgstr[1] "Many boats"\n'
                '#, fuzzy\nmsgid "FOG"\nmsgstr "Pending"\n# mentions fuzzy weather\nmsgid "WIND"\nmsgstr "Not used"\n'
                '#~ msgid "OLD"\n#~ msgstr "Old draft"\n')
        self.catalog('main.po', 'en', body)
        self.catalog('other.po', 'fr', 'msgctxt "gate"\nmsgid "OPEN"\nmsgstr "Ouvrir"\n')
        self.catalog('draft.po', 'en', 'msgid "OPEN"\nmsgstr "Unregistered draft"\n')
        bound = self.register('main.po', 'other.po', 'main.po')
        self.assertEqual(bound, {('OPEN', 'sea'), ('OPEN', 'gate'), ('BOAT', '')})
        self.assertCountEqual([row['source'] for row in self.collector.rows],
                              ['Unlatch the gate', 'Open water', 'One boat', 'Many boats', 'Ouvrir'])
        unit = next(v for v in self.collector.units.values() if v['source'] == 'Unlatch the gate')
        with (self.root / 'main.po').open(encoding='utf-8', newline='') as stream:
            text = stream.read()
        span = unit['targets'][0]
        self.assertEqual(text[span['start']:span['end']], '""\r\n"Unlatch "\r\n"the gate"')
        self.assertNotIn('draft.po', self.collector.files)
        runtime = godot_native.runtime_script(4, True, None, keep_locale=True)
        self.assertNotIn('TranslationServer.set_locale', runtime)

    def test_conflicts_and_unreadable_catalogs_leave_other_messages_available(self):
        self.catalog('base.po', 'en', 'msgid "OPEN"\nmsgstr "Old value"\nmsgid "KEEP"\nmsgstr "Keep this"\n')
        self.catalog('patch.po', 'en', 'msgid "OPEN"\nmsgstr "New value"\n')
        (self.root / 'save').mkdir()
        self.catalog('save/private.po', 'en', 'msgid "PRIVATE"\nmsgstr "Save text"\n')
        (self.root / 'broken.po').write_bytes(b'\xffbroken')
        bound = self.register('base.po', 'patch.po', 'broken.po', 'absent.po', 'compiled.mo', 'save/private.po', '../outside.po')
        self.assertIn(('OPEN', ''), bound)
        self.assertEqual([r['source'] for r in self.collector.rows], ['Keep this'])
        self.assertEqual(set(self.collector.files), {'base.po', 'patch.po'})
        self.assertTrue(all(r['category'] == 'extraction-failure' for r in self.collector.review))
        self.assertCountEqual([(r['kind'], r['file']) for r in self.collector.review],
                              [('godot_gettext_locale_collision', 'base.po'), ('godot_gettext_locale_collision', 'patch.po'),
                               ('godot_po_unresolved', 'broken.po'), ('godot_po_unresolved', 'absent.po'),
                               ('godot_mo_unresolved', 'compiled.mo'),
                               ('godot_translation_registration_unresolved', 'project.godot')])

    def test_only_direct_startup_calls_register_the_resource_once(self):
        script = ('extends Node\nfunc _enter_tree() -> void:\n'
                  '\t# TranslationServer.add_translation(load("res://comment.po"))\n'
                  '\tTranslationServer.add_translation(ResourceLoader.load("res://main.po")) # used by the player\n'
                  '\tvar example = \'TranslationServer.add_translation(load("res://description.po"))\'\n'
                  'func _ready():\n'
                  '\tif available:\n\t\tTranslationServer.add_translation(preload("res://conditional.po"))\n'
                  '\tif paused: return\n\tTranslationServer.add_translation(load("res://after.po"))\n'
                  'func show_preview():\n\tTranslationServer.add_translation(load("res://preview.po"))\n')
        docs = {'boot.gd': script, 'other.gd': script.replace('main.po', 'unused.po')}
        lexed = {file: godot_native.script_literals(text) for file, text in docs.items()}
        issues = []
        paths, withdrawn, locales = godot_gettext.script_registrations({'boot.gd'}, lexed, docs, issues)
        self.assertEqual(paths, {'main.po'})
        self.assertFalse(withdrawn)
        self.assertFalse(locales)
        self.assertEqual([(i['file'], i['line']) for i in issues], [('boot.gd', 8), ('boot.gd', 10), ('boot.gd', 12)])
        self.catalog('main.po', 'fr', 'msgid "DOCK"\nmsgstr "Le quai"\n')
        config = '[internationalization]\nlocale/translations=PackedStringArray("res://main.po")\n'
        self.assertEqual(godot_gettext.collect(config, self.collector, worker, paths), {('DOCK', '')})
        self.assertEqual([r['source'] for r in self.collector.rows], ['Le quai'])
        self.assertEqual(self.collector.review, [])

    def test_temporary_catalog_does_not_hide_the_fallback_shown_in_game(self):
        script = ('extends Node\nfunc _ready():\n'
                  '\tTranslationServer.add_translation(preload("res://signals.po"))\n'
                  '\tTranslationServer.remove_translation(load("res://signals.po"))\n')
        self.catalog('signals.po', 'en', 'msgid "SIGNAL_X"\nmsgstr "Blue lantern"\n')
        registered, withdrawn, _ = godot_gettext.script_registrations(
            {'boot.gd'}, {'boot.gd': godot_native.script_literals(script)}, {'boot.gd': script}, self.collector.review)
        config = '[internationalization]\nlocale/translations=PackedStringArray("res://signals.po")\n'
        self.assertEqual(godot_gettext.collect(config, self.collector, worker, registered, withdrawn), set())
        self.assertEqual(self.collector.rows, [])
        self.assertEqual(self.collector.review[0]['resource'], 'signals.po')
        script += ('\tTranslationServer.add_translation(load("res://signals.po"))\n'
                   'func close_preview():\n\tTranslationServer.remove_translation(load("res://signals.po"))\n')
        active, withdrawn, _ = godot_gettext.script_registrations(
            {'boot.gd'}, {'boot.gd': godot_native.script_literals(script)}, {'boot.gd': script}, [])
        self.assertEqual((active, withdrawn), ({'signals.po'}, set()))

    def test_locale_targets_follow_the_mounted_script_startup(self):
        script = ('extends Node\nfunc _ready():\n\tTranslationServer.set_locale("fr_CA")\n'
                  '\tif false:\n\t\tTranslationServer.set_locale("pt")\n'
                  '\tTranslationServer.set_locale(read_preference())\n'
                  'func unused():\n\tTranslationServer.set_locale("ja")\n')
        docs = {'active.gd': script, 'draft.gd': script.replace('fr_CA', 'de')}
        lexed = {file: godot_native.script_literals(text) for file, text in docs.items()}
        self.assertEqual(godot_gettext.script_registrations({'active.gd'}, lexed, docs, []),
                         (set(), set(), {'fr_CA'}))

    def chapter_catalogs(self, menu, chapter, *, return_to_menu=False, configured=True, messages=None, possible=False):
        for name, text, key in [('menu', b'Wait beside the rope', b'HARBOR'), ('chapter', b'Pull the rope', b'FERRY'),
                                ('draft', b'Preview the rope', b'DRAFT')]:
            (self.root / (name + '.mo')).write_bytes(fixture('<', messages={b'': HEADER,
                b'stern\x04ROPE': text, key: name.encode() + b' line'}))
        (self.root / 'fog.mo').write_bytes(fixture('<', messages={b'': HEADER, b'stern\x04ROPE': b'Hidden by fog',
                                                                  b'MIST': b'Unproved weather line'}))
        docs = {'menu.gd': menu, 'chapter.gd': chapter,
                'draft.gd': 'func _ready():\n\tTranslationServer.add_translation(load("res://draft.mo"))\n'}
        lexed = {file: godot_native.script_literals(text) for file, text in docs.items()}
        scenes = {'menu.tscn': {'menu.gd'}, 'chapter.tscn': {'chapter.gd'}, 'draft.tscn': {'draft.gd'}}
        edges = {'menu.tscn': {'chapter.tscn'}}
        if return_to_menu:
            edges['chapter.tscn'] = {'menu.tscn'}
        config = '[internationalization]\nlocale/translations=PackedStringArray("res://menu.mo")' if configured else ''
        with mock.patch.object(godot_gettext.godot_mo, 'catalog_entries',
                               wraps=godot_gettext.godot_mo.catalog_entries) as parse:
            result = godot_gettext.collect_scenes(config, self.collector, worker, lexed, docs, {'menu.gd'},
                                                  'menu.tscn', scenes, edges, messages)
        self.assertEqual(parse.call_count, 1 + int(configured) + int(possible))
        self.assertNotIn('draft.mo', self.collector.files)
        return result

    def test_chapter_handoff_accepts_both_physical_dialogues_with_the_same_key(self):
        bound, locales = self.chapter_catalogs(
            'func _exit_tree():\n\tTranslationServer.remove_translation(load("res://menu.mo"))\n',
            'func _ready():\n\tTranslationServer.add_translation(load("res://chapter.mo"))\n'
            '\tTranslationServer.set_locale("en")\n')
        self.assertIn(('ROPE', 'stern'), bound)
        self.assertEqual(locales, {'en'})
        self.assertCountEqual([(r['source'], r['context']['scene']) for r in self.collector.rows],
                              [('Wait beside the rope', 'menu.tscn'), ('menu line', 'menu.tscn'),
                               ('Pull the rope', 'chapter.tscn'), ('chapter line', 'chapter.tscn')])
        self.assertEqual(self.collector.review, [])

    def test_optional_catalog_can_shadow_a_chapter_but_its_text_is_not_submitted(self):
        self.chapter_catalogs(
            'func _exit_tree():\n\tTranslationServer.remove_translation(load("res://menu.mo"))\n'
            '\tif fog:\n\t\tTranslationServer.add_translation(load("res://fog.mo"))\n',
            'func _ready():\n\tTranslationServer.add_translation(load("res://chapter.mo"))\n', possible=True)
        self.assertCountEqual([r['source'] for r in self.collector.rows],
                              ['Wait beside the rope', 'menu line', 'chapter line'])
        conflicts = {(r['file'], r['scene']) for r in self.collector.review
                     if r['kind'] == 'godot_gettext_locale_collision'}
        self.assertEqual(conflicts, {('fog.mo', 'chapter.tscn'), ('chapter.mo', 'chapter.tscn')})

    def test_unconditional_removal_cancels_an_earlier_conditional_registration(self):
        self.chapter_catalogs(
            'func _exit_tree():\n\tTranslationServer.remove_translation(load("res://menu.mo"))\n'
            '\tif fog:\n\t\tTranslationServer.add_translation(load("res://fog.mo"))\n'
            '\tTranslationServer.remove_translation(load("res://fog.mo"))\n',
            'func _ready():\n\tTranslationServer.add_translation(load("res://chapter.mo"))\n')
        self.assertCountEqual([r['source'] for r in self.collector.rows],
                              ['Wait beside the rope', 'menu line', 'Pull the rope', 'chapter line'])

    def test_coexisting_chapter_conflict_does_not_revoke_the_first_visit(self):
        self.chapter_catalogs('', 'func _ready():\n\tTranslationServer.add_translation(load("res://chapter.mo"))\n',
                              return_to_menu=True)
        self.assertCountEqual([r['source'] for r in self.collector.rows],
                              ['Wait beside the rope', 'menu line', 'chapter line'])
        conflicts = {(r['file'], r['scene']) for r in self.collector.review
                     if r['kind'] == 'godot_gettext_locale_collision'}
        self.assertEqual(conflicts, {(file, scene) for file in ('menu.mo', 'chapter.mo')
                                    for scene in ('menu.tscn', 'chapter.tscn')})

    def test_chapter_native_message_and_earlier_literal_fallback_point_to_the_executed_script(self):
        calls = {('ROPE', 'stern', None): [{'file': file, 'line': 7} for file in ('menu.gd', 'chapter.gd', 'draft.gd')]}
        bound, _ = self.chapter_catalogs('',
            'func _ready():\n\tTranslationServer.add_translation(load("res://chapter.mo"))\n',
            configured=False, messages=calls)
        self.assertIn(('ROPE', 'stern'), bound)
        self.assertEqual([(r['kind'], r['file'], r['line'], r['scene']) for r in self.collector.review],
                         [('godot_scene_message_fallback_unresolved', 'menu.gd', 7, 'menu.tscn')])

    def test_compiled_and_text_catalogs_keep_fallback_and_edit_physical_resources(self):
        original = fixture('<', messages={b'': HEADER, b'gate\x04OPEN': b'Open %s',
                                         b'NOTE': b'', b'BELL\0BELLS': b'One bell\0',
                                         b'DUP': b'First copy'})
        (self.root / 'main.mo').write_bytes(original)
        (self.root / 'big.mo').write_bytes(fixture('>'))
        self.catalog('second.po', 'en', 'msgid "NOTE"\nmsgstr "Read this note"\nmsgid "DUP"\nmsgstr "Second copy"\n')
        bound = self.register('main.mo', 'second.po', 'big.mo')
        self.assertEqual(bound, {('OPEN', 'gate'), ('NOTE', ''), ('BELL', ''), ('DUP', '')})
        self.assertCountEqual([u['source'] for u in self.collector.rows],
                              ['Open {{CTRL0001}}', 'One bell', 'Read this note'])
        self.assertCountEqual([(i['kind'], i['file']) for i in self.collector.review],
                              [('godot_mo_unresolved', 'big.mo'), ('godot_plural_fallback_unresolved', 'main.mo'),
                               ('godot_gettext_locale_collision', 'main.mo'), ('godot_gettext_locale_collision', 'second.po')])
        work = self.root.parent / (self.root.name + '-work')
        self.addCleanup(shutil.rmtree, work, True)
        self.collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        unit = next(u for u in self.collector.rows if u['source'].startswith('Open '))
        output = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': unit['id'], 'translation': '打开{{CTRL0001}}'}]})
        reader = gettext.GNUTranslations(io.BytesIO((output / 'main.mo').read_bytes()))
        self.assertEqual(reader.pgettext('gate', 'OPEN'), '打开%s')
        self.assertEqual(reader.gettext('DUP'), 'First copy')
        self.assertEqual((output / 'second.po').read_bytes(), (self.root / 'second.po').read_bytes())
        self.assertEqual((self.root / 'main.mo').read_bytes(), original)
