from pathlib import Path
import unittest

import worker
import godot_native as godot
from godot_csv_readers import contracts


SCENE = '''[gd_scene format=3]
[ext_resource type="Script" path="res://ferry.gd" id="code"]
[node name="Ferry" type="Control"]
script = ExtResource("code")
[node name="Caption" type="Label" parent="."]
[node name="Turn" type="Button" parent="."]
[connection signal="pressed" from="Turn" to="." method="board"]
'''
SCRIPT = '''extends Control
func _ready():
    board()
func board():
    var stream := FileAccess.open("res://chapter/lines.csv", FileAccess.READ)
    stream.get_csv_line()
    while stream.get_position() < stream.get_length():
        var fields := stream.get_csv_line()
        if fields.size() == 3 and fields[0] == "harbour":
            $Caption.text = fields[1]
            next_station = fields[2]
'''


def read(script=SCRIPT, scene=SCENE, extra=None, active=('ferry.gd',)):
    documents = {'ferry.gd': script, 'ferry.tscn': scene, **(extra or {})}
    trace = godot.godot_source_trace.analyze([(Path(name), name, text) for name, text in documents.items()],
                                            godot.script_literals, godot.value_at, godot.DISPLAY, godot.DISPLAY_CALLS)
    return contracts(trace, set(active))


class GodotCsvReaders(unittest.TestCase):
    def test_source_and_recovered_script_select_exact_file_column_and_row(self):
        for text in (SCRIPT, SCRIPT.replace(':=', ': ='), SCRIPT.replace('get_csv_line()', 'get_csv_line("\\t")')):
            with self.subTest(text=text):
                (record,) = read(text)
                self.assertTrue(record['displayQualified'])
                self.assertEqual((record['file'], record['relativePath'], record['node'], record['control'],
                                  record['column'], record['rowWidth'], record['firstRow']),
                                 ('ferry.gd', 'chapter/lines.csv', 'Caption', 'Label', 1, 3, 1))
                self.assertEqual(record['delimiter'], '\t' if '\\t' in text else ',')
        (record,) = read(SCRIPT.replace('    stream.get_csv_line()\n', ''))
        self.assertEqual(record['firstRow'], 0)

    def test_other_uses_of_the_same_column_and_dynamic_subscripts_require_review(self):
        for extra in ('if fields[1] == "end": pass', 'next_station = fields[index]', 'send_record(fields)',
                      'stream.seek(0)', 'fields = other_fields', '$Caption.text = fields[2]'):
            with self.subTest(extra=extra):
                (record,) = read(SCRIPT + '            ' + extra + '\n')
                self.assertFalse(record['displayQualified'])
                self.assertTrue(record['detail'])
        for modified in (SCENE.replace('type="Label"', 'type="Node"'),
                         SCENE.replace('path="res://ferry.gd"', 'path="res://unrelated.gd"')):
            self.assertFalse(read(scene=modified)[0]['displayQualified'])

    def test_button_reachability_dormant_readers_media_and_same_name_draft(self):
        dormant = SCRIPT[SCRIPT.index('func board'):].replace('func board', 'func draft').replace('chapter/', 'discarded/')
        media = '    var film = FileAccess.open("res://intro.mp4", FileAccess.READ)\n    film.get_buffer(32)\n'
        script = SCRIPT.replace('    board()\n', media) + dormant
        (record,) = read(script, extra={'unused.gd': SCRIPT.replace('chapter/', 'tools/')})
        self.assertEqual(record['relativePath'], 'chapter/lines.csv')
        self.assertTrue(record['displayQualified'])
        self.assertEqual(read(script, scene=SCENE.replace('[connection', 'disabled = true\n[connection')), [])
        self.assertEqual(read(active=()), [])

    def test_unresolved_reader_on_same_physical_file_is_retained(self):
        authored = SCRIPT.replace('    board()', '    board()\n    check_ticket()')
        authored += ('func check_ticket():\n'
                     '    var check = FileAccess.open("res://chapter/lines.csv", FileAccess.READ)\n'
                     '    consume(check.get_as_text())\n')
        self.assertEqual([(r['method'],r['displayQualified']) for r in read(authored)],
                         [('board', True), ('check_ticket', False)])

    def test_header_in_conditional_or_different_delimiter_is_not_assumed(self):
        for source in (SCRIPT.replace('    stream.get_csv_line()', '    if rng():\n        stream.get_csv_line()'),
                       SCRIPT.replace('    stream.get_csv_line()', '    stream.get_csv_line(";")'),
                       SCRIPT.replace('== 3 and', '> 2 and')):
            self.assertFalse(read(source)[0]['displayQualified'])
