from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import base64
import hashlib
from io import BytesIO
import json
import os
import shutil
import struct
import tempfile
import threading
import unittest
from unittest import mock
import zipfile

import worker
import archive_tools
import rgss_archive
import godot_native
import xp3_archive
import zip_inspection
from native_attempt import filesystem_path
from test_godot_native import simple_pack
from test_source_worker import asar
from test_rpgmaker import archive_v3


def layout_fixture(resources, physical, seed, terminator_words):
    """Build the expected on-disk bytes independently, including opaque ranges."""
    mask = (seed * 9 + 3) % (1 << 32)
    directory = bytearray(b'RGSSAD\0\x03' + struct.pack('<I', seed))
    payload = bytearray(b'\xfa\x15first-gap')
    start = len(directory) + sum(16 + len(n.encode()) for n, _, _ in resources) + 4 * terminator_words
    offsets = {}
    for i in physical:
        name, key, data = resources[i]
        offsets[i] = start + len(payload)
        for pos, value in enumerate(data):
            payload.append(value ^ (key >> (8 * (pos % 4)) & 255))
            if pos % 4 == 3:
                key = (key * 7 + 3) % (1 << 32)
        payload.extend(bytes([i + 1, 0]))  # Every physical gap has distinct bytes.
    slots = []
    for i, (name, key, data) in enumerate(resources):
        slots.append(len(directory))
        raw = name.encode()
        directory.extend(struct.pack('<4I', *(field ^ mask for field in (offsets[i], len(data), key, len(raw)))))
        directory.extend(b ^ (mask >> (8 * (pos % 4)) & 255) for pos, b in enumerate(raw))
    end = len(directory)
    directory.extend(struct.pack('<I', mask) * terminator_words)
    return bytes(directory + payload + b'opaque trailing metadata\0'), slots, end


class ZipInspectionTests(unittest.TestCase):
    caption = b'{"text":"Hold fast"}'
    member = 'Data/text.json'
    media = 'texture.bin'

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.archive = self.root / 'chapter.cards'
        self.snapshots = self.root / 'snapshots'
        self.snapshots.mkdir()
        self.original = self.zip_bytes({self.member: self.caption, self.media: b'A' * (1024 * 1024)})
        self.archive.write_bytes(self.original)
        self.digest = hashlib.sha256(self.original).hexdigest()
        self.assertEqual(len(self.original), 1_048_820)

    def zip_bytes(self, members):
        data = BytesIO()
        with zipfile.ZipFile(data, 'w', compression=zipfile.ZIP_STORED) as archive:
            for name, value in members.items():
                archive.writestr(zipfile.ZipInfo(name), value)
        return data.getvalue()

    def inspect(self, **options):
        return worker.COMMANDS['native_zip_inspect']({'archive': str(self.archive),
                                                      'snapshotDir': str(self.snapshots),
                                                      'requestId': 'zip-inspection-test', **options})

    def assert_inspected(self, result, mode, digest_bytes):
        self.assertEqual(result['requestId'], 'zip-inspection-test')
        self.assertEqual(result['archiveHash'], self.digest)
        receipt = result['receipt']
        self.assertEqual(receipt['archiveHash'], self.digest)
        self.assertEqual(receipt['mode'], mode)
        self.assertEqual(receipt['digestBytes'], digest_bytes)
        self.assertEqual(receipt['size'], len(self.original))
        self.assertEqual(receipt['format'], 'zip')
        self.assertEqual(receipt['toolVersion'], archive_tools.VERSION)
        self.assertEqual(Path(receipt['canonicalPath']), self.archive.resolve())
        self.assertEqual(int(receipt['mtimeNs']), self.archive.stat().st_mtime_ns)
        for key in ('fileIdentity', 'parentIdentity'):
            self.assertEqual(set(receipt[key]), {'device', 'inode'})
            self.assertGreater(int(receipt[key]['inode']), 0)
        self.assertEqual(result['members'], [{'file': self.member, 'size': len(self.caption),
                                             'sha256': hashlib.sha256(self.caption).hexdigest(),
                                             'base64': base64.b64encode(self.caption).decode('ascii')}])
        self.assertFalse(result['truncated'])
        self.assertEqual(list(self.snapshots.iterdir()), [])

    def measured_inspection(self):
        observed = []
        digest = zip_inspection._read_sha256
        digest_file = worker.digest_file

        def measure(*args, **kwargs):
            result = digest(*args, **kwargs)
            observed.append(result[1])
            return result

        def measure_legacy(path):
            result = digest_file(path)
            if filesystem_path(path) == filesystem_path(self.archive):
                observed.append(self.archive.stat().st_size)
            return result

        with (mock.patch.object(zip_inspection, '_read_sha256', side_effect=measure),
              mock.patch.object(worker, 'digest_file', side_effect=measure_legacy)):
            return self.inspect(), observed

    def changed_non_target(self):
        return self.zip_bytes({self.member: self.caption, self.media: b'B' * (1024 * 1024)})

    def changed_caption(self):
        return self.zip_bytes({self.member: b'{"text":"Seek help"}', self.media: b'A' * (1024 * 1024)})

    def replace_original(self, data=None):
        stamp = self.archive.stat()
        replacement = self.root / 'replacement.cards'
        replacement.write_bytes(self.original if data is None else data)
        os.utime(replacement, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        replacement.replace(self.archive)
        self.assertEqual(self.archive.stat().st_mtime_ns, stamp.st_mtime_ns)
        self.assertEqual(self.archive.stat().st_size, stamp.st_size)

    def overwrite_preserving_size_and_time(self, data):
        stamp = self.archive.stat()
        with self.archive.open('r+b') as original:
            original.write(data)
        os.utime(self.archive, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
        self.assertEqual(self.archive.stat().st_mtime_ns, stamp.st_mtime_ns)
        self.assertEqual(self.archive.stat().st_size, stamp.st_size)

    def repack_args(self):
        overlay = self.root / 'overlay'
        (overlay / 'Data').mkdir(exist_ok=True, parents=True)
        (overlay / self.member).write_text('{"text":"拉紧缆绳"}', encoding='utf-8')
        return {'inputDir': str(overlay), 'originalArchive': str(self.archive),
                'originalSha256': self.digest, 'outputFile': str(self.root / 'translated.zip'), 'format': 'zip'}

    def assert_no_publication(self, output):
        self.assertFalse(output.exists())
        self.assertFalse(archive_tools.receipt_path(output).exists())
        self.assertEqual(list(self.root.glob('.pinhao-*')), [])
        self.assertEqual(list(self.snapshots.iterdir()), [])

    @unittest.skipUnless(os.name == 'nt', 'Uses Windows file sharing')
    def test_protected_renamed_zip_reads_one_archive_for_sha256(self):
        result, observed = self.measured_inspection()
        self.assert_inspected(result, 'protected', 1_048_820)
        self.assertEqual(observed, [1_048_820])
        self.assertEqual(self.archive.read_bytes(), self.original)

    @unittest.skipUnless(os.name == 'nt', 'Uses a native Windows extended path')
    def test_extended_windows_path_keeps_the_same_archive_identity(self):
        path = '\\\\?\\' + str(self.archive)
        self.assert_inspected(self.inspect(archive=path), 'protected', 1_048_820)

    def test_snapshot_renamed_zip_reads_two_archives_for_sha256(self):
        with mock.patch.object(zip_inspection, '_open_protected', return_value=None):
            result, observed = self.measured_inspection()
        self.assert_inspected(result, 'snapshot', 2_097_640)
        self.assertEqual(observed, [1_048_820, 1_048_820])
        self.assertEqual(self.archive.read_bytes(), self.original)

    def test_no_selected_members_need_at_most_one_archive_digest(self):
        data = self.zip_bytes({self.media: b'A' * (1024 * 1024)})
        self.archive.write_bytes(data)
        for no_protection in (False, True):
            with self.subTest(no_protection=no_protection):
                opened = zip_inspection._open_protected
                with mock.patch.object(zip_inspection, '_open_protected',
                                       side_effect=opened if not no_protection else lambda *_: None):
                    result, observed = self.measured_inspection()
                self.assertEqual(result['members'], [])
                self.assertEqual(result['receipt']['digestBytes'], len(data))
                self.assertEqual(observed, [len(data)])
                self.assertEqual(list(self.snapshots.iterdir()), [])

    def test_zip_inspection_enforces_each_selection_budget(self):
        single_limit = 256 * 1024
        files = {f'{n:02}.json': b'x' * single_limit for n in range(1, 5)}
        self.archive.write_bytes(self.zip_bytes({'00.json': b'x' * (single_limit + 1),
                                                  **files, '05.json': b'x'}))
        result = self.inspect()
        self.assertTrue(result['truncated'])
        self.assertEqual([member['file'] for member in result['members']], list(files))
        self.assertEqual(sum(member['size'] for member in result['members']), 1024 * 1024)

        files = {f'{n:02}.csv': b'id,text\n1,Hold fast' for n in range(17)}
        self.archive.write_bytes(self.zip_bytes(files))
        result = self.inspect()
        self.assertTrue(result['truncated'])
        self.assertEqual([member['file'] for member in result['members']], list(files)[:16])

    def test_snapshot_retains_selected_bytes_and_rejects_original_changes(self):
        read = archive_tools._read_zip_members
        for name, mutate in [('selected', lambda: self.overwrite_preserving_size_and_time(self.changed_caption())),
                             ('non-target', lambda: self.overwrite_preserving_size_and_time(self.changed_non_target())),
                             ('path', self.replace_original)]:
            with self.subTest(change=name):
                self.archive.write_bytes(self.original)

                def mutate_before_read(*args, **kwargs):
                    mutate()
                    result = read(*args, **kwargs)
                    self.assertEqual([row['sha256'] for row in result], [hashlib.sha256(self.caption).hexdigest()])
                    return result

                with (mock.patch.object(zip_inspection, '_open_protected', return_value=None),
                      mock.patch.object(archive_tools, '_read_zip_members', side_effect=mutate_before_read),
                      self.assertRaises(worker.WorkerError) as error):
                    self.inspect()
                self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
                self.assertEqual(set(self.root.iterdir()), {self.archive, self.snapshots})
                self.assertEqual(list(self.snapshots.iterdir()), [])

    @unittest.skipUnless(os.name == 'nt', 'Uses Windows file sharing')
    def test_concurrent_readers_share_protection_and_deny_writes_and_replacement(self):
        entered = threading.Barrier(3)
        release = threading.Event()
        read = archive_tools._read_zip_members

        def hold_handle(*args, **kwargs):
            entered.wait(timeout=10)
            if not release.wait(timeout=10):
                raise TimeoutError('Reader release did not arrive')
            return read(*args, **kwargs)

        with (mock.patch.object(archive_tools, '_read_zip_members', side_effect=hold_handle),
              ThreadPoolExecutor(max_workers=2) as pool):
            readers = [pool.submit(self.inspect) for _ in range(2)]
            try:
                entered.wait(timeout=10)
                self.assertEqual(self.archive.read_bytes(), self.original)
                with self.assertRaises(PermissionError):
                    self.overwrite_preserving_size_and_time(self.changed_non_target())
                rejected = self.root / 'rejected-replacement.cards'
                rejected.write_bytes(self.changed_non_target())
                with self.assertRaises(PermissionError):
                    rejected.replace(self.archive)
            finally:
                release.set()
            for reader in readers:
                self.assert_inspected(reader.result(timeout=10), 'protected', len(self.original))
        self.replace_original()
        self.assertEqual(self.archive.read_bytes(), self.original)

    @unittest.skipUnless(os.name == 'nt', 'Uses Windows file sharing')
    def test_existing_writer_cannot_be_inspected_or_repacked(self):
        args = self.repack_args()
        with self.archive.open('r+b'):
            for operation in (self.inspect, lambda: archive_tools.repack(args, worker)):
                with self.assertRaises(worker.WorkerError) as error:
                    operation()
                self.assertEqual(error.exception.code, 'SOURCE_BUSY')
        self.assert_no_publication(Path(args['outputFile']))
        self.replace_original()
        self.assert_inspected(self.inspect(), 'protected', len(self.original))

    def test_cancelled_inspection_discards_snapshot_and_releases_source_immediately(self):
        for no_protection in (False, True):
            with self.subTest(no_protection=no_protection):
                opened = zip_inspection._open_protected
                with (mock.patch.object(zip_inspection, '_open_protected',
                                        side_effect=opened if not no_protection else lambda *_: None),
                      mock.patch.object(archive_tools, '_read_zip_members', side_effect=KeyboardInterrupt),
                      self.assertRaises(KeyboardInterrupt)):
                    self.inspect()
                self.assertEqual(set(self.root.iterdir()), {self.archive, self.snapshots})
                self.assertEqual(list(self.snapshots.iterdir()), [])
                self.replace_original()
                self.overwrite_preserving_size_and_time(self.original)
        mode = 'protected' if os.name == 'nt' else 'snapshot'
        self.assert_inspected(self.inspect(), mode, len(self.original) * (1 if mode == 'protected' else 2))

    def test_explicit_sha_rejects_equal_size_and_time_changes_before_new_or_reused_zip_write(self):
        args = self.repack_args()
        output = Path(args['outputFile'])
        receipt = archive_tools.receipt_path(output)
        self.overwrite_preserving_size_and_time(self.changed_caption())
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack(args, worker)
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assert_no_publication(output)

        self.overwrite_preserving_size_and_time(self.original)
        initial = archive_tools.repack(args, worker)
        self.assertEqual(initial['originalSha256'], self.digest)
        self.assertTrue(archive_tools.repack(args, worker)['reused'])
        installed, record = output.read_bytes(), receipt.read_bytes()
        with zipfile.ZipFile(output) as translated:
            self.assertEqual(translated.read(self.media), b'A' * (1024 * 1024))
            self.assertIn('拉紧缆绳', translated.read(self.member).decode('utf-8'))
        self.assertEqual(self.archive.read_bytes(), self.original)

        self.overwrite_preserving_size_and_time(self.changed_non_target())
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack(args, worker)
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assertEqual(output.read_bytes(), installed)
        self.assertEqual(receipt.read_bytes(), record)

    def test_explicit_member_attachment_rechecks_expected_sha_even_for_a_reusable_view(self):
        output = self.root / 'attachment'
        receipt = archive_tools.receipt_path(output)
        args = {'archive': str(self.archive), 'outputDir': str(output), 'format': 'zip',
                'originalSha256': self.digest, 'files': [self.member]}
        attached = archive_tools.unpack(args, worker)
        self.assertEqual(attached['archiveHash'], self.digest)
        self.assertTrue(archive_tools.unpack(args, worker)['reused'])
        record = receipt.read_bytes()
        self.overwrite_preserving_size_and_time(self.changed_non_target())
        fresh = self.root / 'new-attachment'
        for target in (output, fresh):
            with self.assertRaises(worker.WorkerError) as error:
                archive_tools.unpack({**args, 'outputDir': str(target)}, worker)
            self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assertEqual((output / self.member).read_bytes(), self.caption)
        self.assertEqual(receipt.read_bytes(), record)
        self.assert_no_publication(fresh)

    def test_zip_attachment_rechecks_snapshot_after_staging_before_install(self):
        output = self.root / 'attachment'
        args = {'archive': str(self.archive), 'outputDir': str(output), 'format': 'zip',
                'originalSha256': self.digest, 'files': [self.member]}
        extract = worker.extract_zip_entries

        def replace_after_extract(*args, **kwargs):
            result = extract(*args, **kwargs)
            self.replace_original()
            return result

        with (mock.patch.object(zip_inspection, '_open_protected', return_value=None),
              mock.patch.object(worker, 'extract_zip_entries', side_effect=replace_after_extract),
              self.assertRaises(worker.WorkerError) as error):
            archive_tools.unpack(args, worker)
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assert_no_publication(output)

    def test_zip_repack_rechecks_snapshot_after_packing_before_install(self):
        args = self.repack_args()
        output = Path(args['outputFile'])
        pack = archive_tools.pack_to

        def change_after_pack(*args, **kwargs):
            result = pack(*args, **kwargs)
            self.overwrite_preserving_size_and_time(self.changed_non_target())
            return result

        with (mock.patch.object(zip_inspection, '_open_protected', return_value=None),
              mock.patch.object(archive_tools, 'pack_to', side_effect=change_after_pack),
              self.assertRaises(worker.WorkerError) as error):
            archive_tools.repack(args, worker)
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assert_no_publication(output)

    def test_cancelled_zip_repack_does_not_publish_and_releases_source(self):
        args = self.repack_args()
        output = Path(args['outputFile'])
        with (mock.patch.object(archive_tools, 'pack_to', side_effect=KeyboardInterrupt),
              self.assertRaises(KeyboardInterrupt)):
            archive_tools.repack(args, worker)
        self.assert_no_publication(output)
        self.replace_original()
        self.overwrite_preserving_size_and_time(self.original)
        result = archive_tools.repack(args, worker)
        self.assertEqual(result['originalSha256'], self.digest)

    def test_zip_repack_never_returns_a_stale_or_forged_receipt(self):
        args = self.repack_args()
        output = Path(args['outputFile'])
        receipt = archive_tools.receipt_path(output)
        archive_tools.repack(args, worker)
        installed, record = output.read_bytes(), receipt.read_bytes()
        saved = json.loads(record)
        saved['result']['originalSha256'] = hashlib.sha256(self.changed_non_target()).hexdigest()
        receipt.write_text(json.dumps(saved), encoding='utf-8')
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack(args, worker)
        self.assertEqual(error.exception.code, 'ARTIFACT_CONFLICT')
        self.assertEqual(output.read_bytes(), installed)

        receipt.write_bytes(record)
        reusable = archive_tools.reusable

        def swap_after_reuse_check(*args, **kwargs):
            result = reusable(*args, **kwargs)
            self.assertIsNotNone(result)
            self.replace_original()
            return result

        with (mock.patch.object(zip_inspection, '_open_protected', return_value=None),
              mock.patch.object(archive_tools, 'reusable', side_effect=swap_after_reuse_check),
              self.assertRaises(worker.WorkerError) as error):
            archive_tools.repack(args, worker)
        self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
        self.assertEqual(output.read_bytes(), installed)
        self.assertEqual(receipt.read_bytes(), record)


class ArchiveToolTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        (self.source / 'Data').mkdir()
        (self.source / 'Data/text.json').write_text('{"text":"A bright morning"}', encoding='utf-8')
        (self.source / 'texture.bin').write_bytes(bytes(range(256)) * 1025)

    def tearDown(self):
        shutil.rmtree(filesystem_path(self.root))
        self.temp.cleanup()

    def deep_root(self):
        root = self.root / 'project-jobs'
        while len(str(root)) < 290:
            root /= 'workspace-segment-' * 3
        filesystem_path(root).mkdir(parents=True)
        return root

    def test_deep_archive_roundtrip_preserves_hashes_receipts_and_cleanup(self):
        root = self.deep_root()
        source = root / 'source'
        shutil.copytree(filesystem_path(self.source), filesystem_path(source))
        baseline = archive_tools.inventory(self.source, worker)
        for kind in ('zip', 'xp3', 'rgss'):
            with self.subTest(kind=kind):
                archive = root / 'repacked' / ('game.' + ('rgssad' if kind == 'rgss' else kind))
                args = {'inputDir': str(source), 'outputFile': str(archive), 'format': kind}
                packed = archive_tools.repack(args, worker)
                self.assertEqual(packed['outputFile'], str(archive))
                self.assertEqual(packed['members'], baseline)
                self.assertTrue(packed['memberReadback'])
                self.assertTrue(archive_tools.repack(args, worker)['reused'])
                output = root / 'native-archives' / (kind + '-members')
                unpack_args = {'archive': str(archive), 'outputDir': str(output)}
                unpacked = archive_tools.unpack(unpack_args, worker)
                self.assertEqual(unpacked['outputDir'], str(output))
                self.assertEqual(unpacked['members'], baseline)
                self.assertTrue(archive_tools.unpack(unpack_args, worker)['reused'])
                selected = root / 'native-archives' / (kind + '-selected')
                chosen = archive_tools.unpack({'archive': str(archive), 'outputDir': str(selected),
                                                'files': ['Data/text.json']}, worker)
                self.assertEqual(chosen['members'], [row for row in baseline if row['path'] == 'Data/text.json'])
                receipt = json.loads(filesystem_path(archive_tools.receipt_path(output)).read_text(encoding='utf-8'))
                self.assertEqual(receipt['result']['outputDir'], str(output))
                filesystem_path(output / 'Data/text.json').write_bytes(b'tampered')
                with self.assertRaisesRegex(worker.WorkerError, 'output changed'):
                    archive_tools.unpack(unpack_args, worker)
        self.assertEqual(archive_tools.inventory(source, worker), baseline)
        for parent in (root / 'repacked', root / 'native-archives'):
            self.assertFalse(any(path.name.startswith('.pinhao-') for path in filesystem_path(parent).iterdir()))

    def test_deep_overlay_repack_retains_original_members(self):
        root = self.deep_root()
        overlay = root / 'overlay'
        filesystem_path(overlay / 'Data').mkdir(parents=True)
        filesystem_path(overlay / 'Data/text.json').write_bytes(b'{"text":"Changed caption"}')
        for kind in ('zip', 'xp3', 'rgss'):
            with self.subTest(kind=kind):
                original = self.root / ('original.' + kind)
                archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(original), 'format': kind}, worker)
                before = worker.digest_file(original)
                archive = root / 'packages' / ('changed.' + kind)
                result = archive_tools.repack({'inputDir': str(overlay), 'outputFile': str(archive),
                                                'originalArchive': str(original), 'format': kind}, worker)
                expected = {row['path']: row for row in archive_tools.inventory(self.source, worker)}
                expected.update({row['path']: row for row in archive_tools.inventory(overlay, worker)})
                self.assertEqual({row['path']: row for row in result['members']}, expected)
                output = root / 'native-archives' / kind
                unpacked = archive_tools.unpack({'archive': str(archive), 'outputDir': str(output), 'format': kind}, worker)
                self.assertEqual({row['path']: row for row in unpacked['members']}, expected)
                self.assertEqual(worker.digest_file(original), before)

    def test_deep_pck_and_asar_selected_unpack(self):
        root = self.deep_root()
        resources = {'data/story.json': b'{"text":"Caption"}', 'media.bin': b'untouched'}
        for kind, pack in (('pck', simple_pack), ('asar', asar)):
            with self.subTest(kind=kind):
                archive = root / ('original.' + kind)
                pack(filesystem_path(archive), resources)
                output = root / ('selected-' + kind)
                result = archive_tools.unpack({'archive': str(archive), 'outputDir': str(output),
                                                'files': ['data/story.json']}, worker)
                self.assertEqual(result['outputDir'], str(output))
                self.assertEqual([row['path'] for row in result['members']], ['data/story.json'])
                self.assertEqual(filesystem_path(output / 'data/story.json').read_bytes(), resources['data/story.json'])
                self.assertFalse(filesystem_path(output / 'media.bin').exists())

    def test_index_and_select_zip_bytes_without_a_registered_suffix(self):
        root = self.deep_root()
        original = root / 'original.zip'
        archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(original)}, worker)
        archive_bytes = filesystem_path(original).read_bytes()
        for name in ('game.zip', 'game.dat', 'game.bin', 'game.pak', 'game'):
            with self.subTest(name=name):
                archive = root / name
                filesystem_path(archive).write_bytes(archive_bytes)
                index = archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
                self.assertEqual(index['format'], 'zip')
                self.assertEqual(index['filesMaterialized'], 0)
                self.assertEqual([row['path'] for row in index['members']], ['Data/text.json', 'texture.bin'])
                output = root / (name + '-members')
                selected = archive_tools.unpack({'archive': str(archive), 'outputDir': str(output),
                                                 'files': ['Data/text.json']}, worker)
                self.assertEqual(selected['archiveHash'], index['archiveHash'])
                self.assertEqual(selected['unselectedMembers'], 1)
                self.assertEqual(filesystem_path(output / 'Data/text.json').read_bytes(),
                                 (self.source / 'Data/text.json').read_bytes())
                self.assertFalse(filesystem_path(output / 'texture.bin').exists())

        with self.assertRaisesRegex(ValueError, 'ASAR'):
            archive_tools.unpack({'archive': str(root / 'game.dat'), 'format': 'asar', 'indexOnly': True}, worker)
        named_asar = root / 'game.asar'
        filesystem_path(named_asar).write_bytes(archive_bytes)
        with self.assertRaisesRegex(ValueError, 'ASAR'):
            archive_tools.unpack({'archive': str(named_asar), 'indexOnly': True}, worker)
        invalid = root / 'broken.dat'
        for content in (b'plain asset', archive_bytes[:32]):
            filesystem_path(invalid).write_bytes(content)
            with self.assertRaises(worker.WorkerError) as error:
                archive_tools.unpack({'archive': str(invalid), 'indexOnly': True}, worker)
            self.assertEqual(error.exception.code, 'UNSUPPORTED_ARCHIVE')
        filesystem_path(invalid).write_bytes(archive_bytes.replace(b'PK\x01\x02', b'FAIL', 1))
        with self.assertRaises(zipfile.BadZipFile):
            archive_tools.unpack({'archive': str(invalid), 'indexOnly': True}, worker)

    def test_deep_worker_zip_and_unzip_preserve_members_and_conflicts(self):
        root = self.deep_root()
        source = root / 'source'
        shutil.copytree(filesystem_path(self.source), filesystem_path(source))
        with self.assertRaises(worker.WorkerError) as error:
            worker.zip_command({'sourceDir': str(source), 'filePath': str(source / 'nested.zip')})
        self.assertEqual(error.exception.code, 'OUTPUT_OVERLAP')
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack({'inputDir': str(source), 'outputFile': str(source / 'nested.zip')}, worker)
        self.assertEqual(error.exception.code, 'OUTPUT_OVERLAP')
        archive = root / 'packages' / 'game.zip'
        packed = worker.zip_command({'sourceDir': str(source), 'filePath': str(archive)})
        self.assertEqual(packed['filePath'], str(archive))
        self.assertEqual(packed['sha256'], worker.digest_file(archive))
        output = root / 'unpacked' / 'members'
        result = worker.unzip_command({'filePath': str(archive), 'outputDir': str(output)})
        self.assertEqual(result['outputDir'], str(output))
        self.assertEqual(archive_tools.inventory(source, worker), archive_tools.inventory(output, worker))
        with self.assertRaises(worker.WorkerError):
            worker.zip_command({'sourceDir': str(source), 'filePath': str(archive)})
        with self.assertRaises(worker.WorkerError):
            worker.unzip_command({'filePath': str(archive), 'outputDir': str(output)})

    def test_deep_unpack_failure_retains_safety_and_removes_temporary_root(self):
        root = self.deep_root()
        archive = self.root / 'unsafe-deep.zip'
        with zipfile.ZipFile(archive, 'w') as stream:
            stream.writestr('../escape', 'bad')
        output = root / 'members'
        with self.assertRaises(ValueError):
            archive_tools.unpack({'archive': str(archive), 'outputDir': str(output)}, worker)
        self.assertFalse(filesystem_path(output).exists())
        self.assertFalse(filesystem_path(root / 'escape').exists())
        self.assertEqual(list(filesystem_path(root).iterdir()), [])
        with self.assertRaises(worker.WorkerError):
            archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(root / 'rejected.unknown')}, worker)
        self.assertEqual(list(filesystem_path(root).iterdir()), [])

    def test_complete_member_roundtrip_and_idempotent_retries(self):
        for kind in ('zip', 'xp3', 'rgss'):
            with self.subTest(kind=kind):
                archive = self.root / ('game.' + ('rgssad' if kind == 'rgss' else kind))
                args = {'inputDir': str(self.source), 'outputFile': str(archive), 'format': kind}
                packed = archive_tools.repack(args, worker)
                self.assertTrue(packed['memberReadback'])
                self.assertTrue(archive_tools.repack(args, worker)['reused'])
                output = self.root / (kind + '-members')
                unpacked = archive_tools.unpack({'archive': str(archive), 'outputDir': str(output)}, worker)
                self.assertEqual(unpacked['members'], archive_tools.inventory(self.source, worker))
                self.assertTrue(archive_tools.unpack({'archive': str(archive), 'outputDir': str(output)}, worker)['reused'])
                (output / 'Data/text.json').write_text('tampered', encoding='utf-8')
                with self.assertRaisesRegex(worker.WorkerError, 'output changed'):
                    archive_tools.unpack({'archive': str(archive), 'outputDir': str(output)}, worker)

    def test_overlay_repack_preserves_absent_original_members(self):
        original = self.root / 'original.zip'
        archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(original)}, worker)
        overlay = self.root / 'overlay'
        (overlay / 'Data').mkdir(parents=True)
        (overlay / 'Data/text.json').write_text('{"text":"崭新的清晨"}', encoding='utf-8')
        output = self.root / 'translated.zip'
        result = archive_tools.repack({'inputDir': str(overlay), 'outputFile': str(output), 'originalArchive': str(original)}, worker)
        self.assertEqual(len(result['members']), 2)
        with zipfile.ZipFile(output) as archive:
            self.assertEqual(archive.read('texture.bin'), (self.source / 'texture.bin').read_bytes())
            self.assertIn('崭新的清晨', archive.read('Data/text.json').decode('utf-8'))

    def test_pck_unpack_preserves_raw_members(self):
        archive = self.root / 'original.pck'
        resources = {'content/dialogue.json': b'{"text":"Welcome"}', 'asset.bin': b'opaque'}
        simple_pack(archive, resources)
        result = archive_tools.unpack({'archive': str(archive), 'outputDir': str(self.root / 'pck')}, worker)
        self.assertEqual(result['files'], 2)
        self.assertEqual({row['path'] for row in result['members']}, set(resources))

    def test_xp3_preserves_non_materializable_members_and_verifies_every_payload(self):
        original = self.root / 'opaque.xp3'
        long_name = 'notes/' + 'x' * 260 + '.txt'
        source_text = self.source / 'Data/text.json'
        xp3_archive.pack(original, [('Data/text.json', source_text),
                                    ('image/desktop.ini', self.source / 'texture.bin'),
                                    (long_name, self.source / 'texture.bin')])
        output = self.root / 'opaque-members'
        args = {'archive': str(original), 'outputDir': str(output)}
        result = archive_tools.unpack(args, worker)
        self.assertEqual(result['files'], 2)
        self.assertEqual(result['archiveMembers'], 3)
        self.assertFalse(result['completeFilesystemView'])
        self.assertEqual([row['path'] for row in result['opaqueMembers']], [long_name])
        self.assertTrue(archive_tools.unpack(args, worker)['reused'])
        empty = self.root / 'empty'
        empty.mkdir()
        no_op = self.root / 'no-op.xp3'
        archive_tools.repack({'inputDir': str(empty), 'outputFile': str(no_op), 'originalArchive': str(original)}, worker)
        self.assertEqual(no_op.read_bytes(), original.read_bytes())
        # An overlay may add a new member without dropping original opaque payloads.
        overlay = self.root / 'xp3-overlay'
        (overlay / 'Data').mkdir(parents=True)
        (overlay / 'Data/text.json').write_text('{"text":"一段更长的中文对白"}', encoding='utf-8')
        (overlay / 'new.txt').write_text('added', encoding='utf-8')
        rebuilt = self.root / 'opaque-built.xp3'
        result = archive_tools.repack({'inputDir': str(overlay), 'outputFile': str(rebuilt), 'originalArchive': str(original)}, worker)
        self.assertTrue(result['memberReadback'])
        before = {row['path']: row for row in xp3_archive.member_inventory(original)}
        after = {row['path']: row for row in xp3_archive.member_inventory(rebuilt)}
        self.assertEqual(set(after), {*before, 'new.txt'})
        self.assertEqual(after[long_name], before[long_name])
        self.assertEqual(after['image/desktop.ini'], before['image/desktop.ini'])
        self.assertNotEqual(after['Data/text.json'], before['Data/text.json'])

    def test_selected_members_do_not_expand_unrelated_media(self):
        for kind in ('zip', 'xp3', 'rgss', 'pck'):
            with self.subTest(kind=kind):
                archive = self.root / ('selected.' + ('rgssad' if kind == 'rgss' else kind))
                if kind == 'pck':
                    simple_pack(archive, {'Data/text.json': b'{"text":"Caption"}', 'media.bin': b'not selected'})
                else:
                    archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(archive), 'format': kind}, worker)
                output = self.root / ('selected-' + kind)
                args = {'archive': str(archive), 'outputDir': str(output), 'format': kind, 'files': ['Data/text.json']}
                result = archive_tools.unpack(args, worker)
                self.assertEqual(result['files'], 1)
                self.assertEqual([row['path'] for row in result['members']], ['Data/text.json'])
                self.assertFalse((output / 'texture.bin').exists())
                self.assertFalse((output / 'media.bin').exists())
                self.assertTrue(archive_tools.unpack(args, worker)['reused'])
                with self.assertRaises((ValueError, worker.WorkerError)):
                    archive_tools.unpack({**args, 'outputDir': str(self.root / ('missing-' + kind)), 'files': ['missing.txt']}, worker)

    def test_asar_selected_members_use_actual_index_without_expanding_media(self):
        archive = self.root / 'app.asar'
        asar(archive, {'data/story.json': b'{"text":"Actual caption"}', 'media.bin': b'not selected'})
        output = self.root / 'selected-asar'
        args = {'archive': str(archive), 'outputDir': str(output), 'format': 'asar', 'files': ['data/story.json']}
        result = archive_tools.unpack(args, worker)
        self.assertEqual(result['files'], 1)
        self.assertFalse((output / 'media.bin').exists())
        self.assertTrue(archive_tools.unpack(args, worker)['reused'])

    def test_index_only_reports_directory_and_real_capabilities_without_extracting(self):
        for kind in ('zip', 'xp3', 'rgss', 'pck', 'asar'):
            with self.subTest(kind=kind):
                archive = self.root / ('index.' + ('rgssad' if kind == 'rgss' else kind))
                if kind == 'pck':
                    simple_pack(archive, {'Data/text.json': b'caption', 'media.bin': b'media'})
                elif kind == 'asar':
                    asar(archive, {'Data/text.json': b'caption', 'media.bin': b'media'})
                else:
                    archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(archive), 'format': kind}, worker)
                before = worker.digest_file(archive)
                with mock.patch.object(archive_tools, 'unpack_to', side_effect=AssertionError('index expanded payloads')):
                    result = archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
                self.assertEqual(result['archiveHash'], before)
                self.assertEqual(result['archiveMembers'], 2)
                self.assertEqual(result['filesMaterialized'], 0)
                self.assertFalse(result['memberPayloadsDecoded'])
                self.assertNotIn('outputDir', result)
                self.assertEqual(result['capabilities']['repack'], kind != 'asar')
                self.assertEqual(result['capabilities']['outputMode'], 'members-only' if kind == 'asar' else 'archive')
                self.assertEqual(worker.digest_file(archive), before)

    def test_partial_view_requires_matching_original_and_retains_every_unselected_member(self):
        for kind in ('zip', 'xp3', 'rgss'):
            with self.subTest(kind=kind):
                original = self.root / ('partial.' + ('rgssad' if kind == 'rgss' else kind))
                archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(original), 'format': kind}, worker)
                output = self.root / ('view-' + kind)
                view = archive_tools.unpack({'archive': str(original), 'outputDir': str(output), 'files': ['Data/text.json']}, worker)
                self.assertFalse(view['completeFilesystemView'])
                self.assertEqual(view['unselectedMembers'], 1)
                self.assertEqual(view['selectedFiles'], ['Data/text.json'])
                (output / 'Data/text.json').write_text('{"text":"A changed caption"}', encoding='utf-8')
                args = {'inputDir': str(output), 'outputFile': str(self.root / ('output.' + kind)), 'format': kind}
                with self.assertRaises(worker.WorkerError) as error:
                    archive_tools.repack(args, worker)
                self.assertEqual(error.exception.code, 'REPACK_REFERENCE')
                unrelated = self.root / ('unrelated.' + kind)
                unrelated.write_bytes(b'not the original')
                with self.assertRaises(worker.WorkerError) as error:
                    archive_tools.repack({**args, 'originalArchive': str(unrelated)}, worker)
                self.assertEqual(error.exception.code, 'SOURCE_CHANGED')
                packed = archive_tools.repack({**args, 'originalArchive': str(original)}, worker)
                self.assertTrue(packed['memberReadback'])
                self.assertEqual(packed['files'], 2)
                final = self.root / ('final-' + kind)
                archive_tools.unpack({'archive': args['outputFile'], 'outputDir': str(final), 'format': kind}, worker)
                self.assertEqual((final / 'texture.bin').read_bytes(), (self.source / 'texture.bin').read_bytes())
                self.assertIn('changed caption', (final / 'Data/text.json').read_text(encoding='utf-8'))

    def test_same_output_cannot_reuse_a_different_selection(self):
        archive = self.root / 'choice.zip'
        archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(archive)}, worker)
        args = {'archive': str(archive), 'outputDir': str(self.root / 'choice'), 'files': ['Data/text.json']}
        archive_tools.unpack(args, worker)
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.unpack({**args, 'files': ['texture.bin']}, worker)
        self.assertEqual(error.exception.code, 'ARTIFACT_CONFLICT')

    def test_asar_index_and_selected_read_ignore_missing_unselected_sidecar(self):
        archive = self.root / 'sidecar.asar'
        body = b'A complete caption.'
        tree = {'files': {'story.txt': {'size': len(body), 'offset': '0'},
                          'outside.bin': {'size': 100, 'unpacked': True}}}
        raw = json.dumps(tree).encode('utf-8')
        padded = raw + b'\0' * (-len(raw) % 4)
        header = struct.pack('<II', len(padded) + 4, len(raw)) + padded
        archive.write_bytes(struct.pack('<II', 4, len(header)) + header + body)
        directory = archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
        self.assertEqual(directory['archiveMembers'], 2)
        self.assertTrue(next(row for row in directory['members'] if row['path'] == 'outside.bin')['unpacked'])
        output = self.root / 'sidecar-choice'
        selected = archive_tools.unpack({'archive': str(archive), 'outputDir': str(output), 'files': ['story.txt']}, worker)
        self.assertEqual((output / 'story.txt').read_bytes(), body)
        self.assertFalse(selected['completeFilesystemView'])
        with self.assertRaises((OSError, ValueError)):
            archive_tools.unpack({'archive': str(archive), 'outputDir': str(self.root / 'missing-sidecar'), 'files': ['outside.bin']}, worker)

    def test_index_preserves_opaque_member_identity_and_asar_repack_is_explicitly_unsupported(self):
        archive = self.root / 'opaque-index.xp3'
        long_name = 'folder/' + 'x' * 260 + '.txt'
        xp3_archive.pack(archive, [('story.txt', self.source / 'Data/text.json'), (long_name, self.source / 'texture.bin')])
        directory = archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
        opaque = next(row for row in directory['members'] if row['path'] == long_name)
        self.assertFalse(opaque['materializable'])
        self.assertEqual(opaque['disposition'], 'retained-in-original-archive')
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(self.root / 'bad.asar')}, worker)
        self.assertEqual(error.exception.code, 'REPACK_UNSUPPORTED')

    def test_rgss3_directory_requires_original_for_repacking(self):
        archive = self.root / 'Game.rgss3a'
        archive_v3(archive, [('Data/story.txt', b'A complete caption')])
        result = archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
        self.assertEqual(result['archiveVersion'], 3)
        self.assertTrue(result['capabilities']['select'])
        self.assertTrue(result['capabilities']['repack'])
        self.assertTrue(result['capabilities']['repackRequiresOriginal'])

    def test_rgss3_rebuild_matches_independent_bytes_for_all_lengths_and_layouts(self):
        sizes = [0, 1, 2, 3, 4, 5, 65535, 65536, 65537]
        resources = [('画像\\絵%02d.bin' % (9 - i), 0xfe900387 + i * 17,
                      (bytes(range(251)) * 262)[:n]) for i, n in enumerate(sizes)]
        physical = [7, 4, 8, 0, 6, 1, 3, 5, 2]
        for words, seed in ((1, 31), (4, 0xfefefeff)):
            with self.subTest(terminator=words):
                original = self.root / ('layout%d.rgss3a' % words)
                original.write_bytes(layout_fixture(resources, physical, seed, words)[0])
                overlay = self.root / ('overlay%d' % words)
                view = archive_tools.unpack({'archive': str(original), 'outputDir': str(overlay)}, worker)
                for name, _, data in resources:
                    self.assertEqual((overlay / name.replace('\\', '/')).read_bytes(), data)
                before = worker.digest_file(original)
                no_op = self.root / ('copy%d.rgss3a' % words)
                args = {'originalArchive': str(original), 'inputDir': str(overlay), 'outputFile': str(no_op)}
                same = archive_tools.repack(args, worker)
                self.assertEqual(same['changedMembers'], [])
                self.assertEqual(no_op.read_bytes(), original.read_bytes())
                self.assertTrue(archive_tools.repack(args, worker)['reused'])
                revised = list(resources)
                for i in [0, 2, 3, 4, 6, 7, 8]:
                    name, key, raw = resources[i]
                    replacement = b'Z' * sizes[-1 - i]
                    revised[i] = (name, key, replacement)
                    (overlay / name.replace('\\', '/')).write_bytes(replacement)
                built = self.root / ('built%d.rgss3a' % words)
                args['outputFile'] = str(built)
                result = archive_tools.repack(args, worker)
                self.assertEqual(result['archiveVersion'], 3)
                self.assertEqual(result['originalSha256'], view['archiveHash'])
                self.assertEqual(built.read_bytes(), layout_fixture(revised, physical, seed, words)[0])
                self.assertEqual({r['path']: r['sha256'] for r in result['members']},
                                 {n.replace('\\', '/'): hashlib.sha256(raw).hexdigest() for n, _, raw in revised})
                self.assertEqual(before, worker.digest_file(original))

    def test_rgss3_rejects_ambiguous_and_truncated_inputs_and_keeps_last_product(self):
        original = self.root / 'base.rgss3a'
        resources = [('B.bin', 123, b'one'), ('A.bin', 456, b'two')]
        seed, mask = 0xab, 0xab * 9 + 3
        binary, slots, end = layout_fixture(resources, [1, 0], seed, 1)
        overlay = self.root / 'overlay'
        overlay.mkdir()
        good = self.root / 'last.rgss3a'
        original.write_bytes(binary)
        args = {'originalArchive': str(original), 'originalSha256': worker.digest_file(original),
                'inputDir': str(overlay), 'outputFile': str(good)}
        archive_tools.repack(args, worker)
        def word_at(data, index, value):
            return data[:index] + struct.pack('<I', value ^ mask) + data[index + 4:]
        second_offset = struct.unpack_from('<I', binary, slots[1])[0] ^ mask
        malformed = {
            'missing sentinel': binary[:end] + binary[end + 4:],
            'short table': binary[:slots[0] + 9], 'short name': binary[:slots[0] + 18],
            'short payload': binary[:second_offset + 1],
            'overlap': word_at(binary, slots[0], second_offset + 1),
            'inside table': word_at(binary, slots[0], slots[1]),
            'out of bounds': word_at(binary, slots[1], len(binary) + 1),
            '32-bit overflow': word_at(binary, slots[1] + 4, 0xffffffff),
        }
        for path1, path2 in [('../esc', 'valid'), ('x/a', 'X\\a'), ('a', 'A/b'), ('x/a', 'x'),
                             ('aux.txt', 'valid'), ('a/b.', 'valid'), ('D:foo', 'valid'), ('a/b?', 'valid'),
                             ('bad\x00name', 'valid'), ('ok/a', 'OK/b'), ('a\\b', 'a/b')]:
            malformed[path1 + path2] = layout_fixture([(path1, 1, b''), (path2, 2, b'x')], [1, 0], seed, 4)[0]
        for label, data in malformed.items():
            with self.subTest(label=label):
                invalid = self.root / 'invalid.rgss3a'
                invalid.write_bytes(data)
                failed = self.root / 'rejected.rgss3a'
                with self.assertRaises(ValueError):
                    archive_tools.repack({**args, 'originalArchive': str(invalid), 'originalSha256': worker.digest_file(invalid),
                                          'outputFile': str(failed)}, worker)
                self.assertFalse(failed.exists())
                self.assertEqual(invalid.read_bytes(), data)
                self.assertEqual(worker.digest_file(good), args['originalSha256'])
        self.assertTrue(archive_tools.repack(args, worker)['reused'])

    def test_rgss3_requires_current_template_and_rejects_new_members_or_stale_receipts(self):
        original, v1 = self.root / 'template.rgss3a', self.root / 'legacy.rgssad'
        archive_v3(original, [('a', b'record')])
        archive_tools.repack({'inputDir': str(self.source), 'outputFile': str(v1)}, worker)
        overlay = self.root / 'overlay'
        archive_tools.unpack({'archive': str(original), 'outputDir': str(overlay)}, worker)
        output = self.root / 'product.rgss3a'
        args = {'originalArchive': str(original), 'inputDir': str(overlay), 'outputFile': str(output)}
        good = archive_tools.repack(args, worker)
        for override in [{'originalArchive': None, 'inputDir': str(self.source)},
                         {'originalArchive': None, 'outputFile': str(self.root / 'downgraded.rgssad')},
                         {'originalArchive': str(v1), 'inputDir': str(self.source)},
                         {'originalArchive': str(v1), 'inputDir': str(self.source),
                          'originalSha256': worker.digest_file(original), 'format': 'rgss',
                          'outputFile': str(self.root / 'wrong.rgss')},
                         {'format': 'zip'}, {'format': 'rgssad'}, {'originalSha256': '0' * 64},
                         {'inputDir': str(self.source)}]:
            with self.subTest(override=override), self.assertRaises(worker.WorkerError):
                archive_tools.repack({**args, **override}, worker)
        receipt = archive_tools.receipt_path(overlay)
        correct = receipt.read_bytes()
        stale = json.loads(correct)
        stale['identity']['tool'] = 'pinhao-archive-tools-v3'
        receipt.write_text(json.dumps(stale))
        with self.assertRaisesRegex(worker.WorkerError, 'receipt'):
            archive_tools.repack(args, worker)
        receipt.write_bytes(correct)
        extra = overlay / 'new'
        extra.touch()
        rejected = self.root / 'add.rgss3a'
        with self.assertRaisesRegex(ValueError, 'existing member'):
            archive_tools.repack({**args, 'outputFile': str(rejected)}, worker)
        self.assertFalse(rejected.exists())
        extra.unlink()
        self.assertEqual(worker.digest_file(output), good['sha256'])
        self.assertEqual(worker.digest_file(original), good['originalSha256'])
        self.assertTrue(archive_tools.repack(args, worker)['reused'])

    def test_rgss3_rejects_growth_past_u32_before_creating_staging_file(self):
        original = self.root / 'template.rgss3a'
        archive_v3(original, [('a', b'x')])
        staged = self.root / 'staged.rgss3a'
        with self.assertRaisesRegex(ValueError, '32-bit'):
            rgss_archive.repack_v3(original, staged, {'a': self.source / 'texture.bin'},
                                   {'a': {'path': 'a', 'sha256': '0' * 64, 'size': 0xffffffff}})
        self.assertFalse(staged.exists())

    def test_rgss3_reopens_and_detects_damage_to_replacements_original_ciphertext_and_padding(self):
        original = self.root / 'template.rgss3a'
        original.write_bytes(layout_fixture([('z', 11, b'original'), ('a', 2, b'kept')], [1, 0], 27, 4)[0])
        overlay = self.root / 'overlay'
        overlay.mkdir()
        (overlay / 'z').write_bytes(b'revised payload')
        output = self.root / 'product.rgss3a'
        args = {'originalArchive': str(original), 'originalSha256': worker.digest_file(original),
                'inputDir': str(overlay), 'outputFile': str(output)}
        parse = rgss_archive.read_v3
        for location in ('edited', 'unchanged', 'gap', 'trailer'):
            def corrupt_staged(stream):
                layout = parse(stream)
                if Path(stream.name).name == 'staged.rgss3a':
                    _, entries, table_end, length = layout
                    pos = {'edited': entries[0].offset, 'unchanged': entries[1].offset,
                           'gap': table_end + 1, 'trailer': length - 1}[location]
                    with Path(stream.name).open('r+b') as disk:
                        disk.seek(pos)
                        value = disk.read(1)[0]
                        disk.seek(pos)
                        disk.write(bytes([value ^ 1]))
                    # Discard any buffered prefix read before corruption.
                    stream.seek(0, os.SEEK_END)
                return layout
            with self.subTest(location=location), mock.patch.object(rgss_archive, 'read_v3', side_effect=corrupt_staged):
                with self.assertRaisesRegex(ValueError, 'readback'):
                    archive_tools.repack(args, worker)
            self.assertFalse(output.exists())
        self.assertEqual(worker.digest_file(original), args['originalSha256'])
        self.assertTrue(archive_tools.repack(args, worker)['memberReadback'])
        self.assertTrue(archive_tools.repack(args, worker)['reused'])

    def test_rgss3_detects_mid_build_changes_and_recovers_interrupted_publication(self):
        original = self.root / 'template.rgss3a'
        archive_v3(original, [('a', b'original')])
        overlay = self.root / 'overlay'
        overlay.mkdir()
        replacement = overlay / 'a'
        replacement.write_bytes(b'approved')
        last, output = self.root / 'last.rgss3a', self.root / 'new.rgss3a'
        args = {'originalArchive': str(original), 'originalSha256': worker.digest_file(original),
                'inputDir': str(overlay), 'outputFile': str(last)}
        previous = archive_tools.repack(args, worker)
        args['outputFile'] = str(output)
        write = archive_tools.repack_v3
        for changing in (replacement, original):
            with self.subTest(changing=changing.name):
                previous_bytes = changing.read_bytes()
                def mutate_input(*params):
                    result = write(*params)
                    changing.write_bytes(previous_bytes + b'concurrent writer')
                    return result
                with mock.patch.object(archive_tools, 'repack_v3', side_effect=mutate_input):
                    with self.assertRaisesRegex(worker.WorkerError, 'changed during'):
                        archive_tools.repack(args, worker)
                self.assertFalse(output.exists())
                self.assertEqual(changing.read_bytes(), previous_bytes + b'concurrent writer')
                changing.write_bytes(previous_bytes)
        install = archive_tools.install_new
        for phase in ('archive', 'receipt'):
            args['outputFile'] = str(self.root / (phase + '.rgss3a'))
            target = Path(args['outputFile'])
            fail_at = target if phase == 'archive' else archive_tools.receipt_path(target)
            def interrupt(source, destination):
                if Path(destination).name == fail_at.name:
                    raise OSError('interrupted publication')
                return install(source, destination)
            with self.subTest(phase=phase), mock.patch.object(archive_tools, 'install_new', side_effect=interrupt):
                with self.assertRaisesRegex(OSError, 'interrupted publication'):
                    archive_tools.repack(args, worker)
            self.assertEqual(worker.digest_file(original), args['originalSha256'])
            self.assertEqual(worker.digest_file(last), previous['sha256'])
            self.assertEqual(archive_tools.repack(args, worker)['sha256'], previous['sha256'])
            self.assertTrue(archive_tools.repack(args, worker)['reused'])

    def test_rgss3_verifies_inputs_after_claim_and_binds_receipt_to_published_path(self):
        original = self.root / 'template.rgss3a'
        archive_v3(original, [('a', b'base')])
        overlay = self.root / 'overlay'
        overlay.mkdir()
        edit = overlay / 'a'
        edit.write_bytes(b'approved')
        output = self.root / 'final.rgss3a'
        args = {'originalArchive': str(original), 'originalSha256': worker.digest_file(original),
                'inputDir': str(overlay), 'outputFile': str(output)}
        install = archive_tools.install_new
        def change_after_claim(source, target):
            install(source, target)
            if target.suffix == '.pending':
                edit.write_bytes(b'modified during claim')
        with mock.patch.object(archive_tools, 'install_new', side_effect=change_after_claim):
            with self.assertRaisesRegex(worker.WorkerError, 'changed during'):
                archive_tools.repack(args, worker)
        self.assertFalse(output.exists())
        self.assertFalse(archive_tools.receipt_path(output).exists())
        edit.write_bytes(b'approved')
        previous = archive_tools.repack(args, worker)
        moved = self.root / 'moved.rgss3a'
        shutil.copyfile(output, moved)
        shutil.copyfile(archive_tools.receipt_path(output), archive_tools.receipt_path(moved))
        with self.assertRaisesRegex(worker.WorkerError, 'inputs changed'):
            archive_tools.repack({**args, 'outputFile': str(moved)}, worker)
        self.assertEqual(worker.digest_file(output), previous['sha256'])
        self.assertEqual(worker.digest_file(original), previous['originalSha256'])
        self.assertTrue(archive_tools.repack(args, worker)['reused'])

    def test_rgss3_concurrent_distinct_replacements_never_clobber_published_archive(self):
        original = self.root / 'template.rgss3a'
        archive_v3(original, [('a', b'base')])
        output = self.root / 'final.rgss3a'
        args = {'originalArchive': str(original), 'originalSha256': worker.digest_file(original),
                'outputFile': str(output)}
        edits = {}
        for choice in ('left', 'right'):
            root = self.root / choice
            root.mkdir()
            (root / 'a').write_bytes(choice.encode())
            edits[choice] = {**args, 'inputDir': str(root)}
        barrier = threading.Barrier(2)
        install = archive_tools.install_new
        def simultaneous_claim(source, target):
            if target.suffix == '.pending':
                barrier.wait(timeout=10)
            install(source, target)
        with mock.patch.object(archive_tools, 'install_new', side_effect=simultaneous_claim), ThreadPoolExecutor(2) as pool:
            futures = {choice: pool.submit(archive_tools.repack, request, worker) for choice, request in edits.items()}
        winners = [choice for choice, job in futures.items() if job.exception() is None]
        self.assertEqual(len(winners), 1)
        for choice, job in futures.items():
            if choice == winners[0]:
                self.assertEqual(worker.digest_file(output), job.result()['sha256'])
                self.assertEqual(job.result()['members'][0]['sha256'], hashlib.sha256(choice.encode()).hexdigest())
                self.assertTrue(archive_tools.repack(edits[choice], worker)['reused'])
            else:
                self.assertIsInstance(job.exception(), worker.WorkerError)
                with self.assertRaises(worker.WorkerError):
                    archive_tools.repack(edits[choice], worker)
        self.assertFalse(list(self.root.glob('*.pending')))
        self.assertEqual(worker.digest_file(original), args['originalSha256'])

    def test_pck_repack_uses_fixed_native_codec_and_complete_readback(self):
        if godot_native.executable(worker.ROOT) is None:
            self.skipTest('Prepare the fixed Godot codec')
        original = self.root / 'reference.pck'
        simple_pack(original, {'content/first.json': b'{"text":"Hello"}', 'asset.bin': b'preserved asset'})
        overlay = self.root / 'pck-overlay'
        (overlay / 'content').mkdir(parents=True)
        (overlay / 'content/first.json').write_text('{"text":"一段更长的中文文字"}', encoding='utf-8')
        result = archive_tools.repack({'inputDir': str(overlay), 'outputFile': str(self.root / 'built.pck'),
                                       'originalArchive': str(original)}, worker)
        self.assertEqual({row['path'] for row in result['members']}, {'content/first.json', 'asset.bin'})
        self.assertTrue(result['memberReadback'])

    def test_scene_remap_omission_requires_native_binding_and_a_distinct_receipt(self):
        if godot_native.executable(worker.ROOT) is None:
            self.skipTest('Prepare the fixed Godot codec')
        scene, remap, compiled = 'tower.tscn', 'tower.tscn.remap', '.godot/exported/tower.scn'
        original, overlay = self.root / 'chapter.pck', self.root / 'overlay'
        payload = b'Original compiled payload'
        simple_pack(original, {remap: b'[remap]\npath="res://.godot/exported/tower.scn"\n', compiled: payload})
        overlay.mkdir()
        (overlay / scene).write_bytes(b'Localized scene')
        args = {'inputDir': str(overlay), 'originalArchive': str(original), 'outputFile': str(self.root / 'plain.pck'),
                'omit_pck_remaps': [remap]}
        plain = archive_tools.repack(args, worker)
        self.assertEqual({row['path'] for row in plain['members']}, {remap, compiled, scene})
        with self.assertRaises(worker.WorkerError) as error:
            archive_tools.repack(args, worker, omit_pck_remaps=[remap])
        self.assertEqual(error.exception.code, 'ARTIFACT_CONFLICT')
        args['outputFile'] = str(self.root / 'localized.pck')
        result = archive_tools.repack(args, worker, omit_pck_remaps=[remap])
        self.assertEqual({row['path']: row['sha256'] for row in result['members']},
                         {compiled: hashlib.sha256(payload).hexdigest(), scene: worker.digest_file(overlay / scene)})
        self.assertTrue(archive_tools.repack(args, worker, omit_pck_remaps=[remap])['reused'])

    def test_unsafe_archive_fails_before_output_publication(self):
        archive = self.root / 'invalid.zip'
        with zipfile.ZipFile(archive, 'w') as stream:
            stream.writestr('../escape', 'bad')
        output = self.root / 'unsafe'
        with self.assertRaises(ValueError):
            archive_tools.unpack({'archive': str(archive), 'outputDir': str(output)}, worker)
        self.assertFalse(output.exists())

    def test_zip_inspection_accepts_windows_83_short_path_and_keeps_symlink_rejection(self):
        if os.name != 'nt':
            self.skipTest('Windows 8.3 short-path test')
        import ctypes
        from ctypes import wintypes

        folder = self.root / 'long directory name for 83 test'
        folder.mkdir()
        archive = folder / 'sample archive.zip'
        with zipfile.ZipFile(archive, 'w') as stream:
            stream.writestr('dialogue.txt', 'Hello from 8.3 path')
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        get_short = kernel.GetShortPathNameW
        get_short.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
        get_short.restype = wintypes.DWORD
        size = get_short(str(archive), None, 0)
        buf = ctypes.create_unicode_buffer(size)
        written = get_short(str(archive), buf, size)
        target = buf.value if written and written < size else str(archive)
        result = archive_tools.unpack({'archive': target, 'indexOnly': True}, worker)
        self.assertEqual([row['path'] for row in result['members']], ['dialogue.txt'])
        with mock.patch.object(zip_inspection, '_windows_long_path', return_value=str(self.root / 'other.zip')):
            with self.assertRaises(worker.WorkerError) as error:
                archive_tools.unpack({'archive': str(archive), 'indexOnly': True}, worker)
            self.assertEqual(error.exception.code, 'SOURCE_CHANGED')


if __name__ == '__main__':
    unittest.main()
