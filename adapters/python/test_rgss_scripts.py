"""Supplemental native script container invariants; real games are audited separately."""
import hashlib
from pathlib import Path
import tempfile
import unittest
import zlib

import worker
from ruby_marshal import Reader
from test_rgss_display import LABELS, WINDOW
from test_rpgmaker import archive_v1, archive_v3
from test_worker import font_fixture, ruby_game, ruby_value, snapshot


def script_slots(label):
    return b'\x04\x08' + ruby_value([[1, 'Labels', zlib.compress(LABELS.replace('Buy goods', label).encode())],
                                     [2, 'Main', zlib.compress(WINDOW.encode())]])


class RgssScriptTests(unittest.TestCase):
    def test_cp932_script_roundtrip_and_untouched_alias_bytes(self):
        raw = LABELS.encode('ascii') + b'# \xfb\xfc\n'
        original = raw.decode('cp932')
        start = original.index('Buy goods')
        rewrite = lambda text: worker.rgss_scripts.patch_literals(original, raw, 'cp932', [(start, start + 9, text)])
        self.assertEqual(rewrite('中文'), raw.replace(b'Buy goods', '中文'.encode('cp932')))
        with self.assertRaisesRegex(UnicodeError, 'cp932 U\\+301C'):
            rewrite('\u301c')

    def test_startup_config_and_archive_ownership_through_product(self):
        for engine, ext, archive, pack in (('XP', 'rxdata', 'Game.rgssad', archive_v1),
                                          ('VX', 'rvdata', 'Game.rgss2a', archive_v1),
                                          ('VX Ace', 'rvdata2', 'Game.rgss3a', archive_v3)):
            for packed in (False, True):
                with self.subTest(engine=engine, packed=packed), tempfile.TemporaryDirectory() as temp:
                    root = Path(temp)
                    game = ruby_game(root / 'game', engine)
                    active = f'Data/Harbor.{ext}' if packed else f'Chapters/Harbor.{ext}'
                    old = f'Data/Scripts.{ext}'
                    (game / old).write_bytes(script_slots('Unused draft'))
                    (game / 'Chapters').mkdir()
                    (game / active).write_bytes(script_slots('Board the ferry'))
                    ini = game / 'Game.ini'
                    ini.write_text('[other]\nScripts=wrong\n[Game]\nScripts="' + active.replace('/', '\\') + '"\n',
                                   encoding='utf-16' if packed else 'utf-8-sig')
                    if packed:
                        resources = [(p.relative_to(game).as_posix(), p.read_bytes()) for p in (game / 'Data').iterdir()]
                        pack(game / archive, resources)
                        (game / active).write_bytes(script_slots('Loose draft'))
                    before = snapshot(game)
                    work, built, product = root / 'work', root / 'built', root / 'product'
                    result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
                    targets = [r for r in result['units'] if r['kind'] == 'script_display']
                    self.assertEqual([(r['file'], r['source']) for r in targets], [(active, 'Board the ferry')])
                    self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
                    worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                                  'translations': [{'legacyId': targets[0]['id'], 'translation': '登上渡船'}]})
                    args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                            'outputDir': str(product), 'share': False, 'rgssArchiveMode': 'loose'}
                    worker.assemble(args)
                    slots = Reader((product / active).read_bytes()).root
                    self.assertIn('登上渡船'.encode(), zlib.decompress(slots[0][2].raw))
                    self.assertEqual(zlib.decompress(slots[1][2].raw), WINDOW.encode())
                    self.assertEqual((product / old).read_bytes(), before[old])
                    self.assertEqual((product / 'Game.ini').read_bytes(), before['Game.ini'])
                    self.assertEqual(snapshot(game), before)
                    if packed and engine == 'VX Ace':
                        font = root / 'fixture.ttf'
                        font_fixture(font)
                        font_product = root / 'font-product'
                        worker.assemble({**args, 'fontPath': str(font), 'outputDir': str(font_product)})
                        main = Reader((font_product / active).read_bytes()).root[-1]
                        self.assertIn(b'PinHaoLocalization.rb', zlib.decompress(main[2].raw))
                        self.assertEqual((font_product / old).read_bytes(), before[old])
                    ini.write_text(f'[Game]\nScripts={old}\n', encoding='ascii')
                    with self.assertRaisesRegex(worker.WorkerError, 'Game.ini'):
                        worker.assemble({**args, 'outputDir': str(root / 'stale')})

    def test_missing_or_ambiguous_config_keeps_maps_and_does_not_offer_the_draft(self):
        for declaration in ('Scripts=Missing.rxdata', 'Scripts=../Outside.rxdata',
                            'Scripts=Missing.rxdata\nScripts=Data/Scripts.rxdata'):
            with self.subTest(declaration=declaration), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                game = ruby_game(root / 'game', 'XP')
                (game / 'Game.ini').write_text('[Game]\n' + declaration, encoding='ascii')
                (game / 'Data/Scripts.rxdata').write_bytes(script_slots('Unused draft'))
                result = worker.extract({'gameDir': str(game), 'workspaceDir': str(root / 'work')})
                self.assertFalse(any(row['kind'] == 'script_display' for row in result['units']))
                self.assertTrue(any(row['file'] == 'Data/Map001.rxdata' for row in result['units']))
                self.assertTrue(any(item['file'] == 'Game.ini' for item in result['reviewItems']))

    def test_script_only_game_uses_verified_draw_binding(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = root / 'game'
            (game / 'Data').mkdir(parents=True)
            (game / 'Data/System.rxdata').write_bytes(b'\x04\x08' + ruby_value([]))
            (game / 'Game.ini').write_text('[Game]\nScripts=Startup.bin\n', encoding='ascii')
            (game / 'Startup.bin').write_bytes(script_slots('Open the harbor'))
            result = worker.extract({'gameDir': str(game), 'workspaceDir': str(root / 'work')})
            self.assertEqual([row['source'] for row in result['units']], ['Open the harbor'])

    def test_native_views_and_verified_overlay_keep_other_slots_and_original(self):
        for engine, extension in (('VX', 'rvdata'), ('VX Ace', 'rvdata2'), ('XP', 'rxdata')):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                game = ruby_game(root / 'game', engine)
                carrier = game / 'Data' / ('Scripts.' + extension)
                original = b'\x04\x08' + ruby_value([[1, 'Vocab', zlib.compress(b'module Vocab\n  Buy = "Buy goods"\nend\n')],
                                                    [2, 'Main', zlib.compress(b'run_game()\n')]])
                carrier.write_bytes(original)
                work, built, product = root / 'work', root / 'built', root / 'product'
                extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
                metadata = worker.native.read(work / 'technical/product-source.json')
                layout = metadata['rgssScriptSources']
                view = Path(layout['root'])
                self.assertFalse(metadata['packed'])
                self.assertIsNone(metadata['nativeSource'])
                self.assertEqual(extracted['additionalSourceRoots'], [str(view)])
                self.assertFalse((view / 'Data').exists())
                selected = layout['scripts'][0]
                original_view = (view / selected['file']).read_bytes()
                overlay = root / 'overlay'
                target = overlay / selected['file']
                target.parent.mkdir(parents=True)
                changed = original_view.replace(b'Buy goods', '购买物品'.encode('utf-8'))
                target.write_bytes(changed)
                worker.build({'workspaceDir': str(work), 'outputDir': str(built)})
                assembled = worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                    'outputDir': str(product), 'share': False, 'adapterOverlayDir': str(overlay),
                    'adapterOverlayFiles': [{'file': selected['file'], 'sha256': hashlib.sha256(changed).hexdigest(),
                                             'sourceHash': selected['viewSha256']}]})
                rewritten = Reader((product / 'Data' / carrier.name).read_bytes())
                self.assertEqual(zlib.decompress(rewritten.root[0][2].raw), changed)
                self.assertEqual(rewritten.root[1][2].raw, Reader(original).root[1][2].raw)
                self.assertEqual(carrier.read_bytes(), original)
                self.assertEqual((view / selected['file']).read_bytes(), original_view)
                self.assertFalse((product / '__pinhao_rgss__').exists())
                self.assertEqual(assembled['rgssScriptFiles'], 1)

    def test_changed_view_baseline_is_rejected_before_script_write(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = ruby_game(root / 'game', 'VX Ace')
            work, built = root / 'work', root / 'built'
            worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            layout = worker.native.read(work / 'technical/product-source.json')['rgssScriptSources']
            row = layout['scripts'][0]
            original = (Path(layout['root']) / row['file']).read_bytes()
            overlay = root / 'overlay'
            target = overlay / row['file']
            target.parent.mkdir(parents=True)
            target.write_bytes(original)
            (Path(layout['root']) / row['file']).write_bytes(original + b'\n# changed baseline')
            worker.build({'workspaceDir': str(work), 'outputDir': str(built)})
            with self.assertRaisesRegex(worker.WorkerError, 'baseline changed'):
                worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                    'outputDir': str(root / 'product'), 'share': False, 'adapterOverlayDir': str(overlay),
                    'adapterOverlayFiles': [{'file': row['file'], 'sha256': hashlib.sha256(original).hexdigest(),
                                             'sourceHash': row['viewSha256']}]})


if __name__ == '__main__':
    unittest.main()
