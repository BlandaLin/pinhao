"""Read and edit the actual uncompressed CSV importer's binary Translation resource."""
import base64
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

import worker
import godot_gettext
import godot_native
from test_godot_spreadsheet import ENGLISH
from godot_translation import Catalog, load_catalog, resource_type


# Godot 4.4.1 imported two self-authored French lines with CSV compression disabled.
FRENCH = zlib.decompress(base64.b64decode(
    b'eJyVkc1KAzEQx2O1FlE8i6fgoSfZXsWbbuulhUL04ikM6bQsZJOQyUIfwhfxLh48CX0OX0BforNxC8WbAz+SzFfm'
    b'n6hHVYrOjjqOmTPmKYIjC6nybpciDpnPr4/e+8t3If5hfeaCiUi+iQa19QasTl6TQYfifD/moEZxwp4aiWCFJAZ8'
    b'yBWYt2RiFVJufMBc7qK3o9He0Hq9DulG/HQj/JXUSul11e16zZwy43k51ffzOzXOritmhnIJDqxcoLQgF9WqQYmUJ'
    b'Fjb1JvXIme2FzxMlHrW5Wyiptk3/K023qW4ebPYRAkhoLXcCEkGyAIjFXmcfvfCy5g/otWm+IO2DQpVrg=='))
BOARD = 'Le fanal de la digue est allumé.'
CLERK = 'Le contrôleur appelle les passagers.'


def string_field(value):
    data = value.encode('utf-8') + b'\0'
    return struct.pack('<I', len(data)) + data


class PlainTranslationTests(unittest.TestCase):
    def test_native_keys_and_only_the_edited_utf8_field_changes(self):
        table = load_catalog(FRENCH)
        self.assertEqual(resource_type(FRENCH), 'Translation')
        self.assertEqual(table.locale, 'fr')
        self.assertEqual(dict(table.cells()), {'DOCK_BOARD': BOARD, 'FERRY_CLERK': CLERK})
        self.assertEqual(table.lookup('DOCK_BOARD'), 'DOCK_BOARD')
        self.assertIsNone(table.lookup('Brouillon'))
        self.assertEqual(table.patch({}), FRENCH)
        short, long = '亮。', '乘客听到检票员在远远的堤岸上呼唤最后一班航程。'
        partial = table.patch({'DOCK_BOARD': short})
        self.assertEqual(partial, FRENCH.replace(string_field(BOARD), string_field(short)))
        self.assertEqual(Catalog(partial).messages['FERRY_CLERK'], CLERK)
        both = table.patch({'FERRY_CLERK': long, 'DOCK_BOARD': short})
        self.assertEqual(both, partial.replace(string_field(CLERK), string_field(long)))
        self.assertEqual(Catalog(both).messages, {'DOCK_BOARD': short, 'FERRY_CLERK': long})
        for edits in ({'Brouillon': '草稿'}, {'DOCK_BOARD': '藏\0字'}, {'FERRY_CLERK': 0}):
            with self.assertRaises(ValueError):
                table.patch(edits)

    def test_repeated_text_keeps_its_own_key_and_never_replaces_a_key(self):
        repeated = Catalog(FRENCH).patch({'DOCK_BOARD': 'FERRY_CLERK', 'FERRY_CLERK': 'FERRY_CLERK'})
        result = Catalog(Catalog(repeated).patch({'FERRY_CLERK': '另一处。'}))
        self.assertEqual(result.messages, {'DOCK_BOARD': 'FERRY_CLERK', 'FERRY_CLERK': '另一处。'})

    def test_damaged_unknown_or_scripted_resources_are_rejected(self):
        unknown_class = FRENCH.replace(b'Translation\0', b'TranslatioX\0', 1)
        dictionary = struct.pack('<II', 26, 2)
        samples = [FRENCH[:-1], FRENCH + b'x', unknown_class,
                   FRENCH.replace(string_field('FERRY_CLERK'), string_field('DOCK_BOARD')),
                   FRENCH.replace(dictionary, struct.pack('<II', 26, 0xffffffff)),
                   FRENCH.replace(b'script\0', b'xcript\0'),
                   FRENCH[:-8] + struct.pack('<I', 24) + b'RSRC',
                   FRENCH.replace(string_field(BOARD), struct.pack('<I', 3) + b'\xff\xff\0')]
        for raw in samples:
            with self.subTest(raw=raw[-20:]), self.assertRaises(ValueError):
                load_catalog(raw)

    def test_optimized_cells_retain_their_numeric_hash_slots(self):
        table = load_catalog(ENGLISH)
        self.assertEqual(resource_type(ENGLISH), 'OptimizedTranslation')
        self.assertEqual(table.locale, 'en')
        slot = table.lookup('MOOR_TONIGHT')
        self.assertIsInstance(slot, int)
        self.assertEqual(dict(table.cells())[slot], 'The tide will turn after midnight.')
        self.assertEqual(dict(load_catalog(table.patch({slot: '潮水。'})).cells())[slot], '潮水。')

    def test_mixed_tables_use_the_keyed_table_to_find_conflicts_without_a_csv_or_script_literal(self):
        plain = FRENCH.replace(string_field('fr'), string_field('en'))
        plain = plain.replace(string_field('DOCK_BOARD'), string_field('MOOR_TONIGHT'))
        plain = Catalog(plain).patch({'FERRY_CLERK': 'The lighthouse keeper is waiting.'})
        names = ('harbour.en.translation', 'tower.en.translation')
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / names[0]).write_bytes(plain)
            (root / names[1]).write_bytes(ENGLISH)
            for order in (names, names[::-1]):
                config = '[internationalization]\nlocale/translations=PackedStringArray(' + ','.join(
                    '"res://' + name + '"' for name in order) + ')\n'
                collector = godot_native.formats.Collector(root, 'Godot', 'spans', 100)
                godot_gettext.collect(config, collector, worker)
                self.assertCountEqual([r['source'] for r in collector.rows], ['The lighthouse keeper is waiting.'] * 2)
                self.assertEqual({u['file'] for u in collector.units.values()}, set(names))
                self.assertEqual({(r['key'], r['file']) for r in collector.review},
                                 {('MOOR_TONIGHT', name) for name in names})
