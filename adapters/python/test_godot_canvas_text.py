"""A custom Godot drawing operation should expose the text the active node paints."""
from pathlib import Path
import tempfile
import unittest

import worker
import godot_native as godot


SCENE = '''[gd_scene load_steps=2 format=3]
[ext_resource type="Script" path="res://board.gd" id="1"]
[node name="Harbour" type="Control"]
script = ExtResource("1")
'''


class CanvasDrawText(unittest.TestCase):
    def test_one_caption_writes_both_paint_layers_and_leaves_independent_draws_alone(self):
        script = '''extends Control
func _draw():
    draw_multiline_string_outline(font, Vector2(4, 8), "Ashore!", 0, 200, 20, -1, 3, Color.CORAL)
    draw_multiline_string(font, Vector2(4, 8), "Ashore!", 0, 200, 20)
    draw_string_outline(font, Vector2(4, 8), "Ashore!")
    draw_string(font, Vector2(4, 80), "Ashore!")
    draw_string_outline(font, next_position(), "Ashore!")
    draw_string(font, next_position(), "Ashore!")
'''
        with tempfile.TemporaryDirectory() as scratch:
            root, file = Path(scratch), 'board.gd'
            path = root / file
            path.write_bytes(script.encode())
            collector = godot.formats.Collector(root, 'Godot', 'spans', 100)
            collector.document(path)
            from godot_scene_bindings import MountedNode
            sites = godot.godot_canvas_text.sites({'main.tscn': {'': MountedNode('Control', file)}},
                                                 {file: godot.script_literals(script)}, godot.call_arguments)
            godot.script_entries(script, collector, file, {}, canvas_sites=sites[file])
            units = list(collector.units.values())
            self.assertEqual([len(unit['targets']) for unit in units], [2, 1, 1, 1, 1])
            manifest = {'units': collector.units, 'files': collector.meta}
            values = {unit['id']: [unit['source']] for unit in units}
            values[units[0]['id']] = ['上岸！']
            built = godot.formats.build_spans(root, manifest, values, baseline_files=collector.files)
            self.assertEqual(built[file].decode(), script.replace('Ashore!', '上岸！', 2))

    def extract(self, scripts, scene=SCENE):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            game = root / 'game'
            game.mkdir()
            (game / 'project.godot').write_text(
                'config_version=5\n[application]\nconfig/name="Harbour"\nrun/main_scene="res://boat.tscn"\n',
                encoding='utf-8')
            (game / 'boat.tscn').write_text(scene, encoding='utf-8')
            for file, script in scripts.items():
                (game / file).write_bytes(b'\xef\xbb\xbf' + script.encode())
            result = godot.extract(game, root / 'work', godot.probe(game), worker, {})
            return {item['source'] for item in result['units']}, result['dynamicCandidates']

    def test_replaces_overridden_helper_uses_plain_text_and_records_actual_expression(self):
        base = '''extends Control
func _draw() -> void:
    paint()
func paint():
    draw_string(font, Vector2.ZERO, "Unused parent caption.")
'''
        board = '''extends "res://base.gd"
class Registry:
    func draw_string(a, b, key):
        return key
func paint():
    var ledger = Registry.new()
    ledger.draw_string(font, Vector2.ZERO, "Back office key.")
    self.draw_string(
        get_theme_font("Western face"), Vector2(40, 60),
        '⚓ [Port], "Hold fast."'
    )
    draw_multiline_string(font, Vector2(40, 120), caption_for(page), HORIZONTAL_ALIGNMENT_LEFT)
    draw_string(font, Vector2.ZERO, tr("DEPARTURE"))
func unused():
    draw_string(font, Vector2.ZERO, "Retired draft.")
'''
        rows, candidates = self.extract({'board.gd': board, 'base.gd': base})
        self.assertIn('⚓ [Port], "Hold fast."', rows)
        self.assertFalse({'Unused parent caption.', 'Back office key.', 'Retired draft.', 'Western face'} & rows)
        item, = (c for c in candidates if c['kind'] == 'godot_canvas_display_expression')
        self.assertEqual(item['source'], 'caption_for(page)')
        self.assertEqual(item['sourceHash'], godot.core.sha(b'\xef\xbb\xbf' + board.encode()))
        self.assertEqual(board[item['target']['start']:item['target']['end']], item['source'])
        site = item['context']['displaySite']
        self.assertEqual(board[site['start']:site['end']],
                         'draw_multiline_string(font, Vector2(40, 120), caption_for(page), HORIZONTAL_ALIGNMENT_LEFT)')
        self.assertEqual(item['context']['method'], 'paint')

    def test_requires_visible_mounted_draw_callback(self):
        script = '''extends Node2D
func _draw():
    if false:
        draw_string(font, Vector2.ZERO, "Dead draft.")
    if page == 2:
        self.draw_string(font, Vector2.ZERO, "This is page two.")
    return
    draw_string(font, Vector2.ZERO, "Retired page.")
'''
        scene = SCENE.replace('type="Control"', 'type="Node2D"')
        rows, _ = self.extract({'board.gd': script}, scene)
        self.assertEqual(rows, {'Harbour', 'This is page two.'})
        for dormant in (scene.replace('Node2D', 'Node'), scene + 'visible = false\n',
                        scene.replace('script = ExtResource("1")', '')):
            with self.subTest(scene=dormant):
                self.assertEqual(self.extract({'board.gd': script}, dormant)[0], {'Harbour'})
