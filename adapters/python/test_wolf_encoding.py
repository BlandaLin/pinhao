from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock

import worker
import wolf_encoding
import wolf_native
from test_support import cleanup_temporary
from test_wolf_maps import integer, make_game, sample_database, sample_map, string


def legacy_game_fixture(**fields):
    doc = {'Title': '旧版', 'MainFont': 'Test Font', 'SubFonts': ['補助', '', ''],
           'TitlePlus': 'Chapter menu', **fields}
    messages = 'StartUpMsg' in doc
    settings = integer(2) + b'\x10\x04' + integer(13 if messages else 9)
    for value in (doc['Title'], '0000-0000'):
        settings += string(value, 'cp932')
    settings += integer(3) + b'\x11\0\x33'
    for value in [doc['MainFont'], *doc['SubFonts'], '主人公.png', doc['TitlePlus']]:
        settings += string(value, 'cp932')
    if messages:
        for value in ('road.png', 'gauge.png', doc['StartUpMsg'], doc['TitleMsg']):
            settings += string(value, 'cp932')
    tail = b'protected settings and data'
    tail_start = 10 + len(settings) + 24
    trailer = struct.pack('<3I', tail_start + len(tail) - 1, 9, 2) + b'\x12\x34\x56\x78'
    trailer += struct.pack('<2I', tail_start + 2, tail_start + 4)
    return b'\0W\0\0OL\0FM\0' + settings + trailer + tail, doc


def legacy_game_obfuscate(plain):
    header = bytes.fromhex('564a4d000058c433e961')
    return header + wolf_encoding._legacy_game_xor(plain[10:], header)


class WolfLegacyGameEncodingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(cleanup_temporary, temporary)
        self.root = Path(temporary.name)
        self.rel = 'Data/BasicData/Game.dat'
        self.source, self.candidate = self.root / self.rel, self.root / 'candidate.dat'
        self.source.parent.mkdir(parents=True)
        self.plain, self.doc = legacy_game_fixture(StartUpMsg='冒険', TitleMsg='武器')
        self.original = legacy_game_obfuscate(self.plain)
        self.source.write_bytes(self.original)
        self.sha = worker.digest_file(self.source)
        self.codec = wolf_encoding.PINNED_BMP_CODEC
        pinned = mock.patch.object(wolf_encoding, 'LEGACY_GAME_SOURCE_SHA', self.sha)
        pinned.start()
        self.addCleanup(pinned.stop)
        self.record = self.registry()[self.rel]

    def registry(self, *, doc=None, codec=None, rel=None, sha=None):
        return wolf_encoding.registry(self.root, {rel or self.rel: sha or self.sha},
                                      codec or self.codec, ['Game.json'], doc or self.doc)

    def test_legacy_mask_matches_reference_bytes(self):
        header = bytes.fromhex('564a4d000058c433e961')
        payload = bytes.fromhex('140000001004')
        self.assertEqual(wolf_encoding._legacy_game_xor(payload, header).hex(), '140301011705')

    def test_exact_source_binding_control_sha_and_approved_field_readback(self):
        self.assertEqual(self.record, {'headerHex': self.original[:10].hex(), 'markerOffset': 9,
                                       'encoding': 'cp932', 'sha256': self.sha, 'codecSha256': self.codec,
                                       'legacyGameDat': True})
        self.assertEqual(wolf_encoding.capability('Game.json', {self.rel: self.record}), (self.rel, self.record))
        self.candidate.write_bytes(self.plain)
        wolf_encoding.reseal_legacy_game_dat(self.candidate, self.record, self.doc, self.source)
        self.assertEqual(worker.digest_file(self.candidate), self.sha)
        self.assertEqual(self.candidate.read_bytes(), self.original)
        changed, doc = legacy_game_fixture(MainFont='PinHao Chinese', TitlePlus='開始',
                                           StartUpMsg='開始の冒険', TitleMsg='武器を入手')
        self.candidate.write_bytes(changed)
        wolf_encoding.reseal_legacy_game_dat(self.candidate, self.record, doc, self.source)
        self.assertEqual(self.candidate.read_bytes(), legacy_game_obfuscate(changed))
        wolf_encoding.verify_legacy_game_dat(self.candidate, self.record, doc, self.source)
        self.assertEqual(self.source.read_bytes(), self.original)

    def test_unknown_truncated_pro_and_tampered_headers_cannot_bind(self):
        for label, header in (
            ('truncated', self.original[:9]),
            ('Pro', self.original[:1] + b'P' + self.original[2:10]),
            ('unknown', b'not a head'),
            ('non-seed', self.original[:3] + b'\x01' + self.original[4:10]),
            ('seed', self.original[:6] + bytes([self.original[6] ^ 1]) + self.original[7:10]),
        ):
            with self.subTest(label=label):
                raw = header if label == 'truncated' else header + self.original[10:]
                self.source.write_bytes(raw)
                if label == 'non-seed':
                    self.assertEqual(wolf_encoding._legacy_game_xor(raw[10:], header), self.plain[10:])
                sha = worker.digest_file(self.source)
                with mock.patch.object(wolf_encoding, 'LEGACY_GAME_SOURCE_SHA', sha):
                    with self.assertRaisesRegex(ValueError, 'encoding evidence is insufficient'):
                        wolf_encoding.capability('Game.json', self.registry(sha=sha))

    def test_physical_path_tool_source_digest_and_projection_are_bound(self):
        wrong = 'Data/Other/Game.dat'
        path = self.root / wrong
        path.parent.mkdir()
        path.write_bytes(self.original)
        with self.assertRaisesRegex(ValueError, 'encoding evidence is insufficient'):
            wolf_encoding.capability('Game.json', self.registry(rel=wrong))
        for records in (self.registry(codec='0' * 64), self.registry(sha='0' * 64)):
            with self.assertRaisesRegex(ValueError, 'encoding evidence is insufficient'):
                wolf_encoding.capability('Game.json', records)
        with self.assertRaisesRegex(ValueError, 'WolfTL projection'):
            self.registry(doc={**self.doc, 'MainFont': 'different'})
        self.source.write_bytes(self.original + b'\xff')
        with self.assertRaisesRegex(ValueError, 'verified original'):
            self.registry()

    def assert_reseal_rejected(self, raw, message, record=None, doc=None):
        self.candidate.write_bytes(raw)
        with self.assertRaisesRegex(ValueError, message):
            wolf_encoding.reseal_legacy_game_dat(self.candidate, record or self.record, doc or self.doc, self.source)
        self.assertEqual(self.candidate.read_bytes(), raw)

    def test_reseal_rejects_unverified_output_header_evidence_and_unrepresentable_characters(self):
        for header in (self.plain[:9], self.plain[:9] + b'U', self.original[:10]):
            self.assert_reseal_rejected(header + self.plain[10:], 'expected plaintext header')
        for key, wrong in (('codecSha256', '0' * 64), ('sha256', '0' * 64), ('headerHex', '00' * 10)):
            self.assert_reseal_rejected(self.plain, 'evidence does not match', record={**self.record, key: wrong})
        replacement, _ = legacy_game_fixture(MainFont='?', StartUpMsg='冒険', TitleMsg='武器')
        doc = {**self.doc, 'MainFont': '你'}
        self.assertEqual(wolf_encoding.losses(doc['MainFont'], 'cp932', self.codec),
                         [{'offset': 0, 'character': '你', 'codePoint': 'U+4F60'}])
        self.assert_reseal_rejected(replacement, 'WolfTL projection', doc=doc)

    def test_reseal_rejects_bad_lengths_terminator_marker_cp932_and_offsets(self):
        marker = b'0000-0000\0'
        offset = self.plain.index(marker)
        tail = self.plain.index(b'protected settings and data')
        invalid = {
            'field length': (offset - 4, b'\xff' * 4),
            'NUL terminator': (offset + len(marker) - 1, b'X'),
            'internal marker': (offset, b'9999'),
            'round-trip in CP932': (offset, b'\x81\x30'),
            'inconsistent internal offsets': (tail - 8, integer(0)),
            'protected fields or offsets': (tail - 8, integer(tail + 3)),
        }
        for message, (start, replacement) in invalid.items():
            with self.subTest(message=message):
                changed = self.plain[:start] + replacement + self.plain[start + len(replacement):]
                self.assert_reseal_rejected(changed, message)

    def test_reseal_rejects_protected_title_settings_and_tail(self):
        changed_title, doc = legacy_game_fixture(Title='New identity', StartUpMsg='冒険', TitleMsg='武器')
        self.assert_reseal_rejected(changed_title, 'protected fields', doc=doc)
        self.assert_reseal_rejected(self.plain[:14] + b'X' + self.plain[15:], 'protected fields')
        self.assert_reseal_rejected(self.plain[:-1] + b'X', 'protected fields')
        self.candidate.write_bytes(self.original[:3] + b'X' + self.original[4:])
        with self.assertRaisesRegex(ValueError, 'verified original header'):
            wolf_encoding.verify_legacy_game_dat(self.candidate, self.record, self.doc, self.source)

    def test_plain_headers_keep_exact_cp932_and_utf8_detection(self):
        for indicator, marker, encoding in ((b'\0', b'\0', 'cp932'), (b'\0', b'U', 'utf-8'),
                                             (b'\0', b'X', None), (b'\x01', b'\0', None)):
            with self.subTest(indicator=indicator, marker=marker):
                self.source.write_bytes(indicator + self.plain[1:9] + marker + self.plain[10:])
                record = self.registry(sha=worker.digest_file(self.source))[self.rel]
                self.assertEqual(record['encoding'], encoding)
                self.assertNotIn('legacyGameDat', record)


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


class WolfLegacyNativeTests(unittest.TestCase):
    def setUp(self):
        codec = wolf_native.executable(worker.ROOT)
        if not codec or worker.digest_file(codec) != wolf_encoding.PINNED_BMP_CODEC:
            self.skipTest('verified WolfTL codec is not configured')
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(cleanup_temporary, temporary)
        self.root = Path(temporary.name)
        self.game, self.work = self.root / 'game', self.root / 'work'
        self.rel = wolf_encoding.LEGACY_GAME_DAT
        make_game(self.game)
        # WolfTL's process-wide writer encoding also follows CommonEvent.dat.
        (self.game / self.rel).with_name('CommonEvent.dat').write_bytes(
            b'\0W\0\0OL\0FC\0\x8f' + integer(0) + b'\x8f')
        plain, _ = legacy_game_fixture(TitlePlus='Chapter menu', StartUpMsg='Starting', TitleMsg='Welcome')
        self.original = legacy_game_obfuscate(plain)
        (self.game / self.rel).write_bytes(self.original)
        self.source_sha = worker.native.sha(self.original)
        self.enterContext(mock.patch.object(wolf_encoding, 'LEGACY_GAME_SOURCE_SHA', self.source_sha))
        self.result = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(self.work)})
        self.evidence_args = {'workspaceDir': str(self.work), 'gameDir': str(self.game)}
        self.meta_path = self.work / 'technical/product-source.json'

    def build(self, changes=(), **options):
        rows = {row['targets'][0][0]: row for row in self.result['units'] if row['file'] == 'Game.json'}
        return worker.build({**self.evidence_args, 'outputDir': str(self.root / 'built'),
                             'translations': [{'legacyId': rows[field]['id'], 'translation': value}
                                              for field, value in changes], **options})

    def test_no_edit_reseals_real_codec_output_to_exact_source_sha(self):
        original_patch = wolf_native.patch_group
        original_reseal = wolf_encoding.reseal_legacy_game_dat
        stages = []

        def reseal(path, *args):
            self.assertEqual(wolf_encoding.header_evidence(path)['encoding'], 'cp932')
            original_reseal(path, *args)
            self.assertEqual(worker.digest_file(path), self.source_sha)
            stages.append(path.parents[3].name)

        with mock.patch.object(wolf_encoding, 'reseal_legacy_game_dat', side_effect=reseal), \
                mock.patch.object(wolf_native, 'patch_group', wraps=original_patch) as patch:
            self.build()
        self.assertEqual(stages, ['legacy-control'])
        self.assertEqual(patch.call_count, 1)
        self.assertEqual((self.root / 'built' / self.rel).read_bytes(), self.original)

    def test_approved_text_and_main_font_roundtrip_through_real_codec(self):
        from test_worker import font_fixture
        font = self.root / 'font.ttf'
        font_fixture(font)
        edits = {'TitlePlus': '開始', 'StartUpMsg': '冒険', 'TitleMsg': '武器'}
        self.build(edits.items(), fontPath=str(font))
        built, output = self.root / 'built', self.root / 'output'
        with mock.patch.object(wolf_native, 'patch_font', wraps=wolf_native.patch_font) as patch:
            worker.assemble({**self.evidence_args, 'buildDir': str(built), 'outputDir': str(output), 'fontPath': str(font)})
        patch.assert_not_called()
        physical = output / self.rel
        self.assertEqual(physical.read_bytes()[:10], self.original[:10])
        self.assertNotEqual(physical.read_bytes(), self.original)
        self.assertEqual((self.game / self.rel).read_bytes(), self.original)
        reread = self.root / 'reread'
        wolf_native.map_projection(wolf_native.executable(worker.ROOT), output / 'Data', reread, 'create', worker)
        before = worker.native.read(self.work / 'baseline/Game.json')
        self.assertEqual(worker.native.read(reread / 'dump/Game.json'),
                         {**before, **edits, 'MainFont': worker.font_family(font)})

    def test_failed_no_edit_sha_blocks_the_changed_codec_pass(self):
        original_patch = wolf_native.patch_group
        original_reseal = wolf_encoding.reseal_legacy_game_dat

        def inject_failure(path, *args):
            original_reseal(path, *args)
            path.write_bytes(path.read_bytes() + b'\0')

        with mock.patch.object(wolf_encoding, 'reseal_legacy_game_dat', side_effect=inject_failure), \
                mock.patch.object(wolf_native, 'patch_group', wraps=original_patch) as patch:
            with self.assertRaisesRegex(ValueError, 'does not round-trip byte-for-byte'):
                self.build([('TitlePlus', '開始')])
        self.assertEqual(patch.call_count, 1)
        self.assertFalse((self.root / 'built').exists())

    def test_assemble_only_font_rejects_non_seed_header_tampering_at_delivery(self):
        from test_worker import font_fixture
        font = self.root / 'font.ttf'
        font_fixture(font)
        self.build()
        built, output = self.root / 'built', self.root / 'output'
        worker.assemble({**self.evidence_args, 'buildDir': str(built), 'outputDir': str(output), 'fontPath': str(font)})
        physical = output / self.rel
        raw = physical.read_bytes()
        self.assertEqual(raw[:10], self.original[:10])
        self.assertNotEqual(raw, self.original)
        physical.write_bytes(raw[:1] + bytes([raw[1] ^ 1]) + raw[2:])
        with self.assertRaisesRegex(ValueError, 'original header'):
            wolf_native.verify_delivery(self.work, built, output, wolf_native.executable(worker.ROOT), worker,
                                        self.game, font)

    def test_font_receipt_cannot_replace_native_readback(self):
        from test_worker import font_fixture
        font = self.root / 'font.ttf'
        font_fixture(font)
        self.build()
        built, output = self.root / 'built', self.root / 'output'
        receipt_path = built / 'build-report.json'
        receipt = worker.native.read(receipt_path)
        receipt['font'] = {'family': worker.font_family(font)}
        worker.json_write(receipt_path, receipt)
        with self.assertRaisesRegex(ValueError, 'does not match the selected font family'):
            worker.assemble({**self.evidence_args, 'buildDir': str(built), 'outputDir': str(output), 'fontPath': str(font)})

    def test_unrepresentable_game_text_refuses_delivery_and_reports_exact_position(self):
        with self.assertRaises(ValueError) as caught:
            self.build([('TitlePlus', '武器这')])
        self.assertEqual(caught.exception.code, 'WOLF_TEXT_ENCODING')
        issue, = caught.exception.rejectedTranslations
        self.assertEqual((issue['physicalFile'], issue['pointer'], issue['resourceSha256']),
                         (self.rel, '/TitlePlus', self.source_sha))
        self.assertEqual(issue['characters'], [dict(offset=2, editorOffset=2, character='这', codePoint='U+8FD9')])
        self.assertFalse((self.root / 'built').exists())

    def test_registry_upgrade_requires_exact_old_evidence_and_verified_frozen_bytes(self):
        metadata = worker.native.read(self.meta_path)
        records = metadata['wolfResources']
        record = records[self.rel]
        self.assertTrue(record['legacyGameDat'])
        previous = {**record, 'encoding': None}
        del previous['legacyGameDat']
        metadata['wolfResources'] = {**records, self.rel: previous}
        worker.json_write(self.meta_path, metadata)
        frozen = self.work / 'native-baseline' / self.rel
        frozen.write_bytes(self.original[:1] + bytes([self.original[1] ^ 1]) + self.original[2:])
        with self.assertRaisesRegex(ValueError, 'baseline changed'):
            worker.wolf_evidence(self.evidence_args)
        self.assertEqual(worker.native.read(self.meta_path), metadata)
        frozen.write_bytes(self.original)
        self.assertEqual(worker.wolf_evidence(self.evidence_args)['wolfResources'], records)
        self.assertEqual(worker.native.read(self.meta_path)['wolfResources'], records)
        for key, bad in [('headerHex', 'ab' * 10), ('sha256', '0' * 64), ('codecSha256', '1' * 64)]:
            with self.subTest(key=key):
                altered = {**metadata, 'wolfResources': {**records, self.rel: {**record, key: bad}}}
                worker.json_write(self.meta_path, altered)
                with self.assertRaisesRegex(ValueError, 'encoding evidence changed'):
                    self.build([('TitlePlus', '開始')])
                self.assertEqual(worker.native.read(self.meta_path), altered)
                self.assertFalse((self.root / 'built').exists())


if __name__ == '__main__':
    unittest.main()
