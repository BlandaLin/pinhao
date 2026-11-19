import gettext
import io
import json
from pathlib import Path
import shutil
import tempfile
import unittest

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
