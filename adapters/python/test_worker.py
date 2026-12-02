"""Neutral native adapter tests. These tests never start a game or call a model."""
import json
import errno
import io
from pathlib import Path
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import zipfile
import zlib

import worker
import native_cleanup
from ruby_marshal import RObject, Reader, long_bytes
from test_rpgmaker import archive_v3, json_game, marshal
from test_support import assert_release_notes


def ruby_value(value):
    if isinstance(value, bytes):
        return b'"' + long_bytes(len(value)) + value
    if isinstance(value, list):
        return b'[' + long_bytes(len(value)) + b''.join(ruby_value(item) for item in value)
    return marshal(value)


def ruby_game(root, engine):
    root.mkdir(parents=True)
    data = root / 'Data'
    data.mkdir()
    ext = {'VX Ace': '.rvdata2', 'VX': '.rvdata', 'XP': '.rxdata'}[engine]
    def obj(class_name, **fields):
        return RObject(class_name, {'@' + key: value for key, value in fields.items()})
    def command(code, params, indent=0):
        return obj('RPG::EventCommand', code=code, parameters=params, indent=indent)
    entries = ([command(101, ['First line']), command(401, ['Second line'])]
               if engine == 'XP' else [command(101, ['', 0, 0, 2]), command(401, ['First line']),
                                       command(401, ['Second line'])])
    entries += [command(102, [['Yes', 'No'], 0]), command(402, [0, 'Yes']),
                command(402, [1, 'No']), command(404, []), command(0, [])]
    event = obj('RPG::Event', x=1, y=2, pages=[obj('RPG::Event::Page', list=entries)])
    system = obj('RPG::System', game_title='Neutral', currency_unit='Coin', elements=['', 'Fire'])
    if engine == 'XP':
        system.attrs['@words'] = obj('RPG::System::Words', hp='HP', gold='Gold')
    elif engine == 'VX':
        system.attrs['@terms'] = obj('RPG::System::Terms', hp='HP', level='Level')
    else:
        system.attrs['@terms'] = obj('RPG::System::Terms', basic=['Level'])
    records = {'System': system,
               'Actors': [None, obj('RPG::Actor', name='Lin', nickname='', description='A visitor.', note='')],
               'Map001': obj('RPG::Map', display_name='Inn', events={1: event}, data=RObject('Table', data=b'\0fixture\xff'))}
    for name, value in records.items():
        (data / (name + ext)).write_bytes(b'\x04\x08' + marshal(value))
    (data / ('Scripts' + ext)).write_bytes(b'\x04\x08' + ruby_value([[1, 'Main', zlib.compress(b"p 'neutral boot'\n")]]))
    (root / 'Game.exe').write_bytes(b'neutral launcher fixture, not executable')
    return root


def font_fixture(path):
    name = 'Fixture Sans'.encode('utf-16-be')
    names = struct.pack('>HHH', 0, 1, 18) + struct.pack('>HHHHHH', 3, 1, 1033, 1, len(name), 0) + name
    head = bytearray(54)
    struct.pack_into('>I', head, 12, 0x5F0F3CF5)
    cmap = struct.pack('>HHHHI', 0, 1, 3, 10, 12) + struct.pack('>HHIII', 12, 0, 28, 0, 1) + struct.pack('>III', 0, 65533, 1)
    tables = {b'name': names, b'head': head, b'maxp': struct.pack('>IH', 0x5000, 65535), b'cmap': cmap, b'glyf': b'\0'}
    offset = 12 + len(tables) * 16
    directory, payload = bytearray(), bytearray()
    for tag, data in tables.items():
        directory.extend(struct.pack('>4sIII', tag, 0, offset, len(data)))
        payload.extend(data)
        offset += len(data)
    path.write_bytes(struct.pack('>IHHHH', 0x10000, len(tables), 0, 0, 0) + directory + payload)


def snapshot(root):
    return {rel: path.read_bytes() for rel, path in worker.files_in(root)}


class UnityReplacementTests(unittest.TestCase):
    native = 'Fixture_Data/resources.assets'
    assembly = 'Fixture_Data/Managed/Assembly-CSharp.dll'
    streaming = 'Fixture_Data/StreamingAssets/table.tsv'
    launcher = 'Fixture.exe'

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.game, self.work, self.built = (self.root / name for name in ('game', 'work', 'built'))
        self.built.mkdir()

    def fixture(self, scale=1, replacements=True):
        sizes = {self.native: 4, self.assembly: 2, self.streaming: 1, self.launcher: 1}
        for index, (rel, size) in enumerate(sizes.items(), 1):
            source = self.game / rel
            source.parent.mkdir(parents=True, exist_ok=True)
            source.write_bytes(bytes([index]) * size * scale)
            if replacements and rel != self.launcher:
                target = self.built / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(bytes([index + 16]) * size * scale)
        original_hashes = self.hashes(self.game)
        source = {rel: original_hashes[rel] for rel in (self.native, self.assembly, self.streaming)}
        manifest = self.work / 'manifest.json'
        worker.json_write(manifest, {'engine': 'Unity', 'schema': 'rpgmaker-ai-work-v1', 'backend': 'json',
                                     'files': {}, 'units': {}, 'sheets': {}})
        (self.work / 'technical').mkdir()
        (self.work / 'technical/manifest.sha256').write_text(worker.digest_file(manifest), encoding='ascii')
        metadata = {'sourceFiles': source if replacements else {self.assembly: source[self.assembly]},
                    'sourceFingerprint': 'synthetic-unity', 'fonts': [], 'issues': [], 'dataRoots': ['Fixture_Data'],
                    'nativeFilesSha256': {self.native: source[self.native]} if replacements else {},
                    'assemblyFilesSha256': {self.assembly: source[self.assembly]},
                    'streamingFilesSha256': {self.streaming: source[self.streaming]} if replacements else {}}
        report = {'manifest_sha256': worker.digest_file(manifest), 'files_sha256': self.hashes(self.built),
                  'displayFiles': [self.assembly] if replacements else []}
        self.write_proofs(metadata, report)
        return metadata, report

    def write_proofs(self, metadata, report):
        worker.json_write(self.work / 'technical/product-source.json', metadata)
        worker.json_write(self.built / 'build-report.json', report)

    def hashes(self, root):
        return {rel: worker.digest_file(file) for rel, file in worker.files_in(root)}

    def assemble(self, name='output', **args):
        return worker.assemble({'gameDir': str(self.game), 'workspaceDir': str(self.work),
                                'buildDir': str(self.built), 'outputDir': str(self.root / name), **args})

    def test_complete_replacements_write_15_to_8_mib_with_identical_product_and_original(self):
        mib = 1024 * 1024
        metadata, report = self.fixture(scale=mib)
        metadata['streamingFilesSha256'][self.native] = metadata['nativeFilesSha256'][self.native]
        report['displayFiles'].append(self.assembly)
        self.write_proofs(metadata, report)
        originals = self.hashes(self.game)
        copyfile = worker.shutil.copyfile
        writes = []
        for name, precopy in [('baseline', False), ('optimized', True)]:
            written = []

            def measure(source, target):
                written.append(Path(source).stat().st_size)
                return copyfile(source, target)

            with mock.patch.object(worker.shutil, 'copyfile', side_effect=measure), \
                    mock.patch.object(worker, 'copy_tree', wraps=worker.copy_tree) as plan, \
                    mock.patch.object(worker, 'require_copy_space', wraps=worker.require_copy_space) as space, \
                    mock.patch.object(worker.os, 'link') as link:
                self.assemble(name, skipUnityPrecopy=precopy, hardLink=True)
            writes.append(sum(written))
            expected = {self.native, self.assembly, self.streaming} if precopy else set()
            self.assertEqual(set(plan.call_args.kwargs['replacement_files']), expected)
            self.assertEqual(plan.call_args.kwargs['reserve_bytes'], 7 * mib)
            self.assertEqual(space.call_args.args[1], (8 if precopy else 15) * mib)
            link.assert_not_called()
        self.assertEqual(writes, [15 * mib, 8 * mib])
        self.assertEqual(writes[0] - writes[1], sum((self.game / rel).stat().st_size for rel in expected))
        self.assertEqual(self.hashes(self.root / 'baseline'), self.hashes(self.root / 'optimized'))
        assert_release_notes(self, self.root / 'optimized',
                             '本汉化成果由拼好汉化免费分享。\n切勿付费购买此资源；如已付款，请联系交易平台申请退款。\n'
                             '启动原游戏程序即可游玩，汉化文字已回写 Unity 原生资源。\n感谢原作者与参与制作的同好，祝游玩愉快。')
        self.assertEqual(self.hashes(self.game), originals)
        for rel, file in worker.files_in(self.root / 'optimized'):
            self.assertEqual(file.stat().st_nlink, 1, rel)

    def test_partial_adapter_overlay_and_failed_font_injection_skip_zero_originals(self):
        self.fixture(replacements=False)
        rel = 'Fixture_Data/localized.txt'
        original = self.game / rel
        original.write_text('speaker: First line', encoding='utf-8')
        overlay = self.root / 'overlay'
        edited = overlay / rel
        edited.parent.mkdir(parents=True)
        edited.write_text('speaker: 第一句', encoding='utf-8')
        font = self.root / 'chosen.ttf'
        font_fixture(font)
        originals = self.hashes(self.game)

        def failed_injection(arguments):
            arguments[2].write_bytes(b'incomplete injected assembly')
            raise ValueError('synthetic failure after partial write')

        with mock.patch.object(worker, 'copy_tree', wraps=worker.copy_tree) as plan, \
                mock.patch.object(worker.unity_native.unity_semantics, 'run', side_effect=failed_injection):
            result = self.assemble(fontPath=str(font), adapterOverlayDir=str(overlay), adapterOverlayFiles=[
                {'file': rel, 'sourceHash': originals[rel], 'sha256': worker.digest_file(edited)}])
        self.assertFalse(plan.call_args.kwargs['replacement_files'])
        self.assertEqual(plan.call_args.kwargs['reserve_bytes'], 0)
        self.assertEqual(result['skipped'], 0)
        self.assertEqual((self.root / 'output' / rel).read_bytes(), edited.read_bytes())
        self.assertEqual(worker.digest_file(self.root / 'output' / self.assembly), originals[self.assembly])
        self.assertEqual(self.hashes(self.game), originals)
        self.assertFalse(list(self.root.rglob('.pinhao-font-*')))

    def test_runtime_font_delivers_pinned_full_font_and_original_sibling_license(self):
        self.fixture(replacements=False)
        original = self.root / 'chosen.ttf'
        original.write_bytes(b'original font replaced after snapshot')
        license = self.root / 'chosen-OFL.txt'
        license.write_bytes(b'complete synthetic font license')
        font = self.root / 'snapshot' / 'font.ttf'
        font.parent.mkdir()
        font_fixture(font)

        def verified_injection(arguments):
            arguments[2].write_bytes(b'Verified injected assembly')
            return {'originalBusinessIlUnchanged': True, 'typeCount': 1, 'runtimeInitializeModule': 'Fixture',
                    'runtimeInitialize': [{'hasAttribute': True}], 'outputSha256': worker.digest_file(arguments[2])}

        with mock.patch.object(worker.unity_native.unity_semantics, 'run', side_effect=verified_injection):
            result = self.assemble(fontPath=str(original), fontSnapshotPath=str(font))
        report = result['font']
        self.assertEqual(report['mode'], 'runtime-single-external')
        self.assertEqual((self.root / 'output' / report['file']).read_bytes(), font.read_bytes())
        self.assertEqual((self.root / 'output' / report['license']).read_bytes(), license.read_bytes())
        self.assertEqual(report['sha256'], worker.digest_file(font))

    def test_failure_and_cancel_remove_only_current_staging(self):
        self.fixture()
        original = self.hashes(self.game)
        sibling = self.root / '.pinhao-unity-other-build'
        sibling.mkdir()
        survivor = sibling / 'data'
        survivor.write_bytes(b'keep')
        copyfile = worker.shutil.copyfile
        for failure in (OSError('injected partial copy failure'), KeyboardInterrupt(), None):
            with self.subTest(failure=type(failure).__name__):
                def fail_copy(source, target):
                    if Path(source).is_relative_to(worker.filesystem_path(self.built)):
                        Path(target).write_bytes(b'incomplete replacement')
                        if failure:
                            raise failure
                        return target
                    return copyfile(source, target)

                with mock.patch.object(worker.shutil, 'copyfile', side_effect=fail_copy), \
                        self.assertRaises(type(failure) if failure else worker.WorkerError) as raised:
                    self.assemble()
                if failure is None:
                    self.assertEqual(raised.exception.code, 'BUILD_CHANGED')
                self.assertFalse((self.root / 'output').exists())
                self.assertEqual(list(self.root.glob('.pinhao-unity-*')), [sibling])
                self.assertEqual(survivor.read_bytes(), b'keep')
                self.assertEqual(self.hashes(self.game), original)

    def test_unverified_replacements_are_rejected_before_copy(self):
        metadata, report = self.fixture()
        cases = (
            ({**metadata, 'sourceFiles': {}}, report, 'WRONG_BUILD'),
            (metadata, {**report, 'displayFiles': [self.launcher]}, 'WRONG_BUILD'),
            (metadata, {**report, 'files_sha256': {}}, 'WRONG_BUILD'),
            (metadata, {**report, 'files_sha256': {**report['files_sha256'], self.native: '0' * 64}}, 'BUILD_CHANGED'),
        )
        for source, build, code in cases:
            with self.subTest(source=source, build=build), mock.patch.object(worker, 'copy_tree') as copy_tree:
                self.write_proofs(source, build)
                with self.assertRaises(worker.WorkerError) as raised:
                    self.assemble()
                self.assertEqual(raised.exception.code, code)
                copy_tree.assert_not_called()
                self.assertFalse((self.root / 'output').exists())
        self.write_proofs(metadata, report)
        path = self.built / self.streaming
        path.unlink()
        path.mkdir()
        with self.assertRaises(worker.WorkerError) as raised:
            self.assemble()
        self.assertEqual(raised.exception.code, 'BUILD_CHANGED')

    def test_original_tree_still_checks_links_and_case_collisions(self):
        self.fixture()
        unrelated = self.game / 'unrelated.txt'
        unrelated.write_text('unrelated game content', encoding='utf-8')
        linked = worker.linked
        with mock.patch.object(worker, 'linked', side_effect=lambda file: file == worker.filesystem_path(unrelated) or linked(file)), \
                self.assertRaises(worker.WorkerError) as raised:
            self.assemble()
        self.assertEqual(raised.exception.code, 'SYMLINK')
        self.assertFalse((self.root / 'output').exists())
        with mock.patch.object(worker.os, 'walk', return_value=[
            (worker.filesystem_path(self.game), [], ['unrelated.txt', 'Unrelated.txt'])
        ]), self.assertRaises(worker.WorkerError) as raised:
            self.assemble()
        self.assertEqual(raised.exception.code, 'PATH_COLLISION')
        self.assertFalse((self.root / 'output').exists())


class NativeWorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def pipeline(self, engine, nested=False, media=False):
        game = self.root / (engine.replace(' ', '-') + '-game')
        if engine in ('MV', 'MZ'):
            json_game(game, engine, nested)
            (game / 'Game.exe').write_bytes(b'neutral exe')
        else:
            ruby_game(game, engine)
        if media:
            (game / 'audio').mkdir()
            (game / 'audio' / 'theme.ogg').write_bytes(b'original game audio')
        save = game / 'save'
        save.mkdir()
        (save / 'file1.rpgsave').write_bytes(b'private fixture')
        (game / 'Save01.rvdata2').write_bytes(b'private fixture')
        (game / 'ManualTransFile_zh.json').write_bytes(b'private translation fixture')
        before = snapshot(game)
        work = self.root / (engine.replace(' ', '-') + '-work')
        result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        self.assertEqual(result['engine'], engine)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        message = next(row for row in result['units'] if row['kind'] == 'dialogue')
        self.assertIn('{{LINE0001}}', message['source'])
        name = next(row for row in result['units'] if row['kind'] == 'database_name')
        choice = next(row for row in result['units'] if row['kind'] == 'choice')
        changes = [{'legacyId': name['id'], 'translation': '\u6797'},
                   {'legacyId': choice['id'], 'translation': '\u786e\u8ba4'}]
        built = self.root / (engine.replace(' ', '-') + '-built')
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': changes})
        output = self.root / (engine.replace(' ', '-') + '-output')
        font = self.root / (engine.replace(' ', '-') + '.ttf')
        font_fixture(font)
        assembly = worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                                    'outputDir': str(output), 'fontPath': str(font)})
        self.assertFalse((output / 'save').exists())
        self.assertFalse((output / 'Save01.rvdata2').exists())
        self.assertFalse((output / 'ManualTransFile_zh.json').exists())
        self.assertEqual(assembly['oldDefaultNames'], 1)
        self.assertEqual(assembly['font']['family'], 'Fixture Sans')
        self.assertTrue((output / 'Game.exe').is_file())
        self.assertEqual(assembly['launchPath'], str(output / 'Game.exe'))
        public_report = (output / 'PinHao-build-report.json').read_text(encoding='utf-8')
        self.assertNotIn(str(output), public_report)
        self.assertEqual(snapshot(game), before)
        self.assertEqual(worker.native.validate(work)[2]['changed'], 0)
        if engine in ('MV', 'MZ'):
            native_root = output / ('www' if nested else '')
            doc = worker.native.read(native_root / 'data' / 'Actors.json')
            self.assertEqual(doc[1]['name'], '\u6797')
            self.assertIn('PinHaoLocalization', (native_root / 'js' / 'plugins.js').read_text(encoding='utf-8'))
        else:
            ext = {'VX Ace': '.rvdata2', 'VX': '.rvdata', 'XP': '.rxdata'}[engine]
            doc = Reader((output / 'Data' / ('Actors' + ext)).read_bytes()).root
            self.assertEqual(doc[1].attrs['@name'].text(), '\u6797')
            script = Reader((output / 'Data' / ('Scripts' + ext)).read_bytes()).root[0][2]
            self.assertTrue(zlib.decompress(script.raw).startswith(worker.rgss_bootstrap('PinHaoLocalization.rb')))
        return game, work, built, output

    def test_mv_native_pipeline(self):
        _, _, _, output = self.pipeline('MV')
        assert_release_notes(self, output,
                             '本汉化成果由拼好汉化免费分享。\n切勿付费购买此资源；如已付款，请联系交易平台申请退款。\n'
                             '启动原游戏程序即可游玩，汉化文字已内嵌。\n感谢原作者与参与翻译、校对及技术整理的同好，祝游玩愉快。')

    def test_validate_checks_proposed_text_without_materializing_temporary_sheets(self):
        game, work = self.root / 'game', self.root / 'work'
        json_game(game)
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        message = next(row for row in extracted['units'] if '{{LINE' in row['source'])
        original = snapshot(work / 'editable')
        with mock.patch.object(worker.tempfile, 'TemporaryDirectory', side_effect=AssertionError('validate must not materialize sheets')), \
                mock.patch.object(worker, 'json_write', wraps=worker.json_write) as writes:
            result = worker.validate({'workspaceDir': str(work), 'translations': [
                {'id': message['id'], 'translation': 'Translated ' + message['source']}]})
            self.assertEqual(result['changed'], 1)
            with self.assertRaises(ValueError):
                worker.validate({'workspaceDir': str(work), 'translations': [
                    {'id': message['id'], 'translation': 'lost tokens'}]})
            writes.assert_not_called()
        self.assertEqual(snapshot(work / 'editable'), original)

    def test_assembled_native_resources_copy_only_the_verified_built_version(self):
        for engine, nested, relative in [('MV', False, 'data/Actors.json'),
                                         ('MZ', True, 'data/Actors.json'),
                                         ('VX Ace', False, 'Data/Actors.rvdata2')]:
            with self.subTest(engine=engine), mock.patch.object(worker.shutil, 'copyfile', wraps=worker.shutil.copyfile) as copied:
                _, _, built, output = self.pipeline(engine, nested)
            target = output / ('www' if nested else '') / relative
            sources = [Path(call.args[0]) for call in copied.call_args_list if Path(call.args[1]) == target]
            self.assertEqual(sources, [built / relative])

    def test_default_native_product_is_independent_when_users_modify_media_and_launcher(self):
        game, _, _, output = self.pipeline('MV', media=True)
        for relative in ('Game.exe', 'audio/theme.ogg'):
            source = game / relative
            original = source.read_bytes()
            (output / relative).write_bytes(b'user modified independent output')
            self.assertEqual(source.read_bytes(), original)
        report = json.loads((output / 'PinHao-build-report.json').read_text(encoding='utf-8'))
        self.assertEqual(report['linked'], 0)

    def test_copy_space_preflight_fails_before_any_file_is_written(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir()
        (source / 'first.bin').write_bytes(b'12345678')
        (source / 'second.bin').write_bytes(b'abcdefgh')
        with mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=15)) as usage:
            with self.assertRaises(worker.WorkerError) as error:
                worker.copy_tree(source, output, {'excluded': []})
        self.assertEqual(error.exception.code, 'DISK_SPACE')
        self.assertIn('16', str(error.exception))
        usage.assert_called_once_with(worker.filesystem_path(self.root))
        self.assertFalse(output.exists())

    def test_copy_space_plan_uses_existing_private_and_archive_exclusions(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir()
        (source / 'keep.bin').write_bytes(b'12345678')
        (source / 'save').mkdir()
        (source / 'save' / 'Save01.rpgsave').write_bytes(b'p' * 65536)
        (source / 'Game.rgssad').write_bytes(b'a' * 65536)
        inventory = {'excluded': []}
        with mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=8)):
            worker.copy_tree(source, output, inventory, omit_archives=True)
        self.assertEqual((output / 'keep.bin').read_bytes(), b'12345678')
        self.assertFalse((output / 'save').exists())
        self.assertFalse((output / 'Game.rgssad').exists())
        self.assertEqual(inventory['copied'], 1)

    def test_copy_space_reserves_the_final_built_resources_without_copying_old_versions(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir()
        (source / 'replaced.json').write_bytes(b'o' * 60)
        (source / 'keep.bin').write_bytes(b'12345678')
        options = {'replacement_files': {'replaced.json'}, 'reserve_bytes': 100}
        with mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=107)):
            with self.assertRaises(worker.WorkerError) as error:
                worker.copy_tree(source, output, {'excluded': []}, **options)
        self.assertEqual(error.exception.code, 'DISK_SPACE')
        self.assertFalse(output.exists())
        inventory = {'excluded': []}
        with mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=108)):
            worker.copy_tree(source, output, inventory, **options)
        self.assertEqual((output / 'keep.bin').read_bytes(), b'12345678')
        self.assertFalse((output / 'replaced.json').exists())
        self.assertEqual(inventory['skipped'], 1)
        self.assertEqual(inventory['excluded'], [])

    def test_hardlink_fallback_keeps_built_resource_space_reserved(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir()
        (source / 'theme.ogg').write_bytes(b'12345678')
        with mock.patch.object(worker.os, 'link', side_effect=OSError('no hardlink support')), \
                mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=39)):
            with self.assertRaises(worker.WorkerError) as error:
                worker.copy_tree(source, output, {'excluded': []}, hardlink=True, reserve_bytes=32)
        self.assertEqual(error.exception.code, 'DISK_SPACE')
        self.assertFalse((output / 'theme.ogg').exists())

    def test_independent_incremental_copy_breaks_preexisting_hardlinks(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir(); output.mkdir()
        original = source / 'theme.ogg'
        original.write_bytes(b'original audio')
        try:
            worker.os.link(original, output / original.name)
        except OSError as error:
            self.skipTest('Filesystem does not support the hardlink fixture: ' + str(error))
        inventory = {'excluded': []}
        worker.copy_tree(source, output, inventory)
        self.assertEqual(inventory['copied'], 1)
        self.assertEqual(inventory['skipped'], 0)
        (output / original.name).write_bytes(b'changed output audio')
        self.assertEqual(original.read_bytes(), b'original audio')

    def test_replacing_a_stale_hardlinked_destination_does_not_modify_its_other_owner(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir(); output.mkdir()
        (source / 'file.bin').write_bytes(b'new bytes')
        other_owner = self.root / 'protected-original.bin'
        other_owner.write_bytes(b'keep original bytes')
        try:
            worker.os.link(other_owner, output / 'file.bin')
        except OSError as error:
            self.skipTest('Filesystem does not support the hardlink fixture: ' + str(error))
        worker.copy_tree(source, output, {'excluded': []})
        self.assertEqual((output / 'file.bin').read_bytes(), b'new bytes')
        self.assertEqual(other_owner.read_bytes(), b'keep original bytes')

    def test_explicit_hardlink_failure_checks_copy_fallback_space(self):
        source, output = self.root / 'source', self.root / 'output'
        source.mkdir()
        (source / 'theme.ogg').write_bytes(b'original audio')
        with mock.patch.object(worker.os, 'link', side_effect=OSError('no hardlink support')):
            with mock.patch.object(worker.shutil, 'disk_usage', return_value=mock.Mock(free=0)):
                with self.assertRaises(worker.WorkerError) as error:
                    worker.copy_tree(source, output, {'excluded': []}, hardlink=True)
        self.assertEqual(error.exception.code, 'DISK_SPACE')
        self.assertFalse((output / 'theme.ogg').exists())

    def test_mz_nested_native_pipeline(self):
        self.pipeline('MZ', True)

    def test_ace_native_pipeline(self):
        self.pipeline('VX Ace')

    def test_vx_native_pipeline_and_terms(self):
        _, work, _, _ = self.pipeline('VX')
        rows = [row for sheet in worker.native.load_work(work)[1].values() for row in sheet['units']]
        self.assertIn('HP', [row['source'] for row in rows])

    def test_xp_first_line_and_words(self):
        _, work, _, _ = self.pipeline('XP')
        rows = [row for sheet in worker.native.load_work(work)[1].values() for row in sheet['units']]
        message = next(row for row in rows if row['kind'] == 'dialogue')
        self.assertEqual(message['source'], 'First line{{LINE0001}}Second line')
        self.assertIn('Gold', [row['source'] for row in rows])

    def test_duplicate_and_bad_tokens_rejected(self):
        game = self.root / 'game'
        json_game(game)
        work = self.root / 'work'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        row = extracted['units'][0]
        changes = [{'legacyId': row['id'], 'translation': row['translation']}] * 2
        with self.assertRaises(worker.WorkerError) as error:
            worker.validate({'workspaceDir': str(work), 'translations': changes})
        self.assertEqual(error.exception.code, 'DUPLICATE_ID')
        message = next(row for row in extracted['units'] if '{{LINE' in row['source'])
        with self.assertRaises(ValueError):
            worker.build({'workspaceDir': str(work), 'outputDir': str(self.root / 'bad'),
                          'translations': [{'id': message['id'], 'translation': 'lost tokens'}]})
        self.assertFalse((self.root / 'bad').exists())

    def test_source_drift_rejected_before_copy(self):
        game, work, built, _ = self.pipeline('MV')
        path = game / 'data' / 'Actors.json'
        path.write_bytes(path.read_bytes() + b'\n')
        with self.assertRaises(worker.WorkerError) as error:
            worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                             'outputDir': str(self.root / 'drift')})
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assertFalse((self.root / 'drift').exists())

    def test_zip_roundtrip_and_release_filter(self):
        source = self.root / 'source'
        source.mkdir()
        (source / 'text.json').write_text('{"a":1}', encoding='utf-8')
        (source / 'save').mkdir()
        (source / 'save' / 'private.sav').write_bytes(b'private')
        archive = self.root / 'package.zip'
        worker.zip_command({'sourceDir': str(source), 'filePath': str(archive), 'release': True})
        output = self.root / 'expanded'
        worker.unzip_command({'filePath': str(archive), 'outputDir': str(output)})
        self.assertEqual((output / 'text.json').read_bytes(), (source / 'text.json').read_bytes())
        self.assertFalse((output / 'save').exists())

    def test_bad_zip_paths_and_collisions_rejected_before_writing(self):
        cases = [['../outside'], ['A.json', 'a.json'], ['CON.txt'], ['a', 'a/b'], ['safe/./bad']]
        for index, names in enumerate(cases):
            archive = self.root / ('bad%d.zip' % index)
            with zipfile.ZipFile(archive, 'w') as stream:
                for name in names:
                    stream.writestr(name, b'fixture')
            target = self.root / ('bad%d' % index)
            with self.subTest(names=names), self.assertRaises(ValueError):
                worker.unzip_command({'filePath': str(archive), 'outputDir': str(target)})
            self.assertFalse(target.exists())

    def test_zip_symlink_rejected(self):
        path = self.root / 'link.zip'
        with zipfile.ZipFile(path, 'w') as stream:
            member = zipfile.ZipInfo('link')
            member.external_attr = (stat.S_IFLNK | 0o777) << 16
            stream.writestr(member, '../escape')
        with self.assertRaises(ValueError):
            worker.unzip_command({'filePath': str(path), 'outputDir': str(self.root / 'bad')})

    def test_protocol_outputs_one_json_object(self):
        result = subprocess.run([sys.executable, '-X', 'utf8', str(Path(worker.__file__)), 'probe'],
                                input=json.dumps({'gameDir': str(self.root / 'missing')}),
                                capture_output=True, encoding='utf-8', check=False)
        self.assertEqual(result.returncode, 2)
        response = json.loads(result.stdout)
        self.assertFalse(response['ok'])
        self.assertIsInstance(response['error']['code'], str)

    def protocol_error(self, operation):
        output = io.StringIO()
        with mock.patch.object(worker.sys, 'argv', ['worker.py', 'probe']), \
                mock.patch.object(worker.sys, 'stdin', io.StringIO('{}')), \
                mock.patch.object(worker.sys, 'stdout', output), \
                mock.patch.dict(worker.COMMANDS, {'probe': lambda args: operation()}):
            status = worker.main()
        return status, json.loads(output.getvalue())

    def test_protocol_preserves_structured_disk_and_permission_errno(self):
        for name in ('ENOSPC', 'EROFS', 'EACCES', 'EPERM'):
            def fail(code=getattr(errno, name)):
                raise OSError(code, 'isolated filesystem error fixture')
            with self.subTest(code=name):
                status, response = self.protocol_error(fail)
                self.assertEqual(status, 2)
                self.assertFalse(response['ok'])
                self.assertEqual(response['error']['code'], name)
        explicit = worker.WorkerError('DISK_SPACE', 'space preflight fixture')
        explicit.errno = errno.ENOSPC
        def fail_explicit():
            raise explicit
        self.assertEqual(self.protocol_error(fail_explicit)[1]['error']['code'], 'DISK_SPACE')

    def test_protocol_serializes_actual_read_only_write_failure(self):
        readonly = self.root / 'read-only-original.txt'
        readonly.write_bytes(b'preserve this original')
        readonly.chmod(stat.S_IREAD)
        try:
            status, response = self.protocol_error(lambda: readonly.write_bytes(b'must not overwrite'))
            if status == 0:
                self.skipTest('The current filesystem/user does not enforce read-only file writes')
            self.assertEqual(response['error']['code'], 'EACCES')
            self.assertEqual(readonly.read_bytes(), b'preserve this original')
        finally:
            readonly.chmod(stat.S_IREAD | stat.S_IWRITE)

    def test_lcf_wolf_capability_does_not_claim_native(self):
        lcf = self.root / 'lcf'
        lcf.mkdir()
        (lcf / 'RPG_RT.ldb').write_bytes(b'fixture')
        with mock.patch.object(worker.lcf_native, 'executable', return_value=None):
            result = worker.probe({'gameDir': str(lcf)})
            self.assertFalse(result['capabilities']['nativeBuild'])
            self.assertEqual(result['lcfEngineSource'], 'unconfirmed')
            self.assertNotIn('lcfEngine', result)
        wolf = self.root / 'wolf'
        (wolf / 'Data' / 'BasicData').mkdir(parents=True)
        (wolf / 'Data' / 'BasicData' / 'Game.dat').write_bytes(b'fixture')
        with mock.patch.object(worker.wolf_native, 'executable', return_value=None):
            self.assertFalse(worker.probe({'gameDir': str(wolf)})['capabilities']['nativeBuild'])

    def packed_project(self, loose_override=None):
        source = ruby_game(self.root / 'unpacked-fixture', 'VX Ace')
        game = self.root / 'packed'
        game.mkdir()
        resources = [(rel, path.read_bytes()) for rel, path in worker.files_in(source) if rel.startswith('Data/')]
        resources.extend([('Graphics/Pictures/fixture.png', b'neutral image bytes'),
                          ('Text/chapter.txt', b'original chapter')])
        archive_v3(game / 'Game.rgss3a', resources)
        (game / 'Game.exe').write_bytes(b'neutral launcher')
        (game / 'external.txt').write_bytes(b'loose-only file')
        if loose_override:
            target = game / loose_override
            target.parent.mkdir(parents=True)
            target.write_bytes(b'unused loose draft' if 'Scripts' in target.name else (source / loose_override).read_bytes())
        work, built = self.root / 'work', self.root / 'built'
        result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        self.assertEqual(result['engine'], 'VX Ace')
        self.assertEqual(result['rgssArchiveVersion'], 3)
        worker.roundtrip({'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})
        return game, work, built, dict(resources)

    def test_rgss3a_noop_product_is_identical_and_loose_delivery_remains_available(self):
        game, work, built, resources = self.packed_project()
        before = snapshot(game)
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built)}
        out = self.root / 'out'
        packed = worker.assemble({**args, 'outputDir': str(out)})
        self.assertEqual(packed['rgssArchive']['changedMembers'], [])
        self.assertEqual((out / 'Game.rgss3a').read_bytes(), before['Game.rgss3a'])
        for name in resources:
            self.assertFalse((out / name).exists())
        self.assertEqual((out / 'external.txt').read_bytes(), before['external.txt'])
        self.assertFalse(any(name.endswith('.pinhao-archive.json') for name in snapshot(out)))
        out = self.root / 'loose'
        with mock.patch.object(worker.shutil, 'copyfile', wraps=worker.shutil.copyfile) as copied:
            worker.assemble({**args, 'rgssArchiveMode': 'loose', 'outputDir': str(out)})
        self.assertEqual([Path(call.args[0]) for call in copied.call_args_list
                          if Path(call.args[1]) == out / 'Data' / 'System.rvdata2'],
                         [built / 'Data' / 'System.rvdata2'])
        self.assertFalse((out / 'Game.rgss3a').exists())
        self.assertEqual((out / 'Graphics' / 'Pictures' / 'fixture.png').read_bytes(), b'neutral image bytes')
        self.assertEqual((out / 'Data' / 'System.rvdata2').read_bytes(), resources['Data/System.rvdata2'])
        self.assertEqual(snapshot(game), before)

    def test_rgss3a_finalizes_font_late_images_and_text_using_archive_startup(self):
        startup = 'Data/Scripts.rvdata2'
        game, work, built, resources = self.packed_project(startup)
        before = snapshot(game)
        meta = worker.native.read(work / 'technical/product-source.json')
        members = {row['file']: row for row in meta['rgssArchive']['members']}
        self.assertEqual(members[startup]['origin'], 'shadowed-script')
        self.assertEqual(members[startup]['looseSha256'], worker.digest_file(game / startup))
        out = self.root / 'out'
        font = self.root / 'neutral.ttf'
        font_fixture(font)
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(out)}
        assembly = worker.assemble({**args, 'deferRgssFinalize': True, 'fontPath': str(font)})
        self.assertTrue(assembly['rgssFinalizePending'])
        self.assertFalse((out / 'Game.rgss3a').exists())
        resources['Graphics/Pictures/fixture.png'] = b'final redraw'
        resources['Text/chapter.txt'] = b'supplemental final'
        for name in ('Graphics/Pictures/fixture.png', 'Text/chapter.txt'):
            (out / name).write_bytes(resources[name])
        resources[startup] = (out / startup).read_bytes()
        self.assertIn(b'PinHaoLocalization.rb', zlib.decompress(Reader(resources[startup]).root[-1][2].raw))
        with self.assertRaisesRegex(worker.WorkerError, '松散交付'):
            worker.assist_install({'outputDir': str(out)})
        receipt = worker.COMMANDS['finalizeRgssArchive'](args)
        self.assertFalse(receipt['rgssFinalizePending'])
        self.assertEqual(set(receipt['rgssArchive']['changedMembers']), {startup, 'Graphics/Pictures/fixture.png', 'Text/chapter.txt'})
        checked = self.root / 'readback'
        worker.unpack(out / 'Game.rgss3a', checked, all_resources=True)
        self.assertEqual(snapshot(checked), resources)
        self.assertTrue((out / 'PinHaoLocalization.rb').is_file())
        self.assertEqual((out / 'Fonts/PinHaoChinese.ttf').read_bytes(), font.read_bytes())
        self.assertEqual(snapshot(game), before)

    def test_rgss3a_blocks_ambiguous_ownership_and_preserves_loose_assist_recovery(self):
        name = 'Data/System.rvdata2'
        game, work, built, _ = self.packed_project(name)
        before = snapshot(game)
        meta = worker.native.read(work / 'technical/product-source.json')
        self.assertEqual(next(row['origin'] for row in meta['rgssArchive']['members'] if row['file'] == name), 'loose-override')
        out = self.root / 'out'
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(out)}
        with self.assertRaisesRegex(worker.WorkerError, '松散交付') as refused:
            worker.assemble(args)
        self.assertEqual(refused.exception.code, 'RGSS_ARCHIVE_CONFLICT')
        self.assertFalse(out.exists())
        worker.assemble({**args, 'rgssArchiveMode': 'loose'})
        startup = out / 'Data/Scripts.rvdata2'
        expected = startup.read_bytes()
        self.assertTrue(worker.assist_install({'outputDir': str(out)})['supported'])
        self.assertTrue(worker.COMMANDS['assistUninstall']({'outputDir': str(out)})['restored'])
        self.assertEqual(startup.read_bytes(), expected)
        self.assertEqual(snapshot(game), before)

    def test_rgss3a_detects_new_shadow_between_staging_and_sealing_and_retries(self):
        game, work, built, _ = self.packed_project()
        out = self.root / 'staging'
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(out)}
        with self.assertRaisesRegex(worker.WorkerError, '松散交付') as refused:
            worker.assemble({**args, 'installAssist': True})
        self.assertEqual(refused.exception.code, 'RGSS_ARCHIVE_ASSIST')
        worker.assemble({**args, 'deferRgssFinalize': True})
        name = game / 'Text/chapter.txt'
        name.parent.mkdir()
        name.write_bytes(b'late loose override')
        with self.assertRaisesRegex(worker.WorkerError, 'chapter.txt'):
            worker.COMMANDS['finalizeRgssArchive'](args)
        self.assertFalse((out / 'Game.rgss3a').exists())
        name.unlink()
        (out / '.pinhao-assist-install').mkdir()
        with self.assertRaisesRegex(worker.WorkerError, '松散交付'):
            worker.COMMANDS['finalizeRgssArchive'](args)
        (out / '.pinhao-assist-install').rmdir()
        # Simulate failure between the archive rename and the public report rename.
        before = snapshot(out)
        original_replace = worker.os.replace
        def interrupt_report(source, target):
            if Path(source).name == 'report.json' and Path(target).name == 'PinHao-build-report.json':
                raise OSError('interrupted report publication')
            return original_replace(source, target)
        cleanup = tempfile.TemporaryDirectory.cleanup
        locked = []
        def delay_cleanup(directory):
            if not locked and Path(directory.name).name.startswith('.pinhao-rgss-'):
                locked.append(Path(directory.name))
                error = OSError('directory pending deletion')
                error.winerror = 145
                raise error
            cleanup(directory)
        with mock.patch.object(worker.os, 'replace', side_effect=interrupt_report), \
                mock.patch.object(native_cleanup, '_WINDOWS', True), \
                mock.patch.object(tempfile.TemporaryDirectory, 'cleanup', delay_cleanup):
            with self.assertRaisesRegex(OSError, 'interrupted'):
                worker.COMMANDS['finalizeRgssArchive'](args)
        self.assertEqual(len(locked), 1)
        self.assertFalse(locked[0].exists())
        self.assertEqual(snapshot(out), before)
        self.assertTrue(worker.COMMANDS['finalizeRgssArchive'](args)['rgssArchive']['memberReadback'])
        self.assertEqual((out / 'Game.rgss3a').read_bytes(), (game / 'Game.rgss3a').read_bytes())

    def test_rgss3a_older_workbench_and_modified_unpacked_view(self):
        game, work, built, _ = self.packed_project()
        args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(self.root / 'out')}
        path = work / 'technical/product-source.json'
        metadata = worker.native.read(path)
        unknown = Path(metadata['nativeSource']) / 'unexpected.txt'
        unknown.write_bytes(b'unregistered file')
        with self.assertRaisesRegex(worker.WorkerError, 'unexpected.txt'):
            worker.assemble(args)
        unknown.unlink()
        for key in ('rgssArchive', 'archiveFormat', 'rgssArchiveVersion'):
            metadata.pop(key)
        worker.json_write(path, metadata)
        with self.assertRaisesRegex(worker.WorkerError, '松散交付') as caught:
            worker.assemble(args)
        self.assertEqual(caught.exception.code, 'RGSS_ARCHIVE_PROVENANCE')
        self.assertFalse(Path(args['outputDir']).exists())
        loose = worker.assemble({**args, 'rgssArchiveMode': 'loose'})
        self.assertNotIn('rgssFinalizePending', loose)
        self.assertEqual((Path(loose['outputDir']) / 'Text/chapter.txt').read_bytes(), b'original chapter')

    def test_javascript_runtime_message_and_default_name_behavior(self):
        script = Path(__file__).parent / 'test_runtime.cjs'
        result = subprocess.run(['node', str(script)], capture_output=True, encoding='utf-8', check=False)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
