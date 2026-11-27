import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import worker
from font_inspection import Font
from test_worker import font_fixture


class FontInspectionTests(unittest.TestCase):
    def test_name_only_font_is_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fake.ttf'
            name = 'Fake'.encode('utf-16-be')
            table = struct.pack('>HHH', 0, 1, 18) + struct.pack('>HHHHHH', 3, 1, 1033, 1, len(name), 0) + name
            path.write_bytes(struct.pack('>IHHHH', 0x10000, 1, 0, 0, 0) + struct.pack('>4sIII', b'name', 0, 28, len(table)) + table)
            with self.assertRaisesRegex(worker.WorkerError, 'complete font'):
                worker.font_family(path)

    def test_required_unicode_is_checked_and_non_bmp_missing_is_reported(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            result = worker.font_coverage({'fontPath': str(path), 'texts': ['中文 A', '\U0001f680']})
            self.assertEqual(result['missing'], ['U+1F680'])
            self.assertEqual(result['covered'], 3)
            self.assertFalse(result['runtimeFallbackVerified'])

    def test_numeric_delta_queries_one_glyph_instead_of_257(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            base = ''.join(map(chr, range(0x100, 0x200)))
            texts = [base] * 4095 + [base + '\U0001f680']
            sha256 = hashlib.sha256(path.read_bytes()).hexdigest()
            request = {'fontPath': str(path), 'expectedSha256': sha256, 'faceIndex': 0}
            queries = []
            contains = Font.contains

            def count(font, code):
                queries.append(code)
                return contains(font, code)

            with patch.object(Font, 'contains', count):
                cold = worker.font_coverage({**request, 'texts': texts})
                self.assertEqual(queries, [*range(0x100, 0x200), 0x1F680])
                cold_points = worker.font_coverage({**request, 'codePoints': queries.copy()})
                self.assertEqual(cold_points, cold)
                queries.clear()
                delta = worker.font_coverage({**request, 'codePoints': [0x1F680]})
                self.assertEqual(queries, [0x1F680])
                self.assertEqual(delta['missing'], cold['missing'])
                self.assertEqual(cold['missing'], ['U+1F680'])
                self.assertEqual(cold['covered'], 256)
                self.assertEqual(cold['required'], 257)

    def test_numeric_points_keep_python_whitespace_and_control_rules(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            codes = [0, 31, 32, 0x7F, 0x85, 0xA0, 0x1680, 0x200A, 0x2028,
                     0x202F, 0x205F, 0x3000, 0xFEFF, 0x1F680, 0x1F680]
            request = {'fontPath': str(path)}
            texts = worker.font_coverage({**request, 'texts': [''.join(map(chr, codes))]})
            points = worker.font_coverage({**request, 'codePoints': codes})
            self.assertEqual(points, texts)
            self.assertEqual(points['required'], 3)
            self.assertEqual(points['covered'], 2)
            self.assertEqual(points['missingPreview'], '\U0001f680')

    def test_worker_serializes_non_bmp_and_lone_surrogate_previews(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            raw = bytearray(path.read_bytes())
            cmap_offset, _ = Font(bytes(raw)).tables[b'cmap']
            struct.pack_into('>I', raw, cmap_offset + 32, 0xD7FF)
            path.write_bytes(raw)
            request = {'fontPath': str(path), 'codePoints': [0x1F680, 0xD800]}
            result = subprocess.run([sys.executable, '-B', worker.__file__, 'fontCoverage'],
                                    input=json.dumps(request).encode(), capture_output=True, timeout=30,
                                    env={**os.environ, 'PYTHONIOENCODING': 'utf-8'})
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(result.stdout)['result']
            cold = worker.font_coverage({'fontPath': str(path), 'texts': ['\ud800\U0001f680']})
            self.assertEqual(report, cold)
            self.assertEqual(report['missing'], ['U+D800', 'U+1F680'])

    def test_font_hash_and_glyphs_are_bound_to_the_same_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            raw = path.read_bytes()
            sha256 = hashlib.sha256(raw).hexdigest()
            changed = bytearray(raw)
            cmap_offset, _ = Font(raw).tables[b'cmap']
            struct.pack_into('>I', changed, cmap_offset + 32, 0x40)
            family = Font.family

            def replace(font):
                path.write_bytes(changed)
                return family(font)

            request = {'fontPath': str(path), 'faceIndex': 0}
            with patch.object(Font, 'family', replace):
                before = worker.font_coverage({**request, 'codePoints': [0x41], 'expectedSha256': sha256})
            self.assertEqual(before['status'], 'passed')
            self.assertEqual(before['sha256'], sha256)
            for selection in ({'texts': ['A']}, {'codePoints': [0x41]}):
                with self.subTest(selection=selection), self.assertRaisesRegex(worker.WorkerError, 'font bytes changed'):
                    worker.font_coverage({**request, **selection, 'expectedSha256': sha256})
            after = worker.font_coverage({**request, 'codePoints': [0x41]})
            self.assertNotEqual(after['sha256'], sha256)
            self.assertEqual(after['missing'], ['U+0041'])

    def test_invalid_numeric_points_and_other_face_indices_are_rejected(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'fixture.ttf'
            font_fixture(path)
            for codes in (None, 'A', [True], [1.5], [-1], [0x110000]):
                with self.subTest(codes=codes), self.assertRaisesRegex(ValueError, 'Unicode code points'):
                    worker.font_coverage({'fontPath': str(path), 'codePoints': codes})
            for face in (1, False, '0'):
                with self.subTest(face=face), self.assertRaisesRegex(worker.WorkerError, 'face 0'):
                    worker.font_coverage({'fontPath': str(path), 'faceIndex': face})

    def test_prepared_fonts_cover_typical_simplified_chinese(self):
        for path in (worker.ROOT / 'local/runtime/fonts').glob('*'):
            if path.suffix.lower() not in ('.ttf', '.otf'):
                continue
            with self.subTest(font=path.name):
                self.assertEqual(Font(path).coverage(['汉化游戏测试，开始继续保存。'])['status'], 'passed')


if __name__ == '__main__':
    unittest.main()
