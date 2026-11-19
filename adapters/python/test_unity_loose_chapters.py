import codecs
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import worker
import unity_loose_chapters as chapters
import unity_native


class LooseChapterTests(unittest.TestCase):
    def test_preserve_the_file_readers_encoding_and_physical_row_boundaries(self):
        original = 'title\tid\r\n"One, two."\tA\r三つ。\tB\nLast\tC'
        entries = list(chapters.display_cells(original, '\t', 0, 1))
        self.assertEqual([e['source'] for e in entries], ['"One, two."', '三つ。', 'Last'])
        for encoding, marker in [('utf-8', b''), ('utf-8', codecs.BOM_UTF8),
                                 ('utf-16-le', codecs.BOM_UTF16_LE), ('utf-16-be', codecs.BOM_UTF16_BE),
                                 ('utf-32-le', codecs.BOM_UTF32_LE), ('utf-32-be', codecs.BOM_UTF32_BE)]:
            with self.subTest(encoding=encoding, marker=marker):
                raw = marker + original.encode(encoding)
                record = {'carrier': 'live.tsv', 'binding': {'delimiter': '\t', 'encoding': encoding, 'bom': marker.hex()}}
                translated = '「一、二。」'
                expected = original.replace('"One, two."', translated)
                self.assertEqual(chapters.write_table(raw, record, [(entries[0], translated)]),
                                 marker + expected.encode(encoding))
                for invalid in ['A\tB', 'A\rB', 'A\nB']:
                    with self.assertRaisesRegex(ValueError, 'live.tsv 第 2 行'):
                        chapters.write_table(raw, record, [(entries[0], invalid)])

    def test_worker_preserves_snapshot_and_names_conflicting_readers_without_base_assets(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            game, work, built = (home / name for name in ('game', 'work', 'built'))
            assembly_rel = 'Ferry_Data/Managed/Reader.dll'
            assembly = game / assembly_rel
            assembly.parent.mkdir(parents=True)
            assembly.write_bytes(b'fixture for the post-inspection binding')
            (game / 'UnityPlayer.dll').write_bytes(b'fixture')
            (game / 'Ferry.exe').write_bytes(b'fixture')
            active = 'Ferry_Data/StreamingAssets/Live/scene.tsv'
            (game / active).parent.mkdir(parents=True)
            raw = b'boarding\tFerry ready.\tharbour\r\nharbour\tBell heard.\tend'
            (game / active).write_bytes(raw)
            reader = {'relativePath': 'Live/scene.tsv', 'dataRoot': 'Ferry_Data', 'assemblyFile': assembly_rel,
                      'assemblySha256': worker.digest_file(assembly), 'method': 'Board', 'displayQualified': True,
                      'delimiter': '\t', 'column': 1, 'firstRow': 0}
            def extract(target, readers):
                with patch.object(unity_native.unity_textasset_consumers, 'discover',
                                  return_value={'contracts': [], 'streamingTables': readers}):
                    return worker.extract({'gameDir': str(game), 'workspaceDir': str(target), 'allowEmpty': True})
            held = extract(home / 'check', [reader, {**reader, 'method': 'Route', 'displayQualified': False}])
            self.assertEqual(held['units'], [])
            issue, = [item for item in held['reviewItems'] if item['kind'] == 'unity_streaming_table_requires_review']
            self.assertEqual((issue['file'], issue['assemblyFile'], issue['method']), (active, assembly_rel, 'Route'))
            extracted = extract(work, [reader, {**reader, 'method': 'Replay'}])
            self.assertEqual([u['source'] for u in extracted['units']], ['Ferry ready.', 'Bell heard.'])
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': [
                {'id': extracted['units'][1]['id'], 'translation': '听见钟声。'}]})
            args = {'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built)}
            worker.assemble({**args, 'outputDir': str(home / 'product')})
            self.assertEqual((home / 'product' / active).read_bytes(), raw.replace(b'Bell heard.', '听见钟声。'.encode()))
            self.assertEqual((game / active).read_bytes(), raw)
            (game / active).write_bytes(raw + b'\r\n')
            with self.assertRaises(worker.WorkerError) as caught:
                worker.assemble({**args, 'outputDir': str(home / 'changed')})
            self.assertEqual(caught.exception.code, 'SOURCE_CHANGED')
