from pathlib import Path
import tempfile
import unittest

import worker
import adapter_overlay
import godot_native as godot
from test_godot_canvas_text import SCENE


READER = '''extends Control
func _draw():
    draw_string(face, Vector2.ZERO, read_page(page))
func read_page(index: int) -> String:
    var line: String = FileAccess.get_file_as_string("res://chapter.ledger").split("\\n")[index]
    print(index, "=", line)
    return line
'''


class CanvasLineSource(unittest.TestCase):
    def test_only_unambiguous_draw_reader_registers_an_original_resource(self):
        raw = b'\xef\xbb\xbfFirst page.\r\nSecond page.'
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            game = root / 'game'
            game.mkdir()
            (game / 'project.godot').write_text(
                'config_version=5\n[application]\nconfig/name="Boats"\nrun/main_scene="res://boat.tscn"', encoding='utf-8')
            (game / 'boat.tscn').write_text(SCENE, encoding='utf-8')
            (game / 'chapter.ledger').write_bytes(raw)
            for i, (script, expect) in enumerate((
                    (READER, True), (READER.replace('var line: String = ', 'return ').split('    print')[0], True),
                    (READER.replace('print(index, "=", line)', 'if line == "First page.":\n        return "enter"'), False),
                    (READER + 'func branch():\n    return read_page(page) == "First page."', False),
                    (READER + 'func branch():\n    return call("read_page", page)', False),
                    (READER.replace('.split("\\n")', '.split(";")'), False),
                    (READER + '\nconst ARCHIVE = "res://chapter.ledger"', False))):
                with self.subTest(script=script):
                    (game / 'board.gd').write_text(script, encoding='utf-8')
                    work = root / str(i)
                    result = godot.extract(game, work, godot.probe(game), worker, {})
                    self.assertNotIn('Second page.', {row['source'] for row in result['units']})
                    manifest = godot.core.read(work / 'manifest.json')
                    entries = manifest['files']['board.gd'].get('godotCanvasLineSources')
                    self.assertEqual(bool(entries), expect)
                    if expect:
                        self.assertEqual(entries[0]['sha256'], godot.core.sha(raw))
                        sources = godot.godot_canvas_lines.verified_sources(work, manifest, worker, {'chapter.ledger'})
                        self.assertEqual(sources['chapter.ledger'][0].read_bytes(), raw)
                        candidate, = [c for c in result['dynamicCandidates'] if c.get('context', {}).get('lineSource')]
                        self.assertEqual(candidate['context']['lineSource'], entries[0])
                        (work / 'baseline' / 'boat.tscn').write_text('changed', encoding='utf-8')
                        self.assertFalse(godot.godot_canvas_lines.verified_sources(work, manifest, worker, {'chapter.ledger'}))

    def test_overlay_accepts_only_verified_whole_lines_and_retains_exact_newlines(self):
        original = b'\xef\xbb\xbfDay\r\nNight\nUnused'
        translated = original.replace(b'Night', '夜灯'.encode())
        span = [[8, 13]]
        adapter_overlay.check_line_overlay(original, translated, span, 'chapter.ledger', worker)
        for result, allowed in ((translated.replace(b'Day', b'day'), span),
                                (translated.replace(b'\r\n', b'\n'), span),
                                (translated[3:], span), (translated + b'\n', span), (translated, [[8, 12]]),
                                (translated, span * 2), (translated, [[8, 13], [18, 40]])):
            with self.subTest(result=result, allowed=allowed), self.assertRaises(worker.WorkerError):
                adapter_overlay.check_line_overlay(original, result, allowed, 'chapter.ledger', worker)
