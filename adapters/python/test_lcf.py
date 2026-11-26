"""Synthetic LCF native encoding, complete-message and native output tests."""
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest import mock
import xml.etree.ElementTree as ET

import worker
import lcf_native as lcf


def make_game(root, exe, engine, identified=True):
    game = root / 'game'
    game.mkdir()
    fields = ('<version>1</version>' if engine == '2k' else
              '<system><System><ldb_id>2003</ldb_id></System></system>'
              '<classes><Class id="1"><name>Neutral Class</name></Class></classes>')
    for index, (fixture, name) in enumerate((('lcf-neutral.edb', 'RPG_RT.ldb'), ('lcf-neutral.emu', 'Map0001.lmu'))):
        source = worker.ROOT / 'adapters' / 'fixtures' / fixture
        raw = source.read_text(encoding='utf-8').replace('Neutral first line.', 'こんにちは。')
        if identified and source.suffix == '.edb':
            raw = raw.replace('</Database>', fields + '</Database>')
        staged = root / ('fixture' + source.suffix)
        staged.write_text(raw, encoding='utf-8')
        built = lcf.convert(exe, staged, root / ('fixture%d' % index), '932', engine)
        shutil.copyfile(built, game / name)
    (game / 'RPG_RT.exe').write_bytes(b'neutral launcher, not executable')
    (game / 'Save01.lsd').write_bytes(b'private neutral save')
    return game


class LcfNativeTests(unittest.TestCase):
    def setUp(self):
        self.exe = lcf.executable(worker.ROOT)
        if not self.exe:
            self.skipTest('liblcf native codec is not installed')
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        if hasattr(self, 'temp'):
            self.temp.cleanup()

    def fixture(self, engine, identified=True):
        return make_game(self.root, self.exe, engine, identified)

    def pipeline(self, engine):
        game = self.fixture(engine)
        source_hash = {rel: worker.digest_file(path) for rel, path in worker.files_in(game)}
        work, built = self.root / 'work', self.root / 'built'
        detected = worker.probe({'gameDir': str(game)})
        self.assertEqual((detected['lcfEngine'], detected['lcfEngineSource']), (engine, 'database'))
        self.assertIn('= 1' if engine == '2k' else '= 2003', detected['lcfEngineEvidence'])
        with mock.patch.object(lcf.subprocess, 'run', wraps=lcf.subprocess.run) as codec:
            extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        for call in codec.call_args_list:
            self.assertEqual(call.args[0][1:4], ['--' + engine, '--encoding', '932'])
        self.assertEqual(codec.call_count, 2)
        metadata = worker.native.read(work / 'technical' / 'product-source.json')
        for key in ('lcfEngine', 'lcfEngineSource', 'lcfEngineEvidence'):
            self.assertEqual(metadata[key], detected[key])
            self.assertEqual(extracted[key], detected[key])
        self.assertEqual(metadata['additionalSourceRoots'], [str((work / 'baseline').resolve())])
        self.assertTrue((work / 'baseline' / 'RPG_RT.ldb.json').is_file())
        message = next(row for row in extracted['units'] if row['kind'] == 'dialogue')
        self.assertEqual(message['source'], '\u3053\u3093\u306b\u3061\u306f\u3002{{LINE0001}}Neutral second line.')
        report = worker.roundtrip({'workspaceDir': str(work)})
        self.assertTrue(report['nativeSemanticRoundtrip'])
        changes = [{'legacyId': message['id'], 'translation': '\u4f60\u597d{{LINE0001}}\u6b22\u8fce'}]
        with mock.patch.object(lcf.subprocess, 'run', wraps=lcf.subprocess.run) as codec:
            built_report = worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': changes})
        for call in codec.call_args_list:
            self.assertEqual(call.args[0][1:4], ['--' + engine, '--encoding', '936'])
        self.assertEqual(codec.call_count, 4)
        self.assertEqual(built_report['encoding'], '936')
        mapped = lcf.convert(self.exe, built / 'Map0001.lmu', self.root / 'verify936', '936', engine)
        doc = ET.parse(mapped).getroot()
        strings = [entry.text or '' for entry in doc.iter('string')]
        self.assertEqual(strings[:2], ['\u4f60\u597d', '\u6b22\u8fce'])
        actor = lcf.convert(self.exe, built / 'RPG_RT.ldb', self.root / 'verify-db', '936', engine)
        database = ET.parse(actor)
        self.assertEqual(database.findtext('.//Actor/initial_level'), '3')
        if engine == '2k':
            self.assertEqual(database.findtext('./Database/version'), '1')
            self.assertIsNone(database.find('.//Class'))
        else:
            self.assertEqual(database.findtext('.//System/ldb_id'), '2003')
            self.assertEqual(database.findtext('.//Class/name'), 'Neutral Class')
        output = self.root / 'output'
        result = worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(output)})
        self.assertFalse((output / 'Save01.lsd').exists())
        self.assertTrue((output / 'RPG_RT.ldb').is_file())
        self.assertEqual(result['encoding'], '936')
        self.assertTrue(result['warnings'])
        self.assertEqual(source_hash, {rel: worker.digest_file(path) for rel, path in worker.files_in(game)})

    def test_rpg2000_full_native_data_pipeline(self):
        self.pipeline('2k')

    def test_rpg2003_full_native_data_pipeline(self):
        self.pipeline('2k3')

    def test_unconfirmed_database_requires_selection_and_keeps_codepage_independent(self):
        game = self.fixture('2k', identified=False)
        (game / 'RPG_RT.ini').write_text('[EasyRPG]\nEncoding=1252\n', encoding='utf-8')
        self.assertEqual(lcf.source_encoding(game, {}), '1252')
        probe = worker.probe({'gameDir': str(game)})
        self.assertEqual(probe['lcfEngineSource'], 'unconfirmed')
        self.assertNotIn('lcfEngine', probe)
        work = self.root / 'work'
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'sourceEncoding': '932'}
        for selection, code in (({}, 'LCF_ENGINE_UNCONFIRMED'), ({'lcfEngine': 'other'}, 'LCF_ENGINE_INVALID')):
            with self.assertRaises(worker.WorkerError) as error:
                worker.extract({**args, **selection})
            self.assertEqual(error.exception.code, code)
            self.assertFalse(work.exists())
        result = worker.extract({**args, 'lcfEngine': '2k'})
        self.assertEqual((result['lcfEngine'], result['lcfEngineSource'], result['sourceEncoding']),
                         ('2k', 'explicit', '932'))

    def test_explicit_selection_conflicting_with_native_database_stops_before_projection(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        with self.assertRaisesRegex(worker.WorkerError, '2k.*2k3.*System.ldb_id') as error:
            worker.extract({'gameDir': str(game), 'workspaceDir': str(work), 'lcfEngine': '2k'})
        self.assertEqual(error.exception.code, 'LCF_ENGINE_CONFLICT')
        self.assertFalse(work.exists())

    def test_conflicting_native_database_features_remain_unconfirmed(self):
        from assist_legacy import ber, lcf_header
        game = self.fixture('2k3')
        database = game / 'RPG_RT.ldb'
        header, tables = lcf_header(database.read_bytes(), b'LcfDataBase')
        tables.set(0x1A, ber(1))
        database.write_bytes(header + tables.dump())
        result = worker.probe({'gameDir': str(game)})
        self.assertNotIn('lcfEngine', result)
        self.assertEqual(result['lcfEngineSource'], 'unconfirmed')
        self.assertIn('System.ldb_id', result['lcfEngineEvidence'])
        with self.assertRaisesRegex(worker.WorkerError, '特征冲突'):
            worker.extract({'gameDir': str(game), 'workspaceDir': str(self.root / 'work'), 'lcfEngine': '2k3'})
        self.assertFalse((self.root / 'work').exists())

    def test_2003_tables_are_native_evidence_without_the_system_marker(self):
        from assist_legacy import Chunks, lcf_header
        game = self.fixture('2k3')
        database = game / 'RPG_RT.ldb'
        header, tables = lcf_header(database.read_bytes(), b'LcfDataBase')
        for tag, name in ((0x1D, 'battlecommands'), (0x1E, 'classes'), (0x20, 'battleranimations')):
            with self.subTest(table=name):
                only_table = Chunks(b'')
                only_table.set(tag, tables.get(tag))
                database.write_bytes(header + only_table.dump())
                result = worker.probe({'gameDir': str(game)})
                self.assertEqual(result['lcfEngine'], '2k3')
                self.assertIn('Database.' + name, result['lcfEngineEvidence'])

    def test_legacy_reprojection_preserves_accepted_rows_and_never_rewrites_work(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        path = work / 'technical' / 'product-source.json'
        metadata = worker.native.read(path)
        for key in ('lcfEngine', 'lcfEngineSource', 'lcfEngineEvidence'):
            del metadata[key]
        worker.json_write(path, metadata)
        _, sheets = worker.native.load_work(work)
        name = next(name for name, sheet in sheets.items() if any(row['source'] == 'Neutral Actor' for row in sheet['units']))
        sheet_path = work / 'editable' / name
        sheet = worker.native.read(sheet_path)
        accepted = next(row for row in sheet['units'] if row['source'] == 'Neutral Actor')
        accepted['translation'] = '已定稿'
        worker.json_write(sheet_path, sheet)
        before = {rel: worker.digest_file(file) for rel, file in worker.files_in(work)}
        self.assertEqual(worker.validate({'workspaceDir': str(work)})['lcfEngineSource'], 'legacy-unconfirmed')
        roundtrip = worker.roundtrip({'workspaceDir': str(work)})
        self.assertEqual((roundtrip['lcfEngine'], roundtrip['lcfEngineSource']), ('2k3', 'legacy-unconfirmed'))
        result = worker.build({'workspaceDir': str(work), 'outputDir': str(self.root / 'built')})
        self.assertEqual((result['lcfEngineSource'], result['changed']), ('legacy-unconfirmed', 1))
        delivered = lcf.convert(self.exe, self.root / 'built' / 'RPG_RT.ldb', self.root / 'read-legacy', '936', '2k3')
        self.assertEqual(ET.parse(delivered).findtext('.//Actor/name'), '已定稿')
        self.assertEqual(before, {rel: worker.digest_file(file) for rel, file in worker.files_in(work)})
        for mode, code in (('other', 'LCF_ENGINE_INVALID'), (None, 'LCF_ENGINE_INVALID'), ('2k', 'LCF_ENGINE_CONFLICT')):
            worker.json_write(path, {**metadata, 'lcfEngine': mode})
            with self.assertRaisesRegex(worker.WorkerError, '保留原工作台及人工定稿') as error:
                worker.build({'workspaceDir': str(work), 'outputDir': str(self.root / 'rejected')})
            self.assertEqual(error.exception.code, code)
            self.assertFalse((self.root / 'rejected').exists())
            self.assertEqual(worker.digest_file(sheet_path), before[sheet_path.relative_to(work).as_posix()])

    def test_legacy_mode_must_reproduce_the_frozen_projection(self):
        game = self.fixture('2k', identified=False)
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work), 'lcfEngine': '2k'})
        path = work / 'technical' / 'product-source.json'
        metadata = worker.native.read(path)
        del metadata['lcfEngine']
        del metadata['lcfEngineSource']
        worker.json_write(path, metadata)
        before = {rel: worker.digest_file(file) for rel, file in worker.files_in(work)}
        for verify in (worker.validate, worker.roundtrip):
            with self.assertRaisesRegex(worker.WorkerError, '2k3 重投影与冻结投影不一致'):
                verify({'workspaceDir': str(work)})
        self.assertEqual(before, {rel: worker.digest_file(file) for rel, file in worker.files_in(work)})

    def teleport_pipeline(self, engine):
        game = self.fixture(engine)
        def command(mode, map_id):
            return ('<EventCommand><code>11810</code><indent>0</indent><string></string>'
                    f'<parameters>{mode} {map_id} 4 7 0 1</parameters></EventCommand>')

        def write_native(name, xml):
            ext = lcf.XML_EXT[Path(name).suffix]
            source = self.root / (name + ext)
            source.write_text(xml, encoding='utf-8')
            native = lcf.convert(self.exe, source, self.root / (name + '-fixture'), '932', engine)
            shutil.copyfile(native, game / name)

        fixtures = worker.ROOT / 'adapters/fixtures'
        database = (fixtures / 'lcf-neutral.edb').read_text(encoding='utf-8').replace(
            '</Database>', '<commonevents><CommonEvent id="1"><event_commands>' + command(0, 3) +
            '</event_commands></CommonEvent></commonevents></Database>')
        write_native('RPG_RT.ldb', database)
        map_xml = (fixtures / 'lcf-neutral.emu').read_text(encoding='utf-8')
        write_native('Map0001.lmu', map_xml.replace('</event_commands>', command(0, 2) + command(0, 2)
                                                     + command(1, 4) + '</event_commands>'))
        write_native('Map0099.lmu', map_xml.replace('</event_commands>', command(0, 5) + '</event_commands>'))
        names = ['Start room', 'North Harbor', 'Mountain Village', 'Unused destination', 'Internal staging']
        tree_xml = ('<?xml version="1.0" encoding="UTF-8"?>\n<LMT><TreeMap><maps>' + ''.join(
            f'<MapInfo id="{idx}"><name>{name}</name><type>1</type></MapInfo>'
            for idx, name in enumerate(names, 1)) + '</maps><tree_order>1 2 3 4 5</tree_order>'
            '<start><Start><party_map_id>1</party_map_id></Start></start></TreeMap></LMT>')
        write_native('RPG_RT.lmt', tree_xml)
        write_native('Backup.lmt', tree_xml)
        original = {name: worker.digest_file(game / name) for name in ('RPG_RT.lmt', 'RPG_RT.ldb', 'Map0001.lmu')}
        work, built, output = [self.root / name for name in ('work', 'built', 'output')]
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work), 'lcfEngine': engine})
        actual = [row for row in extracted['units'] if row['file'].lower().endswith('.lmt.json')]
        self.assertEqual([row['source'] for row in actual], names[1:3])
        self.assertTrue(all(row['file'] == 'RPG_RT.lmt.json' for row in actual))
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        changes = [{'id': row['id'], 'translation': value} for row, value in zip(actual, ('北港', '山村'))]
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': changes})
        worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(output)})
        def decoded(name):
            return ET.parse(lcf.convert(self.exe, output / name, self.root / ('read-' + name), '936', engine))
        final_tree = decoded('RPG_RT.lmt')
        labels = {int(item.get('id')): item.findtext('name') for item in final_tree.iter('MapInfo')}
        for name, expected in [('Map0001.lmu', ['北港', '北港']), ('RPG_RT.ldb', ['山村'])]:
            destinations = [list(map(int, event.findtext('parameters').split())) for event in decoded(name).iter('EventCommand')
                            if event.findtext('code') == '11810']
            self.assertEqual([labels[p[1]] for p in destinations if p[0] == 0], expected)
            self.assertTrue(all(p[2:] == [4, 7, 0, 1] for p in destinations))
        self.assertEqual([labels[i] for i in (1, 4, 5)], [names[i-1] for i in (1, 4, 5)])
        self.assertEqual(original, {name: worker.digest_file(game / name) for name in original})

    def test_rpg2000_teleport_destinations_in_the_map_tree(self):
        self.teleport_pipeline('2k')

    def test_rpg2003_teleport_destinations_in_the_map_tree(self):
        self.teleport_pipeline('2k3')

    def test_native_nochange_delivery_is_original_bytes(self):
        game = self.fixture('2k3')
        work, built = self.root / 'work', self.root / 'built'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})
        self.assertEqual((built / 'Map0001.lmu').read_bytes(), (game / 'Map0001.lmu').read_bytes())
        self.assertEqual((built / 'RPG_RT.ldb').read_bytes(), (game / 'RPG_RT.ldb').read_bytes())

    def test_roundtrip_checks_delivery_not_canonical_intermediate(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        original = lcf.projection_build

        def canonicalized(*args, **kwargs):
            outputs, validation = original(*args, **kwargs)
            # Exercise the delivery branch independently of the codec's exact serialization.
            path = next(iter(outputs.values()))
            path.write_bytes(path.read_bytes() + b'\x00')
            return outputs, validation

        with mock.patch.object(lcf, 'projection_build', side_effect=canonicalized):
            report = worker.roundtrip({'workspaceDir': str(work)})
        self.assertTrue(report['passed'])
        self.assertTrue(report['byteIdentical'])
        self.assertFalse(report['codecByteIdentical'])

    def test_leading_empty_dialogue_does_not_overwrite_previous_unit(self):
        game = self.fixture('2k3')
        xml = lcf.convert(self.exe, game / 'Map0001.lmu', self.root / 'empty-leading-source', '932', '2k3')
        document = ET.parse(xml)
        commands = document.find('.//event_commands')
        for code, value in ((10110, ''), (20110, 'Text after an intentional empty line.')):
            command = ET.SubElement(commands, 'EventCommand')
            for tag, content in (('code', str(code)), ('indent', '0'), ('string', value), ('parameters', '')):
                ET.SubElement(command, tag).text = content
        document.write(xml, encoding='utf-8', xml_declaration=True)
        xml.write_bytes(xml.read_bytes().replace(b"<?xml version='1.0' encoding='utf-8'?>", b'<?xml version="1.0" encoding="UTF-8"?>'))
        native = lcf.convert(self.exe, xml, self.root / 'empty-leading-native', '932', '2k3')
        shutil.copyfile(native, game / 'Map0001.lmu')
        work = self.root / 'work'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        messages = [row for row in extracted['units'] if row['kind'] == 'dialogue']
        self.assertEqual(len(messages), 2)
        self.assertIn('Neutral second line.', messages[0]['source'])
        self.assertEqual(messages[1]['source'], '{{LINE0001}}Text after an intentional empty line.')
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['passed'])

    def test_roundtrip_still_rejects_changed_protected_field(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        original = lcf.convert

        def damaged_reexport(exe, source, output_dir, *args, **kwargs):
            result = original(exe, source, output_dir, *args, **kwargs)
            if output_dir.name.startswith('verify-') and result.suffix == '.edb':
                document = ET.parse(result)
                document.find('.//Actor/initial_level').text = '99'
                document.write(result, encoding='utf-8', xml_declaration=True)
            return result

        with mock.patch.object(lcf, 'convert', side_effect=damaged_reexport):
            with self.assertRaisesRegex(ValueError, 'changed protected fields'):
                worker.roundtrip({'workspaceDir': str(work)})

    def test_roundtrip_still_rejects_changed_delivery_bytes(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        original = lcf.build

        def damaged_delivery(work, editable, output, *args, **kwargs):
            report = original(work, editable, output, *args, **kwargs)
            target = output / 'Map0001.lmu'
            target.write_bytes(target.read_bytes() + b'\x00')
            return report

        with mock.patch.object(lcf, 'build', side_effect=damaged_delivery):
            report = worker.roundtrip({'workspaceDir': str(work)})
        self.assertFalse(report['passed'])
        self.assertFalse(report['byteIdentical'])

    def test_unencodable_translation_is_rejected(self):
        game = self.fixture('2k3')
        work = self.root / 'work'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        row = next(row for row in extracted['units'] if not row['tokens'])
        with self.assertRaises(UnicodeEncodeError):
            worker.build({'workspaceDir': str(work), 'outputDir': str(self.root / 'bad'),
                          'translations': [{'legacyId': row['id'], 'translation': '\U0001f600'}]})
        self.assertFalse((self.root / 'bad').exists())


if __name__ == '__main__':
    unittest.main()
