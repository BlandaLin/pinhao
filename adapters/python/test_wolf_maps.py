"""Exercise WOLF chapter maps with the same names using the pinned native codec."""
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import unittest

import worker
import wolf_native


def integer(value):
    return struct.pack('<I', value)


def string(value):
    raw = value.encode('utf-8') + b'\0'
    return integer(len(raw)) + raw


def sample_map(message):
    # One 1x1 map with one event page and a Show Message (101) command.
    header = bytes(10) + b'WOLFM\0U\0\0\0'
    map_info = integer(100) + b'\0' + string('') + struct.pack('<4I', 0, 1, 1, 1)
    event = b'\x6f\x39\x30\0\0' + integer(0) + string('Landmark') + struct.pack('<4I', 0, 0, 1, 0)
    page = b'\x79' + integer(0) + string('') + bytes(4 + 37 + 4 + 2) + integer(0) + integer(1)
    command = b'\x01' + integer(101) + b'\0\x01' + string(message) + b'\0'
    return header + map_info + bytes(12) + event + page + command + bytes(7) + b'\x7a\x70\x66'


def make_game(game):
    basic = game / 'Data/BasicData'
    basic.mkdir(parents=True)
    header = b'\0W\0\0OL\0FMU'
    settings = integer(0) + integer(9) + string('Test') + string('0000-0000') + integer(0)
    settings += string('Test Font') + string('') * 4 + string('Chapter menu')
    size = len(header) - 1 + len(settings) + 20
    (basic / 'Game.dat').write_bytes(header + settings + struct.pack('<5I', size, 0, 0, 0, 0))
    (basic / 'CommonEvent.dat').write_bytes(b'\0W\0\0OLUFC\0\x8f' + integer(0) + b'\x8f')
    for chapter, message in [('Harbor', 'The ferry is ready.'), ('Tower', 'The lamp is lit.')]:
        path = game / 'Data/MapData' / chapter / 'Arrival.mps'
        path.parent.mkdir(parents=True)
        path.write_bytes(sample_map(message))
    (game / 'Game.exe').write_bytes(b'neutral launcher marker')


@unittest.skipUnless(wolf_native.executable(worker.ROOT), 'fixed WolfTL codec is not configured')
class WolfChapterTests(unittest.TestCase):
    @unittest.skipUnless(wolf_native.archive_executable(worker.ROOT), 'fixed UberWolf codec is not configured')
    def test_packed_chapter_and_loose_override_both_reach_the_workbench(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, game, work = (root / name for name in ('authored', 'released', 'work'))
            make_game(source)
            packer = wolf_native.archive_executable(worker.ROOT)
            subprocess.run([packer.name, '--pack', '4', str(source / 'Game.exe')], executable=str(packer),
                           cwd=source, capture_output=True, check=True, timeout=60)
            harbor = game / 'Data/MapData/Harbor/Arrival.mps'
            harbor.parent.mkdir(parents=True)
            harbor.write_bytes(sample_map('Last ferry tonight.'))
            for name in ('Data/MapData.wolf', 'Data/BasicData.wolf', 'Game.exe'):
                shutil.copyfile(source / name, game / name)
            report = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            self.assertEqual({row['source'] for row in report['units']},
                             {'Last ferry tonight.', 'The lamp is lit.', 'Chapter menu'})

    def test_unreadable_chapter_remains_a_named_gap_without_blocking_good_maps(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            game, work, built = (root / name for name in ('game', 'work', 'built'))
            make_game(game)
            unsupported = 'Data/MapData/Other.mps'
            (game / unsupported).write_bytes(bytes(100))
            report = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            self.assertEqual(len(report['units']), 3)
            self.assertIn(unsupported, [item['file'] for item in report['reviewItems'] if item['kind'] == 'wolf_map_unreadable'])
            worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': []})
            self.assertEqual((built / unsupported).read_bytes(), (game / unsupported).read_bytes())

    def test_same_named_maps_keep_independent_dialogue_in_the_delivered_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            game, work, built, output = [root / name for name in ('game', 'work', 'built', 'output')]
            make_game(game)
            snapshot = {path.relative_to(game): path.read_bytes() for path in game.rglob('*') if path.is_file()}
            report = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            rows = {row['source']: row for row in report['units']}
            self.assertEqual(set(rows), {'Chapter menu', 'The ferry is ready.', 'The lamp is lit.'})
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['nativeSemanticRoundtrip'])
            changes = {'The ferry is ready.': '渡船已到。', 'The lamp is lit.': '塔灯亮了。'}
            worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                          'translations': [{'id': rows[key]['id'], 'translation': value} for key, value in changes.items()]})
            worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(output)})
            for chapter, message in zip(('Harbor', 'Tower'), changes):
                path = Path('Data/MapData') / chapter / 'Arrival.mps'
                self.assertEqual((output / path).read_bytes(), sample_map(changes[message]))
                self.assertEqual((game / path).read_bytes(), snapshot[path])


if __name__ == '__main__':
    unittest.main()
