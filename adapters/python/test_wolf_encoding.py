from pathlib import Path
import tempfile
import unittest
from unittest import mock

import worker
import wolf_native
from test_support import cleanup_temporary
from test_wolf_maps import make_game, sample_database, sample_map


class WolfEncodingReadbackTests(unittest.TestCase):
    def test_exported_json_is_registered_as_an_additional_read_source(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            game, work, codec = root / 'game', root / 'work', root / 'codec.exe'
            native = game / 'Data' / 'BasicData' / 'Game.dat'
            native.parent.mkdir(parents=True)
            native.write_bytes(b'neutral native baseline')
            codec.write_bytes(b'codec identity only; not executed')

            def exported(_exe, _source, output, operation):
                self.assertEqual(operation, 'create')
                worker.json_write(output / 'dump' / 'Game.json', {'TitlePlus': 'A visible title.'})

            with mock.patch.object(wolf_native, 'tool', side_effect=exported):
                result = wolf_native.extract(game, work, codec, worker)
            metadata = worker.native.read(work / 'technical' / 'product-source.json')
            self.assertEqual(metadata['additionalSourceRoots'], [str((work / 'baseline').resolve())])
            self.assertTrue((work / 'baseline' / 'Game.json').is_file())
            self.assertFalse((game / 'Game.json').exists())
            self.assertEqual(len(result['units']), 1)

    def test_an_unbound_json_difference_cannot_authorize_a_text_exception(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            expected, actual = root / 'expected', root / 'actual'
            worker.json_write(expected / 'Map.json', {'text': '汉化测试', 'state': 1})
            worker.json_write(actual / 'Map.json', {'text': '?化??', 'state': 1})
            with self.assertRaisesRegex(ValueError, 'protected structure') as caught:
                wolf_native.verify_dump(expected, actual)
            self.assertNotEqual(getattr(caught.exception, 'code', None), 'WOLF_TEXT_ENCODING')
            worker.json_write(actual / 'Map.json', {'text': '?化??', 'state': 2})
            with self.assertRaisesRegex(ValueError, 'protected structure'):
                wolf_native.verify_dump(expected, actual)

    def test_unicode_route_and_unrelated_structure_keep_original_validation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            expected, actual = root / 'expected', root / 'actual'
            value = {'text': '汉化测试', 'state': 1}
            worker.json_write(expected / 'Map.json', value)
            worker.json_write(actual / 'Map.json', value)
            wolf_native.verify_dump(expected, actual)
            worker.json_write(actual / 'Map.json', {**value, 'state': 2})
            with self.assertRaisesRegex(ValueError, 'protected structure'):
                wolf_native.verify_dump(expected, actual)


@unittest.skipUnless(wolf_native.executable(worker.ROOT), 'fixed WolfTL codec is not configured')
class WolfResourceEncodingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(cleanup_temporary, temporary)
        self.root = Path(temporary.name)
        self.game, self.work = self.root / 'game', self.root / 'work'
        make_game(self.game)
        self.harbor = 'Data/MapData/Harbor/Arrival.mps'
        self.tower = 'Data/MapData/Tower/Arrival.mps'
        self.database = 'Data/BasicData/Items.dat'
        self.schema = 'Data/BasicData/Items.project'
        (self.game / self.harbor).write_bytes(sample_map('港@12?', 'cp932'))
        for file, data in zip((self.database, self.schema), sample_database('地図', 'cp932')):
            (self.game / file).write_bytes(data)
        self.snapshot = {p.relative_to(self.game): p.read_bytes() for p in self.game.rglob('*') if p.is_file()}
        result = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(self.work)})
        self.units = {row['source']: row for row in result['units']}
        self.meta_path = self.work / 'technical/product-source.json'

    def build(self, changes, name='built', **options):
        return worker.build({'workspaceDir': str(self.work), 'outputDir': str(self.root / name),
                             'translations': [{'legacyId': self.units[key]['id'], 'translation': value}
                                              for key, value in changes.items()], **options})

    def test_per_resource_headers_pair_digests_and_lossless_mixed_delivery(self):
        records = worker.native.read(self.meta_path)['wolfResources']
        codec_hash = worker.digest_file(wolf_native.executable(worker.ROOT))
        for rel, encoding in ((self.harbor, 'cp932'), (self.tower, 'utf-8'),
                              (self.database, 'cp932'), (self.schema, 'cp932')):
            self.assertEqual(records[rel]['encoding'], encoding)
            self.assertEqual(records[rel]['sha256'], worker.digest_file(self.game / rel))
            self.assertEqual(records[rel]['codecSha256'], codec_hash)
        self.assertEqual(records[self.database]['pairedFile'], self.schema)
        self.assertEqual(records[self.database]['pairSha256'], records[self.schema]['sha256'])
        self.assertEqual(records[self.schema]['pairedFile'], self.database)
        self.build({'港{{CTRL0001}}?': '東京{{CTRL0001}}?', 'The lamp is lit.': '汉字?',
                    '地図': '日本語?'})
        built = self.root / 'built'
        self.assertEqual((built / self.harbor).read_bytes(), sample_map('東京@12?', 'cp932'))
        self.assertEqual((built / self.tower).read_bytes(), sample_map('汉字?'))
        self.assertEqual((built / self.database).read_bytes(), sample_database('日本語?', 'cp932')[0])
        for rel in ('Data/BasicData/Game.dat', 'Data/BasicData/CommonEvent.dat', self.schema):
            self.assertEqual((built / rel).read_bytes(), self.snapshot[Path(rel)])
        self.assertTrue(all((self.game / rel).read_bytes() == raw for rel, raw in self.snapshot.items()))

    def test_restored_codepoint_offsets_and_database_location_survive_font_selection(self):
        from test_worker import font_fixture
        font = self.root / 'font.ttf'
        font_fixture(font)
        changes = {'地図': '汉?', '港{{CTRL0001}}?': '港{{CTRL0001}}〜𠀀汉汉?', 'The lamp is lit.': '汉𠀀?'}
        with self.assertRaises(ValueError) as caught:
            self.build(changes, fontPath=str(font))
        self.assertEqual(caught.exception.code, 'WOLF_TEXT_ENCODING')
        problems = {entry['physicalFile']: entry for entry in caught.exception.rejectedTranslations}
        self.assertEqual(set(problems), {self.harbor, self.database, self.tower})
        for rel, source in ((self.harbor, '港{{CTRL0001}}?'), (self.database, '地図')):
            self.assertEqual(problems[rel]['legacyId'], self.units[source]['id'])
            self.assertEqual(problems[rel]['targets'], self.units[source]['targets'])
            self.assertEqual(problems[rel]['file'], self.units[source]['file'])
            self.assertEqual(problems[rel]['resourceSha256'], worker.digest_file(self.game / rel))
        self.assertEqual(problems[self.database]['pointer'], '/types/0/data/0/data/0/value')
        self.assertEqual(problems[self.harbor]['pointer'], '/events/0/pages/0/list/0/stringArgs/0')
        def positions(rel):
            return [(c['offset'], c['character'], c['codePoint']) for c in problems[rel]['characters']]
        self.assertEqual(positions(self.database), [(0, '汉', 'U+6C49')])
        self.assertEqual(positions(self.tower), [(1, '𠀀', 'U+20000')])
        self.assertEqual(positions(self.harbor), [(4, '〜', 'U+301C'), (5, '𠀀', 'U+20000'),
                                                (6, '汉', 'U+6C49'), (7, '汉', 'U+6C49')])
        self.assertEqual(problems[self.harbor]['characters'][0]['roundtrip'], '～')
        self.assertEqual([c['editorOffset'] for c in problems[self.harbor]['characters']], [13, 14, 15, 16])
        self.assertFalse((self.root / 'built').exists())

    def test_old_workspace_reprobes_only_a_verified_frozen_baseline(self):
        metadata = worker.native.read(self.meta_path)
        expected = metadata.pop('wolfResources')
        worker.json_write(self.meta_path, metadata)
        args = {'workspaceDir': str(self.work), 'gameDir': str(self.game)}
        frozen = self.work / 'native-baseline' / self.harbor
        frozen.write_bytes(self.snapshot[Path(self.harbor)] + b'x')
        with self.assertRaisesRegex(ValueError, 'baseline changed'):
            worker.wolf_evidence(args)
        self.assertNotIn('wolfResources', worker.native.read(self.meta_path))
        frozen.write_bytes(self.snapshot[Path(self.harbor)])
        self.assertEqual(worker.wolf_evidence(args)['wolfResources'], expected)
        self.assertEqual(worker.native.read(self.meta_path)['wolfResources'], expected)

    def test_mismatched_native_headers_and_unpaired_schema_cannot_authorize_edit(self):
        import wolf_encoding
        basic = self.root / 'probe/Data/BasicData'
        basic.mkdir(parents=True)
        game = basic / 'Game.dat'
        # A Unicode marker in the wrong slot is neither accepted native header.
        game.write_bytes(b'\0W\0\0OLUFMU')
        schema = basic / 'Orphan.project'
        schema.write_bytes(sample_database('地図', 'cp932')[1])
        hashes = {p.relative_to(self.root / 'probe').as_posix(): worker.digest_file(p) for p in (game, schema)}
        records = wolf_encoding.registry(self.root / 'probe', hashes, '0' * 64, ['Game.json', 'db/Orphan.json'])
        self.assertIsNone(records['Data/BasicData/Game.dat']['encoding'])
        self.assertIsNone(records['Data/BasicData/Orphan.project']['encoding'])
        for file in ('Game.json', 'db/Orphan.json'):
            with self.assertRaisesRegex(ValueError, 'encoding evidence is insufficient'):
                wolf_encoding.capability(file, records)

    def test_native_structure_corruption_precedes_simultaneous_text_loss(self):
        original_patch = wolf_native.patch_group
        def changed_event(exe, baseline, dump, stage, selected, helpers):
            output = original_patch(exe, baseline, dump, stage, selected, helpers)
            if stage.name == 'cp932':
                file = output / 'MapData/Harbor/Arrival.mps'
                raw = file.read_bytes()
                event = b'\x6f\x39\x30\0\0'
                offset = raw.index(event) + len(event)
                file.write_bytes(raw[:offset] + b'\x01' + raw[offset + 1:])
            return output
        with mock.patch.object(wolf_native, 'patch_group', side_effect=changed_event):
            with self.assertRaisesRegex(ValueError, 'protected structure') as caught:
                self.build({'地図': '汉?', '港{{CTRL0001}}?': '東京{{CTRL0001}}?'})
        self.assertNotEqual(getattr(caught.exception, 'code', None), 'WOLF_TEXT_ENCODING')
        self.assertFalse((self.root / 'built').exists())

    def test_changed_pair_or_source_baseline_takes_precedence_over_an_encoding_error(self):
        for rel in (self.schema, self.harbor):
            with self.subTest(file=rel):
                frozen = self.work / 'native-baseline' / rel
                original = frozen.read_bytes()
                frozen.write_bytes(original + b'x')
                with self.assertRaises(ValueError) as caught:
                    self.build({'地図': '汉?'})
                self.assertNotEqual(getattr(caught.exception, 'code', None), 'WOLF_TEXT_ENCODING')
                self.assertIn(Path(rel).name, str(caught.exception))
                self.assertFalse((self.root / 'built').exists())
                frozen.write_bytes(original)


if __name__ == '__main__':
    unittest.main()
