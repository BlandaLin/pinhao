"""Synthetic container/codec integration tests; no game resources are distributed."""
from __future__ import annotations

import base64
import hashlib
import io
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from unittest import mock
import uuid
import zipfile

import worker
import yukar_archive as archive
import yukar_native as adapter
from test_support import assert_release_notes, cleanup_temporary


def string(value):
    raw = value.encode('utf-8')
    length, prefix = len(raw), bytearray()
    while length >= 128:
        prefix.append((length & 127) | 128)
        length >>= 7
    return bytes(prefix) + bytes((length,)) + raw


def resource(kind, ident, name, tail=b''):
    body = uuid.UUID(ident).bytes_le + string(name) + tail
    opaque_data = b'unknown-layout-order-data!'
    opaque = struct.pack('<Ih', len(opaque_data), 99) + opaque_data
    return b'YUKAR\x06\0\0\0\x01\0\x07\0\x06\0\0\0' + struct.pack('<Ih', len(body), kind) + body + opaque


def display_font(family='Fixture Sans', *, otf=False, icon=False, single_symbol=False):
    """Synthetic single-face SFNT with four distinct display outlines."""
    name = family.encode('utf-16-be')
    names = struct.pack('>9H', 0, 1, 18, 3, 1, 1033, 1, len(name), 0) + name
    codes = range(0xE000, 0xE020) if icon else range(32, 127)
    glyphs = {} if single_symbol else {ord(char): index for index, char in enumerate('AaEe', 1)}
    groups = b''.join(struct.pack('>3I', code, code, glyphs.get(code, 1)) for code in codes)
    cmap = struct.pack('>4HI2H3I', 0, 1, 3, 10, 12, 12, 0, 16 + len(groups), 0, len(codes)) + groups
    head = bytearray(54)
    struct.pack_into('>III', head, 0, 0x10000, 0x10000, 0)
    struct.pack_into('>IHH', head, 12, 0x5F0F3CF5, 0, 1000)
    tables = {b'name': names, b'cmap': cmap, b'head': head}
    if otf:
        # Standalone CFF1 with .notdef and four triangular outlines of different widths.
        tables[b'CFF '] = base64.b64decode(
            'AQAEAQABAQEMRml4dHVyZVNhbnMAAQEBF/gbAvgbA/gYBIuL68sFzQ+L9xMS1hEAAQEBDUZpeHR1cmUg'
            'U2FucwAAAAAiAEIAJgBGAAUBAQQOGCIs+IgO+IiLFrsGW8sFDviIixbLBkvLBQ74iIsW2wY7ywUO+IiLFusGK8sFDg==')
        tables[b'maxp'] = struct.pack('>IH', 0x5000, 5)
    else:
        outlines = [struct.pack('>5h2H6B', 1, 0, 0, width, 64, 2, 0, 0x31, 0x33, 0x27, width, width, 64)
                    for width in (48, 64, 80, 96)]
        tables[b'glyf'] = b''.join(outlines)
        tables[b'loca'] = struct.pack('>6H', 0, *(index * len(outlines[0]) // 2 for index in range(5)))
        tables[b'maxp'] = struct.pack('>I14H', 0x10000, 5, 3, 1, *([0] * 11))
    count = len(tables)
    power = count.bit_length() - 1
    directory = bytearray(struct.pack('>4s4H', b'OTTO' if otf else b'\0\1\0\0', count,
                                      16 << power, power, 16 * count - (16 << power)))
    payload = bytearray()
    for tag, raw in sorted(tables.items()):
        offset = 12 + 16 * count + len(payload)
        padded = bytes(raw).ljust((len(raw) + 3) & ~3, b'\0')
        checksum = sum(word for word, in struct.iter_unpack('>I', padded)) & 0xffffffff
        directory += struct.pack('>4sIII', tag, checksum, offset, len(raw))
        if tag == b'head':
            adjustment = offset + 8
        payload += padded
    sfnt = directory + payload
    checksum = sum(word for word, in struct.iter_unpack('>I', sfnt))
    struct.pack_into('>I', sfnt, adjustment, (0xB1B0AFBA - checksum) & 0xffffffff)
    return bytes(sfnt)


def collection(face):
    # TTC table offsets are relative to the collection, including its 16-byte header.
    face = bytearray(face)
    for index in range(struct.unpack_from('>H', face, 4)[0]):
        pos = 12 + index * 16 + 8
        struct.pack_into('>I', face, pos, 16 + struct.unpack_from('>I', face, pos)[0])
    return struct.pack('>4sIII', b'ttcf', 0x10000, 1, 16) + face


class ContainerTests(unittest.TestCase):
    def test_sgb_both_containers_and_offsets(self):
        entries = [('Hero.sgr', 'visible text'.encode(), None), ('res/icon.png', bytes(range(256)) * 4, None)]
        for kind, header in (('YUKARPKG', b'YUKARPKG'), ('SGBDAT', b'SGBDAT\0\x01')):
            layout = {'kind': kind, 'header': header}
            raw = archive.sgb_write(layout, entries)
            actual_layout, actual = archive.sgb_read(raw)
            self.assertEqual(actual_layout, layout)
            self.assertEqual([(n, b) for n, b, _ in actual], [(n, b) for n, b, _ in entries])
        for key in (archive.KEY1, archive.KEY2):
            for offset in (0, 7, 8, 99):
                raw = bytes(range(256)) * 2
                self.assertEqual(archive.crypt(archive.crypt(raw, key, offset, True), key, offset), raw)

    def test_bakin_zip_and_resource_sections(self):
        entries = [('GameSettings.rbr', b'catalog record', None), ('res/icon.png', bytes(range(256)) * 12, None)]
        for modern in (False, True):
            layout = {'kind': 'BKNPAK', 'modern': modern, 'title': 'Loading...', 'zipped': ['GameSettings.rbr']}
            raw = archive.bakin_write(layout, entries)
            actual_layout, actual = archive.bakin_read(raw)
            self.assertEqual(layout, actual_layout)
            self.assertEqual([(n, b) for n, b, _ in entries], [(n, b) for n, b, _ in actual])
        corrupt = bytearray(raw)
        corrupt[30] ^= 1
        with self.assertRaises(ValueError):
            archive.bakin_read(corrupt)

    def test_container_paths_and_duplicate_records(self):
        for name in ('../game.exe', 'C:/game.exe', '/root/game.exe'):
            with self.assertRaises(ValueError):
                archive.valid_name(name)
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, 'w') as zipfile_out:
            zipfile_out.writestr('Name.txt', b'a')
            zipfile_out.writestr('name.txt', b'b')
        with self.assertRaises(ValueError):
            archive.zip_read(payload.getvalue())

    def test_sgb_zip_directory_and_comment_survive_and_unknown_trailer_blocks_repack(self):
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, 'w') as packed:
            packed.writestr('Ui/', b'')
            packed.writestr('Ui/Bytes.bin', b'opaque record')
            packed.comment = b'publisher\0metadata'
        wrapper = b'YUKARPKG' + payload.getvalue()[8:]
        layout, entries = archive.sgb_read(wrapper)
        rebuilt = archive.sgb_write(layout, entries)
        with zipfile.ZipFile(io.BytesIO(archive.ZIP_HEADER + rebuilt[8:])) as check:
            self.assertEqual(check.namelist(), ['Ui/', 'Ui/Bytes.bin'])
            self.assertEqual(check.comment, b'publisher\0metadata')
            self.assertEqual(check.read('Ui/Bytes.bin'), b'opaque record')
        layout, entries = archive.sgb_read(wrapper + b'opaque trailing index')
        with self.assertRaisesRegex(ValueError, 'unknown|noncanonical'):
            archive.sgb_write(layout, entries)


@unittest.skipUnless(os.name == 'nt', 'Native catalog codec uses Windows .NET Framework')
class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='pinhao-yukar-')
        self.root = Path(self.temp.name)
        self.game = self.root / 'game'
        self.game.mkdir()
        self.compiler = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        if not self.compiler.is_file():
            self.skipTest('Framework compiler unavailable')
        source = Path(__file__).parent / 'fixtures' / 'YukarCatalogFixture.cs'
        self.compile_codec(source)

    def compile_codec(self, source):
        result = subprocess.run([str(self.compiler), '/nologo', '/target:library', '/out:' + str(self.game / 'common.dll'), str(source)], capture_output=True)
        self.assertEqual(result.returncode, 0, result.stdout)

    def tearDown(self):
        cleanup_temporary(self.temp)

    def make_game(self, engine):
        suffix = '.sgr' if engine == adapter.ENGINES[0] else '.rbr'
        settings = resource(3, '11111111-1111-1111-1111-111111111111', 'Fixture', string('{0} attacks!'))
        hero = resource(1, '22222222-2222-2222-2222-222222222222', 'Guide', string('A friendly guide.') + struct.pack('<I', 77))
        script = resource(2, '33333333-3333-3333-3333-333333333333', 'INTERNAL_SCRIPT',
                          struct.pack('<II', 2, 0) + string(r'Welcome {0}! \c[1]') + struct.pack('<I', 1) + string('INTERNAL_TARGET'))
        native_layout = resource(4, '44444444-4444-4444-4444-444444444444', 'LayoutTest',
                                 string('Choose a path.') + struct.pack('<f', 420.0))
        png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6/EkAAAAASUVORK5CYII=')
        entries = [('GameSettings' + suffix, settings, None), ('Hero' + suffix, hero, None),
                   ('Layout' + suffix, native_layout, None), ('map/Start' + suffix, script, None), ('res/icon.png', png, None)]
        if engine == adapter.ENGINES[0]:
            layout = {'kind': 'SGBDAT', 'header': b'SGBDAT\0\x01'}
            name = 'data.sgbpack'
            (self.game / 'sgb_rpgplayer.exe').write_bytes(b'MZ-fixture')
        else:
            layout = {'kind': 'BKNPAK', 'modern': True, 'title': 'Loading...', 'zipped': [entry[0] for entry in entries[:-1]]}
            name = 'data.rbpack'
            (self.game / 'Fixture.exe').write_bytes(b'MZ-fixture')
        (self.game / name).write_bytes(adapter.write_archive(layout, entries, engine))
        (self.game / 'save01.sav').write_bytes(b'PRIVATE SAVE')
        return name, entries

    def run_native(self, engine):
        archive_name, original_entries = self.make_game(engine)
        layout, _ = adapter.read_archive((self.game / archive_name).read_bytes(), engine)
        original_text = b'{"text":"Original extra text"}'
        original_entries.insert(-1, ('extra/dialogue.json', original_text, None))
        original_entries[0:0] = [('save/private.json', b'{"personal":"private save"}', None),
                                 ('PinHao-assist-session.json', b'{"token":"neutral-private-session"}', None),
                                 ('img/save/template.bin', b'authored static resource', None),
                                 ('cache/story.bin', b'authored static cache', None)]
        (self.game / archive_name).write_bytes(adapter.write_archive(layout, original_entries, engine))
        original_files = {path.name: path.read_bytes() for path in self.game.iterdir()}
        work = self.root / 'work'
        result = adapter.extract(self.game, work, adapter.probe(self.game), worker, {})
        self.assertTrue(result['units'])
        self.assertTrue(any(unit['source'] == 'A friendly guide.' for unit in result['units']))
        self.assertFalse(any(unit['source'] in ('R_itemhook', '#cam_default', 'a.hp + b.hp') for unit in result['units']))
        self.assertEqual(len(result['images']), 1)
        self.assertFalse(any('INTERNAL' in unit['source'] for unit in result['units']))
        manifest, sheets = worker.native.load_work(work)
        for name, sheet in sheets.items():
            for unit in sheet['units']:
                if unit['source'] == 'Guide':
                    unit['translation'] = '向导'
            worker.json_write(work / 'editable' / name, sheet)
        built = self.root / 'built'
        adapter.build(work, work / 'editable', built, worker)
        overlay = self.root / 'image-overlays'
        overlay_file = overlay / 'res/icon.png'
        overlay_file.parent.mkdir(parents=True)
        overlay_file.write_bytes(original_entries[-1][1] + b'PNG-metadata')
        text_overlay = self.root / 'text-overlays'
        text_file = text_overlay / 'extra/dialogue.json'
        text_file.parent.mkdir(parents=True)
        text_file.write_bytes(b'{"text":"Supplemental extra text"}')
        args = {'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built),
                'outputDir': str(self.root / 'output'), 'assetOverlayDir': str(overlay),
                'adapterOverlayDir': str(text_overlay),
                'adapterOverlayFiles': [{'file':'extra/dialogue.json', 'sha256':worker.digest_file(text_file),
                                         'sourceHash':hashlib.sha256(original_text).hexdigest()}],
                'assetOverlayFiles': [{'file': 'res/icon.png', 'sha256': worker.digest_file(overlay_file),
                                       'sourceHash': hashlib.sha256(original_entries[-1][1]).hexdigest()}]}
        report = adapter.assemble(args, worker)
        assert_release_notes(self, self.root / 'output',
                             '本汉化成果由拼好汉化免费分享。\n切勿付费购买此资源；如已付款，请联系交易平台申请退款。\n'
                             '启动原游戏程序即可游玩，汉化文字已回写原生资源。\n感谢原作者与参与制作的同好，祝游玩愉快。')
        self.assertEqual(report['imageFiles'], 1)
        self.assertEqual(report['adapterFiles'], 1)
        self.assertFalse((self.root / 'output/save01.sav').exists())
        _, entries = adapter.read_archive((self.root / 'output' / archive_name).read_bytes(), engine)
        payloads = dict((name, value) for name, value, _ in entries)
        hero_name = 'Hero.sgr' if engine == adapter.ENGINES[0] else 'Hero.rbr'
        self.assertIn('向导'.encode('utf-8'), payloads[hero_name])
        self.assertIn(b'unknown-layout-order-data!', payloads[hero_name])
        self.assertEqual(payloads['res/icon.png'], overlay_file.read_bytes())
        self.assertEqual(payloads['extra/dialogue.json'], text_file.read_bytes())
        self.assertNotIn('save/private.json', payloads)
        self.assertNotIn('PinHao-assist-session.json', payloads)
        self.assertEqual(payloads['img/save/template.bin'], b'authored static resource')
        self.assertEqual(payloads['cache/story.bin'], b'authored static cache')
        for name, value, _ in original_entries:
            if name not in (hero_name, 'res/icon.png', 'extra/dialogue.json', 'save/private.json', 'PinHao-assist-session.json'):
                self.assertEqual(payloads[name], value)
        self.assertEqual(original_files, {path.name: path.read_bytes() for path in self.game.iterdir()})
        bad_overlay = {**args, 'outputDir': str(self.root / 'wrong-image-output'),
                       'assetOverlayFiles': [{**args['assetOverlayFiles'][0], 'sourceHash': '0' * 64}]}
        with self.assertRaises(worker.WorkerError):
            adapter.assemble(bad_overlay, worker)
        protected = next(unit for unit in manifest['units'].values() if unit['source'].startswith('Welcome'))
        self.assertEqual(len(protected['tokens']), 2)
        # Engine formatting and interpolation remain protected during text delivery.
        name, sheet = next((name, sheet) for name, sheet in sheets.items() if any(unit['id'] == protected['id'] for unit in sheet['units']))
        next(unit for unit in sheet['units'] if unit['id'] == protected['id'])['translation'] = 'Welcome!'
        worker.json_write(work / 'editable' / name, sheet)
        with self.assertRaises(ValueError):
            worker.native.validate(work, work / 'editable')

    def test_sgb_native_game_pipeline(self):
        self.run_native(adapter.ENGINES[0])

    def test_bakin_native_game_pipeline(self):
        self.run_native(adapter.ENGINES[1])

    def check_partial_edition(self, engine, suffix):
        archive_name, entries = self.make_game(engine)
        game_pack = self.game / archive_name
        layout, _ = adapter.read_archive(game_pack.read_bytes(), engine)
        good = 'map/Ferry' + suffix
        bad = 'map/Island' + suffix

        def episode(message):
            return resource(2, '55555555-5555-5555-5555-555555555555', 'FerryScene',
                            struct.pack('<II', 1, 0) + string(message))

        # One edition has a truncated catalog frame. The other is framed correctly
        # but its native message command is missing its operand.
        invalid = (episode('Lost chapter')[:30] if engine == adapter.ENGINES[0] else
                   resource(2, '66666666-6666-6666-6666-666666666666', 'Island', struct.pack('<II', 1, 0)))
        rows = entries + [(bad, invalid, None), (good, episode('The ferry is ready.'), None)]
        game_pack.write_bytes(adapter.write_archive(layout, rows, engine))
        original = game_pack.read_bytes()
        work, built, output = (self.root / name for name in ('work', 'built', 'output'))
        report = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})
        unit = next(row for row in report['units'] if row['source'] == 'The ferry is ready.')
        gaps = [item['file'] for item in report['reviewItems'] if item['kind'] == 'native_catalog_unreadable']
        self.assertEqual(gaps, [bad])
        self.assertEqual(worker.native.read(work / 'review-required.json'), report['reviewItems'])
        worker.roundtrip({'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                      'translations': [{'id': unit['id'], 'translation': '渡船已到。'}]})
        worker.assemble({'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(output)})
        _, delivered = adapter.read_archive((output / archive_name).read_bytes(), engine)
        self.assertEqual({key: raw for key, raw, _ in delivered},
                         {key: episode('渡船已到。') if key == good else raw for key, raw, _ in rows})
        self.assertEqual(game_pack.read_bytes(), original)

    def test_sgb_unreadable_chapter_keeps_other_native_dialogue(self):
        self.check_partial_edition(adapter.ENGINES[0], '.sgr')

    def test_bakin_unreadable_chapter_keeps_other_native_dialogue(self):
        self.check_partial_edition(adapter.ENGINES[1], '.rbr')

    def test_only_sealed_unreadable_json_chapters_accept_qualified_overlays(self):
        engine = adapter.ENGINES[1]
        archive_name, entries = self.make_game(engine)
        pack = self.game / archive_name
        layout, _ = adapter.read_archive(pack.read_bytes(), engine)
        original = b'{"panel":{"label":"The island."},"next":3}'
        translated = '{"panel":{"label":"岛上。"},"next":3}'.encode()
        chapter, binary, other_engine = 'map/Island.rbr', 'map/Missing.rbr', 'map/Island.sgr'
        entries += [(chapter, original, None), (binary, b'YUKAR\x06\xff', None), (other_engine, original, None)]
        pack.write_bytes(adapter.write_archive(layout, entries, engine))
        original_pack = pack.read_bytes()
        work, built = self.root / 'work', self.root / 'built'
        worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})

        def assemble(case, name, data=translated, baseline=original):
            overlay = self.root / 'edits' / name
            overlay.parent.mkdir(parents=True, exist_ok=True)
            overlay.write_bytes(data)
            out = self.root / case
            worker.assemble({'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built),
                             'outputDir': str(out), 'adapterOverlayDir': str(self.root / 'edits'),
                             'adapterOverlayFiles': [{'file': name, 'sha256': worker.digest_file(overlay),
                                                     'sourceHash': hashlib.sha256(baseline).hexdigest()}]})
            return out

        output = assemble('good', chapter)
        _, delivered = adapter.read_archive((output / archive_name).read_bytes(), engine)
        self.assertEqual({n: data for n, data, _ in delivered},
                         {n: translated if n == chapter else data for n, data, _ in entries})
        for case, args in {
                'other-engine': (other_engine,), 'unregistered': ('map/Unused.rbr',),
                'native-binary': (binary, translated, b'YUKAR\x06\xff'), 'stale-original': (chapter, translated, b'old'),
                'bad-json': (chapter, b'NOT JSON'), 'changed-id': (chapter, translated.replace(b':3', b':4')),
                'duplicate-key': (chapter, b'{"panel":{},"panel":{"label":"Island"},"next":3}'),
        }.items():
            with self.subTest(case=case), self.assertRaises(worker.WorkerError) as caught:
                assemble(case, *args)
            self.assertEqual(caught.exception.code, 'ADAPTER_OVERLAY')
        self.assertEqual(pack.read_bytes(), original_pack)

    def test_authored_layout_uses_lossless_loader_and_preserves_geometry(self):
        self.make_game(adapter.ENGINES[1])
        work, built = self.root / 'work', self.root / 'built'
        extracted = adapter.extract(self.game, work, adapter.probe(self.game), worker, {})
        row = next(unit for unit in extracted['units'] if unit['source'] == 'Choose a path.')
        manifest, sheets = worker.native.load_work(work)
        for name, sheet in sheets.items():
            for unit in sheet['units']:
                if unit['id'] == row['id']:
                    unit['translation'] = '\u9009\u62e9\u9053\u8def'
            worker.json_write(work / 'editable' / name, sheet)
        adapter.build(work, work / 'editable', built, worker)
        raw = (built / 'Layout.rbr').read_bytes()
        layout_length = struct.unpack_from('<I', raw, 17)[0]
        record = raw[23:23 + layout_length]
        self.assertIn('\u9009\u62e9\u9053\u8def'.encode('utf-8'), record)
        self.assertEqual(struct.unpack_from('<f', record, len(record) - 4)[0], 420.0)
        self.assertIn(b'unknown-layout-order-data!', raw)

    def test_catalog_process_discovers_formats_beside_its_native_codec(self):
        original = subprocess.run
        with mock.patch.object(adapter.subprocess, 'run', wraps=original) as run:
            self.assertEqual(adapter.catalog_job(self.root / 'tools', self.game / 'common.dll', []), [])
        calls = [call for call in run.call_args_list if Path(call.args[0][0]).name.startswith('YukarResources-')]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].kwargs['cwd'], self.game)

    def test_nonroundtrippable_record_is_preserved_and_excluded_not_whole_resource(self):
        archive_name, entries = self.make_game(adapter.ENGINES[1])
        layout, _ = adapter.read_archive((self.game / archive_name).read_bytes(), adapter.ENGINES[1])
        unsafe_id = '66666666-6666-6666-6666-666666666666'
        unsafe = resource(1, unsafe_id, 'Unreadable legacy name',
                          string('Legacy record display.') + struct.pack('<I', 99) + b'UNMODELED-RECORD-DATA')
        entries = [(name, raw + unsafe[17:] if name == 'Hero.rbr' else raw, info) for name, raw, info in entries]
        (self.game / archive_name).write_bytes(adapter.write_archive(layout, entries, adapter.ENGINES[1]))
        originals = {name: raw for name, raw, _ in entries}
        work = self.root / 'work'
        result = adapter.extract(self.game, work, adapter.probe(self.game), worker, {})
        pending = result['reviewItems']
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]['object'], unsafe_id)
        self.assertEqual(pending[0]['file'], 'Hero.rbr')
        self.assertEqual(pending[0]['category'], 'extraction-failure')
        self.assertEqual(pending[0]['candidateCount'], 2)
        self.assertTrue(pending[0]['originalPreserved'])
        self.assertIn('no-change serialization differs', pending[0]['detail'])
        self.assertTrue(any(row['source'] == 'Guide' for row in result['units']))
        self.assertFalse(any('Legacy' in row['source'] or 'legacy' in row['source'] for row in result['units']))
        unchanged = self.root / 'unchanged'
        adapter.build(work, work / 'editable', unchanged, worker)
        self.assertEqual((unchanged / 'Hero.rbr').read_bytes(), originals['Hero.rbr'])
        _, sheets = worker.native.load_work(work)
        for name, sheet in sheets.items():
            for unit in sheet['units']:
                if unit['source'] == 'Guide':
                    unit['translation'] = '\u5411\u5bfc'
            worker.json_write(work / 'editable' / name, sheet)
        translated = self.root / 'translated'
        adapter.build(work, work / 'editable', translated, worker)
        raw = (translated / 'Hero.rbr').read_bytes()
        self.assertIn('\u5411\u5bfc'.encode('utf-8'), raw)
        unsafe_length = struct.unpack_from('<I', unsafe, 17)[0]
        self.assertIn(unsafe[23:23 + unsafe_length], raw)
        metadata = worker.native.read(work / 'technical/product-source.json')
        with self.assertRaisesRegex(ValueError, 'Unknown native display binding'):
            adapter.catalog_job(Path(metadata['cache']), Path(metadata['nativeSource']) / metadata['assembly'],
                                [{'name': 'Hero.rbr', 'file': str(Path(metadata['nativeSource']) / 'Hero.rbr'),
                                  'output': str(self.root / 'invalid.rbr'),
                                  'updates': {unsafe_id + '/name': 'Must not be written'}}])

    def test_bakin_loose_fonts_keep_native_paths(self):
        archive_name, entries = self.make_game(adapter.ENGINES[1])
        data = self.game / 'data'
        data.mkdir()
        (self.game / 'common.dll').replace(data / 'common.dll')
        for name, value, _ in entries:
            target = data / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(value)
        (self.game / archive_name).unlink()
        font = self.root / 'chosen.ttf'
        font.write_bytes(display_font('Chosen Sans'))
        old_font = data / 'res/font/font.ttf'
        old_font.parent.mkdir(parents=True)
        old_font.write_bytes(display_font())
        work, built, output = self.root / 'work', self.root / 'built', self.root / 'output'
        adapter.extract(self.game, work, adapter.probe(self.game), worker, {})
        adapter.build(work, work / 'editable', built, worker)
        result = adapter.assemble({'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built),
                                  'outputDir': str(output), 'fontPath': str(font)}, worker)
        self.assertEqual(result['font']['files'], ['data/res/font/font.ttf'])
        self.assertEqual((output / 'data/res/font/font.ttf').read_bytes(), font.read_bytes())
        self.assertFalse((output / 'font.ttf').exists())
        self.assertEqual(old_font.read_bytes(), display_font())

    def prepare_font_game(self, engine, slots, *, binding='', family='', header=None, gap=b''):
        # This edition's native GameSettings has explicit string font fields. Its
        # codec, member references and GUIDs are generated under the test directory.
        source = (Path(__file__).parent / 'fixtures' / 'YukarCatalogFixture.cs').read_text('utf-8')
        source = source.replace('public Glossary glossary',
                                'public string FontPath, FontFamily; public string FontFile = "Default.ttf"; public Glossary glossary')
        source = source.replace('glossary.battle_attack = reader.ReadString();',
                                'glossary.battle_attack = reader.ReadString(); FontPath = reader.ReadString(); FontFamily = reader.ReadString();')
        source = source.replace('writer.Write(glossary.battle_attack);',
                                'writer.Write(glossary.battle_attack); writer.Write(FontPath); writer.Write(FontFamily);')
        codec = self.root / 'FontCatalog.cs'
        codec.write_text(source, 'utf-8')
        self.compile_codec(codec)
        archive_name, entries = self.make_game(engine)
        pack = self.game / archive_name
        layout, _ = adapter.read_archive(pack.read_bytes(), engine)
        if header:
            layout = {'kind': header, 'header': b'YUKARPKG' if header == 'YUKARPKG' else b'SGBDAT\0\x01'}
        name = entries[0][0]
        settings = resource(3, '11111111-1111-1111-1111-111111111111', 'Fixture',
                            string('{0} attacks!') + string(binding) + string(family))
        entries[0] = (name, settings, None)
        for section, name, data in slots:
            if section == 'loose':
                path = self.game / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            else:
                entries.append((name, data, None))
                if engine == adapter.ENGINES[1] and section == 'zip':
                    layout['zipped'].append(name)
        raw = bytearray(adapter.write_archive(layout, entries, engine))
        if gap:
            # A multiple of 16 preserves the original offset-keyed table names.
            self.assertEqual(len(gap) % 16, 0)
            table = struct.unpack_from('<Q', raw, 8)[0] + 16
            raw[table:table] = gap
            struct.pack_into('<Q', raw, 8, table + len(gap) - 16)
        pack.write_bytes(raw)
        work, built, out = (self.root / name for name in ('work', 'built', 'output'))
        worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})
        return pack, {'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(out)}

    def check_bound_font(self, engine, section, name, **options):
        otf = name.lower().endswith('.otf')
        original = display_font(otf=otf)
        chosen = self.root / ('chosen.otf' if otf else 'chosen.ttf')
        chosen.write_bytes(display_font('Selected Sans', otf=otf))
        pack, args = self.prepare_font_game(engine, [(section, name, original)], binding=name, **options)
        before = pack.read_bytes()
        layout, entries = adapter.read_archive(before, engine)
        report = worker.assemble({**args, 'fontPath': str(chosen)})
        self.assertEqual(report['font']['files'], [name])
        self.assertEqual(len(report['fontSlots']), 1)
        slot = report['fontSlots'][0]
        self.assertEqual((slot['file'], slot['section'], slot['sha256']), (name, section, hashlib.sha256(original).hexdigest()))
        self.assertEqual(slot['archive'], None if section == 'loose' else pack.name)
        self.assertEqual(slot['member'], None if section == 'loose' else name)
        self.assertEqual([(ref['item'], ref['field'], ref['kind'], ref['value']) for ref in slot['bindings']],
                         [('11111111-1111-1111-1111-111111111111', 'FontPath', 'path', name)])
        self.assertEqual(report['fontBindings'], slot['bindings'])
        output = Path(args['outputDir'])
        delivered = (output / pack.name).read_bytes()
        if section == 'loose':
            self.assertEqual(delivered, before)
            self.assertEqual((output / name).read_bytes(), chosen.read_bytes())
            self.assertEqual((self.game / name).read_bytes(), original)
        actual_layout, actual = adapter.read_archive(delivered, engine)
        self.assertEqual(actual_layout, layout)
        self.assertEqual([(key, raw) for key, raw, _ in actual],
                         [(key, chosen.read_bytes() if key == name and section != 'loose' else raw) for key, raw, _ in entries])
        if gap := options.get('gap'):
            table = struct.unpack_from('<Q', delivered, 8)[0] + 16
            self.assertEqual(delivered[table - len(gap):table], gap)
        self.assertEqual(worker.digest_file(pack), hashlib.sha256(before).hexdigest())

    def test_yukarpkg_bound_otf(self):
        self.check_bound_font(adapter.ENGINES[0], 'zip', 'ui/fonts/MainUI.otf', header='YUKARPKG')

    def test_sgbdat_bound_ttf(self):
        self.check_bound_font(adapter.ENGINES[0], 'zip', 'Assets/DialogueFont.TTF', header='SGBDAT')

    def test_bakin_font_in_zip_preserves_resource_order_and_gap(self):
        self.check_bound_font(adapter.ENGINES[1], 'zip', 'Font/MainUI.otf', gap=bytes(range(240, 256)))

    def test_bakin_font_in_resource_table_preserves_zip_and_gap(self):
        self.check_bound_font(adapter.ENGINES[1], 'resource-table', 'Gui/DialogueFont.TTF', gap=bytes(range(16)))

    def test_packed_game_uses_bound_companion(self):
        self.check_bound_font(adapter.ENGINES[0], 'loose', 'Gui/DialogueFont.TTF')

    def test_private_directory_alone_triggers_repack_and_keeps_public_directory_bytes(self):
        engine = adapter.ENGINES[0]
        pack_name, entries = self.make_game(engine)
        pack = self.game / pack_name
        layout, _ = adapter.read_archive(pack.read_bytes(), engine)
        entries.extend([('save/profile/', b'private-marker', None), ('ui/panels/', b'opaque-directory', None)])
        original = adapter.write_archive(layout, entries, engine)
        pack.write_bytes(original)
        work, built, out = (self.root / part for part in ('work', 'built', 'out'))
        worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})
        worker.assemble({'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(out)})
        result, files = adapter.read_archive((out / pack_name).read_bytes(), engine)
        self.assertEqual(list(result['zipDirectories']), ['ui/panels/'])
        self.assertEqual(result['zipDirectories']['ui/panels/'][1], b'opaque-directory')
        self.assertEqual([(name, data) for name, data, _ in files], [(n, d) for n, d, _ in entries[:-2]])
        self.assertEqual(pack.read_bytes(), original)

    def check_preserved_fonts(self, slots, **options):
        pack, args = self.prepare_font_game(adapter.ENGINES[1], [(s, n, raw) for s, n, raw, _ in slots], **options)
        original = pack.read_bytes()
        chosen = self.root / 'chosen.ttf'
        chosen.write_bytes(display_font('Chosen Sans'))
        report = worker.assemble({**args, 'fontPath': str(chosen)})
        self.assertNotIn('font', report)
        self.assertEqual(len(report['fontSlots']), len(slots))
        actual = {(row['section'], row['file']): row for row in report['fontSlots']}
        output = Path(args['outputDir'])
        for section, name, raw, reason in slots:
            row = actual[section, name]
            self.assertEqual((row['reason'], row['status'], row['sha256']),
                             (reason, 'preserved', hashlib.sha256(raw).hexdigest()))
            self.assertTrue(any(name in warning and reason in warning for warning in report['warnings']))
            if section == 'loose':
                self.assertEqual((output / name).read_bytes(), raw)
                self.assertEqual((self.game / name).read_bytes(), raw)
        self.assertEqual((output / pack.name).read_bytes(), original)
        self.assertEqual(pack.read_bytes(), original)

    def test_ambiguous_same_name_across_package_and_companion(self):
        self.check_preserved_fonts([
            ('zip', 'Gui/Dialogue.TTF', display_font('Archive Sans'), 'ambiguous-name'),
            ('loose', 'Skins/dialogue.ttf', display_font('Companion Sans'), 'ambiguous-name'),
        ], binding='Gui/Dialogue.TTF')

    def test_multiple_unbound_candidates_and_invalid_fonts_are_audited(self):
        self.check_preserved_fonts([
            ('zip', 'res/font.ttf', display_font(), 'ambiguous-display-slot'),
            ('loose', 'Book.TTF', display_font('Page Sans'), 'ambiguous-display-slot'),
            ('resource-table', 'ui/Shapes.ttf', display_font(icon=True), 'unproven-text-glyphs'),
            ('zip', 'ui/Panel.ttf', display_font(single_symbol=True), 'unproven-text-glyphs'),
            ('resource-table', 'ui/Icons.otf', display_font(otf=True), 'icon-or-symbol-font'),
            ('resource-table', 'ui/fake.otf', b'YUKAR\0not an outline', 'invalid-font'),
            ('zip', 'ui/no-outlines.ttf', display_font().replace(b'loca', b'junk', 1), 'invalid-font'),
            ('zip', 'ui/Collection.TtC', collection(display_font()), 'collection-face-unverified'),
            ('zip', 'ui/Truncated.TTC', b'ttcf\x00\x01\x00\x00' + struct.pack('>II', 1, 4096),
             'invalid-collection-header'),
            ('zip', 'ui/BrokenFace.ttc', collection(display_font().replace(b'loca', b'junk', 1)),
             'invalid-collection-header'),
        ])

    def test_family_only_reference_does_not_override_legacy_font(self):
        self.check_preserved_fonts([('resource-table', 'font.ttf', display_font(), 'family-only-reference')],
                                   family='Fixture Sans')

    def test_path_with_an_independent_family_dependency_is_protected(self):
        self.check_preserved_fonts([('zip', 'Book.ttf', display_font(), 'family-binding-may-break')],
                                   binding='Book.ttf', family='Fixture Sans')

    def test_unresolved_catalog_path_cannot_bind_by_basename(self):
        self.check_preserved_fonts([('zip', 'textures/Book.ttf', display_font(), 'unbound-display-slot')],
                                   binding='gui/Book.ttf')

    def test_verified_path_requires_compatible_outlines(self):
        self.check_preserved_fonts([('zip', 'Font.otf', display_font(otf=True), 'incompatible-outline-format')],
                                   binding='Font.otf')

    def test_changed_companion_and_stale_archive_slot_digest_refuse_replacement(self):
        name = 'Text/Book.ttf'
        pack, args = self.prepare_font_game(adapter.ENGINES[0], [('zip', name, display_font()),
                                                      ('loose', 'Map.TTF', display_font('Map Sans'))], binding=name)
        original = pack.read_bytes()
        chosen = self.root / 'chosen.ttf'
        chosen.write_bytes(display_font('Chosen Sans'))
        loose = self.game / 'Map.TTF'
        loose.write_bytes(display_font('Changed Sans'))
        with self.assertRaises(worker.WorkerError) as changed:
            worker.assemble({**args, 'fontPath': str(chosen)})
        self.assertEqual(changed.exception.code, 'SOURCE_CHANGED')
        loose.write_bytes(display_font('Map Sans'))
        manifest = Path(args['workspaceDir']) / 'technical/product-source.json'
        metadata = worker.native.read(manifest)
        next(slot for slot in metadata['fontSlots'] if slot['archive'])['sha256'] = '0' * 64
        worker.json_write(manifest, metadata)
        with self.assertRaises(worker.WorkerError) as stale:
            worker.assemble({**args, 'outputDir': str(self.root / 'stale'), 'fontPath': str(chosen)})
        self.assertEqual(stale.exception.code, 'SOURCE_CHANGED')
        self.assertEqual(pack.read_bytes(), original)

    def test_bad_repack_is_rejected_even_with_all_expected_filenames(self):
        name = 'Gui/Book.ttf'
        pack, args = self.prepare_font_game(adapter.ENGINES[1], [('zip', name, display_font())],
                                            binding=name, gap=bytes(range(16)))
        original = pack.read_bytes()
        chosen = self.root / 'chosen.ttf'
        chosen.write_bytes(display_font('Chosen Sans'))
        writer = adapter.write_archive
        for defect in ('order', 'section', 'payload', 'gap'):
            def damaged(layout, entries, engine):
                rows = list(entries)
                if defect == 'order':
                    rows[0], rows[1] = rows[1], rows[0]
                elif defect == 'section':
                    layout = {**layout, 'zipped': layout['zipped'][:-1]}
                elif defect == 'gap':
                    layout = {**layout, 'gap': bytes(16)}
                else:
                    key, payload, info = rows[0]
                    rows[0] = (key, payload[:-1] + bytes((payload[-1] ^ 1,)), info)
                return writer(layout, rows, engine)

            with self.subTest(defect=defect), mock.patch.object(adapter, 'write_archive', side_effect=damaged):
                with self.assertRaises(worker.WorkerError) as failed:
                    worker.assemble({**args, 'fontPath': str(chosen), 'outputDir': str(self.root / defect)})
                self.assertEqual(failed.exception.code, 'NATIVE_READBACK')
                self.assertEqual((self.root / defect / pack.name).read_bytes(), original)
        self.assertEqual(pack.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
