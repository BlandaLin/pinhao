"""Regression inputs exported by the official Godot 4.4.1 spreadsheet importer."""
import base64
from pathlib import Path
import struct
import tempfile
import unittest
import zlib

import worker
import godot_gettext
import godot_native
import godot_spreadsheet
from godot_optimized import Catalog, decode_string


# Vigie's two English messages. Only their hash slots survive the CSV export.
ENGLISH = zlib.decompress(base64.b64decode(
    b'eJwLCg5yZoACFihmA2JRIPYvKMnMzaxKTQkpSswrzkksyczPg6llYAbibW39i/dZKhQzkAA4gFgCiItSi/NLi'
    b'5JT43PykxNz4kvy44uTU/NSGfiQ5fISc1MZOIEiuanFxYnpqcUM7EAOWEcqAzeQmZFYnBFfkpgE5PICuUmlyd'
    b'mpJVABkE3FJUWZeekQbcXJRZkFJWBHMAKxMswkK319bD6NL8o3Na1g0GSEuBtngMBCTQGIWYH4PxJggIYmK1S'
    b'eB2o3CO9os00FGSoOdQtMfOP5lRowC5Wg+uWBWAeIPc5yWAsJRscz/Mt+fcG75Jq+W94/Bg++t9yOH7YwT9Nk'
    b'0dlR/ZYTqIQZKMwONS8IGMMAqOBqeQ=='))
TIDE = 'The tide will turn after midnight.'
KEEPER = 'The lighthouse keeper is waiting.'
MARKER = '[remap]\nimporter="csv_translation"\n[deps]\ndest_files=["res://ui.en.translation"]\n'


def values(catalog):
    return {slot: decode_string(catalog.pool[at:at + stored], size)
            for slot, (at, stored, size) in catalog.slots.items()}


class CompiledSpreadsheetTests(unittest.TestCase):
    def test_original_hashes_and_untouched_messages_survive_anonymous_edits(self):
        original = Catalog(ENGLISH)
        self.assertEqual(original.locale, 'en')
        tide, keeper = (original.lookup(key) for key in ('MOOR_TONIGHT', 'BEACON_WATCH'))
        self.assertEqual(values(original), {tide: TIDE, keeper: KEEPER})
        self.assertIsNone(original.lookup('<!MissingKey:0:' + TIDE + '>'))
        self.assertEqual(original.patch({}), ENGLISH)
        updated = Catalog(original.patch({tide: '等到半夜。'}))
        self.assertEqual((updated.lookup('MOOR_TONIGHT'), updated.lookup('BEACON_WATCH')), (tide, keeper))
        self.assertEqual(values(updated), {tide: '等到半夜。', keeper: KEEPER})
        self.assertEqual(updated.pool[:len(original.pool)], original.pool)
        for edits in ({-1: 'bad'}, {keeper: 'embedded\0nul'}):
            with self.assertRaises(ValueError):
                original.patch(edits)

    def test_rejects_unbound_arrays_malformed_compression_and_script_properties(self):
        original = Catalog(ENGLISH)
        raw = bytearray(ENGLISH)
        struct.pack_into('<I', raw, original.bucket_start, len(raw))
        for sample in (raw, ENGLISH[:-1], ENGLISH.replace(b'script\0', b'branch\0')):
            with self.assertRaises(ValueError):
                Catalog(sample)
        for sample in (b'\xfe', b'\xff\x02Hi', b'\x00'):
            with self.assertRaises(ValueError):
                decode_string(sample, 8)

    def test_registered_cells_competing_gettext_and_draft_keep_their_owners(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for name in ('ui.en.translation', 'draft.en.translation'):
                (root / name).write_bytes(ENGLISH)
            (root / 'en.po').write_text('msgid ""\nmsgstr ""\n"Language: en\\n"\n\n'
                                       'msgid "BEACON_WATCH"\nmsgstr "A different keeper"\n', encoding='utf-8')
            config = '[internationalization]\nlocale/translations=PackedStringArray("res://ui.en.translation","res://en.po")\n'
            collector = godot_native.formats.Collector(root, 'Godot', 'spans', 100)
            bound = godot_gettext.collect(config, collector, worker)
            self.assertEqual([row['source'] for row in collector.rows], [TIDE])
            self.assertNotIn('key', collector.rows[0]['context'])
            self.assertIn(('BEACON_WATCH', ''), bound)
            self.assertEqual({r['file'] for r in collector.review}, {'ui.en.translation', 'en.po'})
            self.assertNotIn('draft.en.translation', collector.files)

    def test_source_only_workbook_survives_import_metadata_without_compiled_resources(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            sheet = root / 'ui.csv'
            sheet.write_text('key,en\nMOOR_TONIGHT,' + TIDE + '\n', encoding='utf-8')
            (root / 'ui.csv.import').write_text(MARKER, encoding='utf-8')
            (root / 'saves').mkdir()
            (root / 'saves/memory.csv').write_text('key,en\nPRIVATE,A private note.\n', encoding='utf-8')
            (root / 'saves/memory.csv.import').write_text(MARKER, encoding='utf-8')
            collector = godot_native.formats.Collector(root, 'Godot', 'spans', 100)
            skipped, known = godot_spreadsheet.spreadsheet_sources(root, worker)
            self.assertEqual((skipped, known), (set(), set()))
            messages = {}
            self.assertEqual(godot_native.translation_tables(root, messages, collector, (), skipped,
                                                             excluded=worker.excluded), {'MOOR_TONIGHT': TIDE})
            (root / 'ui.en.translation').write_bytes(ENGLISH)
            skipped, known = godot_spreadsheet.spreadsheet_sources(root, worker)
            self.assertEqual(known, {'MOOR_TONIGHT'})
            self.assertEqual(godot_native.translation_tables(root, {}, collector, (), skipped,
                                                             excluded=worker.excluded), {})

    def test_aliases_share_one_slot_but_coincident_phrasing_keeps_two_slots(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            original = Catalog(ENGLISH)
            keeper = original.lookup('BEACON_WATCH')
            (root / 'en.translation').write_bytes(original.patch({keeper: TIDE}))
            config = '[internationalization]\nlocale/translations=PackedStringArray("res://en.translation")\n'
            collector = godot_native.formats.Collector(root, 'Godot', 'spans', 100)
            contexts = {('BEACON_WATCH', context) for context in ('', 'gate', 'stairs')}
            bound = godot_gettext.collect(config, collector, worker, identities=contexts)
            self.assertTrue(contexts <= bound)
            self.assertEqual([row['source'] for row in collector.rows], [TIDE, TIDE])
            self.assertEqual({u['targets'][0][0] for u in collector.units.values()}, set(original.slots))
            patched = Catalog((root / 'en.translation').read_bytes()).patch({keeper: '另一句。'})
            self.assertEqual(values(Catalog(patched)), {keeper: '另一句。', original.lookup('MOOR_TONIGHT'): TIDE})

    def test_context_collision_stays_under_review_for_all_aliases_of_that_cell(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'en.translation').write_bytes(ENGLISH)
            (root / 'en.po').write_text('msgid ""\nmsgstr ""\n"Language: en\\n"\n\n'
                                       'msgctxt "gate"\nmsgid "BEACON_WATCH"\nmsgstr "A different keeper."\n',
                                       encoding='utf-8')
            config = '[internationalization]\nlocale/translations=PackedStringArray("res://en.translation","res://en.po")\n'
            collector = godot_native.formats.Collector(root, 'Godot', 'spans', 100)
            godot_gettext.collect(config, collector, worker, identities={('BEACON_WATCH', 'stairs')})
            self.assertEqual([r['source'] for r in collector.rows], [TIDE])
            self.assertEqual({(r['file'], r['context']) for r in collector.review},
                             {('en.translation', 'gate'), ('en.po', 'gate')})
