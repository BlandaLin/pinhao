"""Godot pack contracts and optional real-engine compiled-resource acceptance."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import unittest
import zlib

import worker
import godot_native as godot
from godot_dialogue_context import RAW_CONTEXT
from test_support import assert_release_notes, cleanup_temporary
from test_worker import snapshot


def png(red, green, blue):
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes((0, red, green, blue, 255)))) + chunk(b'IEND', b'')


def simple_pack(path, entries, version=2, major=4):
    header = b'GDPC' + struct.pack('<4I', version, major, 4, 1)
    if version >= 2:
        header += struct.pack('<IQ', 0, 0)
    header += bytes(64) + struct.pack('<I', len(entries))
    directory_size = sum(4 + len(name.encode()) + 32 + (4 if version >= 2 else 0) for name in entries)
    offset = len(header) + directory_size
    directory, payload = bytearray(), bytearray()
    for name, value in entries.items():
        encoded = name.encode()
        directory.extend(struct.pack('<I', len(encoded)) + encoded + struct.pack('<QQ', offset, len(value)) + hashlib.md5(value).digest())
        if version >= 2:
            directory.extend(struct.pack('<I', 0))
        payload.extend(value)
        offset += len(value)
    path.write_bytes(header + directory + payload)


class GodotPackContracts(unittest.TestCase):
    def setUp(self):
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=parent)
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_pack_formats_and_embedded_trailer(self):
        for version, major in ((0, 2), (1, 3), (2, 4)):
            pack = self.root / ('v%d.pck' % version)
            simple_pack(pack, {'res://project.godot': b'config_version=5\n', 'res://scene.tscn': b'scene'}, version, major)
            index = godot.pack_index(pack)
            self.assertEqual(index['format'], version)
            self.assertEqual(index['entries'][0]['file'], 'project.godot')
            unpacked = self.root / ('v%d' % version)
            godot.unpack(pack, unpacked, worker)
            self.assertEqual((unpacked / 'scene.tscn').read_bytes(), b'scene')
        pack = self.root / 'v2.pck'
        data = pack.read_bytes()
        # Version 2 absolute file offsets need an embedded-location adjustment.
        prefix = b'MZ neutral embedded fixture'
        raw = bytearray(data)
        struct.pack_into('<I', raw, 20, 2)
        exe = self.root / 'embedded.exe'
        exe.write_bytes(prefix + raw + struct.pack('<Q4s', len(raw), b'GDPC'))
        self.assertEqual(godot.pack_index(exe)['offset'], len(prefix))
        godot.unpack(exe, self.root / 'embedded', worker)
        self.assertEqual((self.root / 'embedded/scene.tscn').read_bytes(), b'scene')

    def test_pack_rejects_bad_paths_collisions_and_hashes(self):
        pack = self.root / 'bad.pck'
        for entries in ({'res://../outside': b'x'}, {'res://CON': b'x'}, {'res://A': b'x', 'res://a': b'y'}):
            simple_pack(pack, entries)
            with self.assertRaises(ValueError):
                godot.pack_index(pack, worker.safe_member)
        simple_pack(pack, {'res://scene.tscn': b'original'})
        raw = bytearray(pack.read_bytes())
        raw[-1] ^= 1
        pack.write_bytes(raw)
        with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
            godot.unpack(pack, self.root / 'bad-output', worker)

    def test_chapter_load_requires_a_complete_literal_in_executable_code(self):
        script = '''
# ProjectSettings.load_resource_pack("comment.pck")
var example = 'ProjectSettings.load_resource_pack("example.pck")'
ProjectSettings.load_resource_pack("prefix.pck" + suffix)
ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("side.pck"))
ProjectSettings.load_resource_pack("./episode.pck", false)
ProjectSettings.load_resource_pack("zero.pck", true, 0)
ProjectSettings.load_resource_pack("offset.pck", true, 4096)
ProjectSettings.load_resource_pack("other/episode.pck")
'''
        self.assertEqual(list(godot.chapter_loads(script)), ['side.pck', 'episode.pck', 'zero.pck'])

    def test_nested_chapter_requires_a_direct_executable_relative_startup_load(self):
        load = 'ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("chapters/two.pck"))'
        self.assertEqual(list(godot.chapter_loads('func _ready():\n\tif ' + load + ':\n\t\tpass', nested=True)),
                         ['chapters/two.pck'])
        for guard in ('if not ', 'if !'):
            self.assertEqual(list(godot.chapter_loads('func _ready():\n\t' + guard + load + ':\n\t\treturn', nested=True)),
                             ['chapters/two.pck'])
        for script in ('func unused():\n\t' + load, 'func _ready():\n\tif false:\n\t\t' + load,
                       'func _ready():\n\treturn\n\t' + load, 'func _ready():\n\t# ' + load,
                       'var OS = something\nfunc _ready():\n\t' + load,
                       'func _ready():\n\t' + load.replace('chapters/two.pck', '../chapters/two.pck'),
                       'func _ready():\n\t' + load.replace('"chapters/two.pck"', '"chapters/two.pck" + suffix')):
            self.assertEqual(list(godot.chapter_loads(script, nested=True)), [])

    def test_pressed_button_pack_must_contain_its_unique_scene_before_mounting_members(self):
        game = self.root / 'game'
        for folder in ('chapters', 'draft'):
            (game / folder).mkdir(parents=True)
        scene, archive, draft = 'episode/hall.tscn', 'chapters/part2.pck', 'draft/part2.pck'
        menu = ('[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n'
                '[node name="Root" type="Control"]\nscript = ExtResource("1")\n'
                '[node name="Next" type="Button" parent="."]\n'
                '[connection signal="pressed" from="Next" to="." method="go"]\n')
        script = ('extends Control\nfunc go():\n\tif ProjectSettings.load_resource_pack('
                  f'OS.get_executable_path().get_base_dir().path_join("{archive}")):\n'
                  f'\t\tget_tree().change_scene_to_file("res://{scene}")\n')
        payload = b'[gd_scene format=3]\n[node name="Board" type="Label"]\ntext = "Arrival"\n'
        simple_pack(game / draft, {scene: payload.replace(b'Arrival', b'Draft')})
        main = {'entries': [{'file': 'project.binary'}], 'version': [4, 4, 1], 'removed': []}
        for mode in ('missing', 'shadowed', 'exact'):
            with self.subTest(mode=mode):
                source = self.root / mode
                source.mkdir()
                (source / 'project.godot').write_text('[application]\nrun/main_scene="res://main.tscn"\n', encoding='utf8')
                (source / 'main.tscn').write_text(menu, encoding='utf8')
                (source / 'main.gd').write_text(script, encoding='utf8')
                (source / 'unused.gd').write_text(script.replace(archive, draft), encoding='utf8')
                if mode == 'shadowed':
                    (source / 'episode').mkdir()
                    (source / scene).write_bytes(payload)
                simple_pack(game / archive, {('other.tscn' if mode == 'missing' else scene): payload})
                members, _, issues, selected, _ = godot.chapter_sources(
                    game, source, main, [], worker, game_files=[archive, draft])
                self.assertEqual(selected, [archive])
                self.assertEqual(members, {archive: [scene]} if mode == 'exact' else {})
                self.assertEqual([item['file'] for item in issues], [] if mode == 'exact' else [archive])

    def test_chapter_scene_requires_one_unconditional_same_scheme_mapping(self):
        single = b'[remap]\npath="res://.godot/exported/tower.scn"\n'
        self.assertEqual(godot.chapter_scene_target(single, worker), '.godot/exported/tower.scn')
        for data in (single + b'path.features="res://fallback.scn"', single + b'path="res://second.scn"',
                     single.replace(b'.godot/exported/', b'../'), single.replace(b'res://', b'user://')):
            with self.assertRaises(ValueError):
                godot.chapter_scene_target(data, worker)

    def test_chapters_accept_only_unique_members_and_report_the_physical_pack(self):
        source = self.root / 'native'
        source.mkdir()
        (source / 'main.gd').write_text(''.join(f'ProjectSettings.load_resource_pack("{name}.pck")\n'
                                                for name in ('first', 'second', 'broken')), encoding='utf-8')
        (source / 'menu.tscn').write_bytes(b'menu')
        main_index = {'entries': [{'file': 'level.tscn.remap'}, {'file': 'fileonly'}],
                      'version': [4, 4, 1], 'removed': []}
        simple_pack(self.root / 'first.pck', {'unique.tscn': b'first chapter', 'shared.gd': b'first',
                    'Menu.tscn': b'override', 'level.tscn': b'override', 'fileonly/deep.gd': b'x',
                    'music.ogg': b'music', 'undecoded.res': b'binary', 'bad.gd': b'\xff',
                    'overridden.gd': b'first', 'Maps/room.tscn': b'room', 'save/private.json': b'private'})
        simple_pack(self.root / 'second.pck', {'unique2.tscn': b'second chapter', 'shared.gd': b'second',
                                                'maps/door.tscn': b'door'})
        simple_pack(self.root / 'broken.pck', {'broken.gd': b'chapter'})
        broken = self.root / 'broken.pck'
        broken.write_bytes(broken.read_bytes()[:-1] + b'X')
        simple_pack(self.root / 'backup.pck', {'old.gd': b'backup', 'overridden.gd': b'unknown load order'})
        members, remaps, issues, _, _ = godot.chapter_sources(self.root, source, main_index,
                         ['first.pck', 'second.pck', 'broken.pck', 'backup.pck'], worker)
        self.assertEqual(members, {'first.pck': ['unique.tscn'], 'second.pck': ['unique2.tscn']})
        self.assertEqual(remaps, {})
        issues = {row['file']: row for row in issues}
        self.assertEqual(set(issues), {'first.pck', 'second.pck', 'broken.pck', 'backup.pck'})
        self.assertEqual(set(issues['first.pck']['members']), {'shared.gd', 'Menu.tscn', 'level.tscn',
                                            'fileonly/deep.gd', 'undecoded.res', 'bad.gd', 'overridden.gd', 'Maps/room.tscn'})
        self.assertEqual(issues['second.pck']['members'], ['maps/door.tscn', 'shared.gd'])
        self.assertIn('checksum', issues['broken.pck']['message'])
        self.assertEqual((source / 'menu.tscn').read_bytes(), b'menu')
        self.assertEqual((source / 'unique2.tscn').read_bytes(), b'second chapter')
        self.assertEqual({f.name for f in source.iterdir()}, {'main.gd', 'menu.tscn', 'unique.tscn', 'unique2.tscn'})

    def test_unmounted_backup_does_not_hide_plain_member_of_proven_scene_owner(self):
        source = self.root / 'recovered'
        source.mkdir()
        main = {'version': [3, 6, 1], 'entries': [{'file': 'start.scn'}], 'removed': []}
        night, dawn, backup = 'night.pck', 'dawn.pck', 'discarded.pck'
        notice, shared, remapped = 'maps/night-only.tscn', 'shared.gd', 'mapped.tscn'
        simple_pack(self.root / night, {'start.scn': b'night', notice: b'Ring twice', shared: b'night',
                                       remapped: b'current'}, 1, 3)
        simple_pack(self.root / dawn, {'start.scn': b'dawn', shared: b'dawn'}, 1, 3)
        simple_pack(self.root / backup, {'start.scn': b'draft', notice: b'Unused notice', shared: b'unused',
                                        remapped + '.remap': b'another target'}, 1, 3)
        members, _, issues, _, _ = godot.chapter_sources(
            self.root, source, main, [backup], worker, direct_members={night: {'start.scn'}, dawn: {'start.scn'}})
        self.assertEqual(members, {night: [notice]})
        self.assertEqual((source / notice).read_bytes(), b'Ring twice')
        pending = {issue['file']: issue for issue in issues}
        self.assertIn(backup, pending)
        self.assertEqual(set(pending[night]['members']), {shared, remapped})
        self.assertEqual(pending[dawn]['members'], [shared])

    def test_chapter_edits_check_each_original_and_leave_unchanged_packs_alone(self):
        game, stage = self.root / 'game', self.root / 'stage'
        game.mkdir()
        stage.mkdir()
        scene, other = 'dock.tscn', 'hillside.tscn'
        simple_pack(game / 'port.pck', {scene: b'Ferry'})
        simple_pack(game / 'hill.pck', {other: b'Hotel'})
        packs = {'port.pck': [scene], 'hill.pck': [other]}
        metadata = {'archives': ['main.pck'], 'sourceFiles': {key: worker.digest_file(game / key) for key in packs},
                    'godot': {'additionalArchives': list(packs), 'chapterPacks': packs}}
        manifest = {'files': {scene: {'sha256': hashlib.sha256(b'Ferry').hexdigest()}}}
        (stage / scene).write_bytes(b'Localized')
        (stage / 'menu.tscn').write_bytes(b'Menu')
        scratch = self.root / 'changes'
        changed = {'res://' + scene, 'res://menu.tscn'}
        with self.assertRaisesRegex(worker.WorkerError, 'ownership'):
            godot.take_chapter_edits(game, stage, scratch, changed, {'entries': [{'file': scene}]},
                                     metadata, manifest, worker)
        simple_pack(game / 'port.pck', {scene: b'Updated source'})
        with self.assertRaisesRegex(worker.WorkerError, 'ownership'):
            godot.take_chapter_edits(game, stage, scratch, changed, {'entries': []}, metadata, manifest, worker)
        simple_pack(game / 'port.pck', {scene: b'Ferry'})
        result = godot.take_chapter_edits(game, stage, scratch, changed, {'entries': []}, metadata, manifest, worker)
        self.assertEqual(set(result), {'port.pck'})
        changes, omitted = result['port.pck']
        self.assertEqual(omitted, [])
        self.assertEqual((changes / scene).read_bytes(), b'Localized')
        self.assertEqual([p.name for p in stage.iterdir()], ['menu.tscn'])

    def test_edited_compiled_chapter_requires_verified_remap_target_and_recovered_scene(self):
        stage = self.root / 'stage'
        stage.mkdir()
        archive, scene = 'episode.pck', 'tower.tscn'
        remap, target, other = scene + '.remap', '.godot/exported/tower.scn', '.godot/exported/other.scn'
        raw = b'[remap]\npath="res://.godot/exported/tower.scn"\n'
        original = {remap: raw, target: b'Compiled tower', other: b'Other scene'}
        simple_pack(self.root / archive, original)
        (stage / scene).write_bytes(b'Changed tower')
        recovered_sha = hashlib.sha256(b'Recovered tower').hexdigest()
        manifest = {'files': {scene: {'sha256': recovered_sha}}}
        binding = {'target': target, 'sourceSha256': recovered_sha, 'remapSha256': hashlib.sha256(raw).hexdigest(),
                   'targetSha256': hashlib.sha256(original[target]).hexdigest()}
        metadata = {'archives': ['main.pck'], 'sourceFiles': {archive: worker.digest_file(self.root / archive)},
                    'godot': {'additionalArchives': [archive], 'chapterPacks': {archive: [scene]}}}

        def take(record):
            metadata['godot']['chapterRemaps'] = {archive: {scene: record}}
            return godot.take_chapter_edits(self.root, stage, self.root / 'changes', {'res://' + scene},
                                            {'entries': []}, metadata, manifest, worker)

        for key in ('sourceSha256', 'targetSha256', 'remapSha256'):
            with self.subTest(key=key), self.assertRaisesRegex(worker.WorkerError, 'scene remap'):
                take({**binding, key: '0' * 64})
        with self.assertRaisesRegex(worker.WorkerError, 'scene remap'):
            take({**binding, 'target': other, 'targetSha256': hashlib.sha256(original[other]).hexdigest()})
        simple_pack(self.root / archive, {**original, 'TOWER.TSCN': b'Collides on Windows'})
        with self.assertRaisesRegex(worker.WorkerError, 'scene remap'):
            take(binding)
        simple_pack(self.root / archive, original)
        (stage / scene).write_bytes(b'Recovered tower')
        self.assertEqual(take(binding), {})
        self.assertFalse((stage / scene).exists())
        (stage / scene).write_bytes(b'Changed tower')
        changes, omitted = take(binding)[archive]
        self.assertEqual(omitted, [remap])
        self.assertEqual((changes / scene).read_bytes(), b'Changed tower')

    def test_config_autoload_order_and_message_keys(self):
        text = 'config_version=5\n[autoload]\nExisting="*res://old.gd"\n[rendering]\nvalue=1\n'
        result = godot.config_setting(text, 'autoload', 'PinHaoLocalization', '"*res://.pinhao/startup.gd"', first=True)
        self.assertLess(result.index('PinHaoLocalization='), result.index('Existing='))
        self.assertEqual(godot.config_setting(result, 'autoload', 'PinHaoLocalization', '"*res://.pinhao/startup.gd"', first=True), result)
        self.assertIn('value=1', result)
        source = self.root / 'source'
        source.mkdir()
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        path = source / 'main.gd'
        path.write_text('extends Control\nfunc _ready():\n\t$Label.text = "Whole [b]message[/b]"\n\tprint(tr("KEY", "context"))\n\tprint(tr_n("Apple", "Apples", max(1, count), "fruit"))\n\tprint(tr("dynamic" + suffix))\n\t# tr("COMMENT")\n', encoding='utf-8')
        file, script = collector.document(path)
        messages = {}
        godot.script_entries(script, collector, file, messages)
        godot.message_catalog(source, collector, messages)
        collector.finish(self.root / 'work')
        self.assertIn(('KEY', 'context', None), messages)
        self.assertIn(('Apple', 'fruit', 'Apples'), messages)
        self.assertNotIn(('dynamic', '', None), messages)
        self.assertNotIn(('COMMENT', '', None), messages)
        row = next(row for row in collector.rows if row['source'] == 'KEY')
        self.assertEqual(row['kind'], 'translation_message')
        self.assertEqual(collector.units[row['id']]['file'], '.pinhao/messages.json')
        self.assertEqual(len(collector.rows[0]['tokens']), 2)

    def test_quoted_resource_values_preserve_physical_newlines_and_offsets(self):
        cases = [
            ('"First line\nSecond line"', 'First line\nSecond line'),
            ('"First line\r\nSecond line"', 'First line\r\nSecond line'),
            ("'First line\nSecond line'", 'First line\nSecond line'),
            ('"A \\"quoted\\" label\nNext"', 'A "quoted" label\nNext'),
            ('"""First line\nSecond line"""', 'First line\nSecond line'),
            ('"First' + '\\' + '\nSecond"', 'FirstSecond'),
            ('"First' + '\\' + '\r\nSecond"', 'FirstSecond'),
            ('"First' + '\\' + '\nSecond\nThird"', 'FirstSecond\nThird'),
        ]
        for literal, expected in cases:
            with self.subTest(literal=literal):
                document = 'text = ' + literal + '\nnext = 1\n'
                self.assertEqual(godot.value_at(document, 7), (expected, 7 + len(literal)))
        self.assertIsNone(godot.value_at('"An unclosed\nvalue', 0))
        self.assertIsNone(godot.value_at('"An invalid \\x escape"', 0))

    def test_multiline_scene_display_roundtrip_and_changed_readback(self):
        source = self.root / 'source'
        source.mkdir()
        path = source / 'interface.tscn'
        text = ('[gd_scene format=2]\n[node name="Heading" type="Label"]\n'
                'text = "Harbor\'s Light\nA new morning"\n'
                '[node name="Button" type="Button"]\ntext = "Continue"\n')
        path.write_text(text, encoding='utf-8', newline='')
        original = path.read_bytes()
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        godot.scene_entries(document, collector, file)
        self.assertEqual([row['source_preview'] for row in collector.rows],
                         ["Harbor's Light\nA new morning", 'Continue'])
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        output = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': collector.rows[0]['id'],
                                        'translation': '\u6d77\u6e2f\u4e4b\u5149' + collector.rows[0]['tokens'][0]
                                        + '\u65b0\u7684\u6e05\u6668'}]})
        reread = worker.source_native.formats.Collector(output, 'Godot', 'spans', 120)
        file, changed = reread.document(output / 'interface.tscn')
        godot.scene_entries(changed, reread, file)
        self.assertEqual([row['source_preview'] for row in reread.rows],
                         ['\u6d77\u6e2f\u4e4b\u5149\n\u65b0\u7684\u6e05\u6668', 'Continue'])
        self.assertEqual(path.read_bytes(), original)

    def test_versioned_control_fields_belong_to_their_scene_nodes(self):
        for major, scene, expected in (
            (3, '[node name="Story" type="RichTextLabel"]\nbbcode_enabled = true\ntext = "Shadowed copy"\n'
                'bbcode_text = "[b]The last ferry leaves at sunset.[/b]"\n',
             ['[b]The last ferry leaves at sunset.[/b]']),
            (4, '[node name="Board" type="ConfirmationDialog"]\ndialog_text = "Cross the river?"\n'
                'ok_button_text = "Board the ferry"\ncancel_button_text = "Stay in town"\n'
                '[node name="Notice" type="AcceptDialog"]\nok_button_text = "Read the tide table"\n',
             ['Cross the river?', 'Board the ferry', 'Stay in town', 'Read the tide table']),
        ):
            with self.subTest(major=major):
                path = self.root / 'ferry.tscn'
                scene += ('[node name="Custom" type="Node"]\nok_button_text = "route_id"\n'
                          'bbcode_text = "schema_key"\n[node name="Menu" type="Label"]\ntext = "Start"\n')
                path.write_text(scene, encoding='utf-8')
                collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
                file, document = collector.document(path)
                godot.scene_entries(document, collector, file, major)
                self.assertEqual([row['source_preview'] for row in collector.rows], [*expected, 'Start'])
                if major == 3:
                    unit = collector.units[collector.rows[0]['id']]
                    self.assertEqual(list(unit['controls'].values()), ['[b]', '[/b]'])

    def test_native_confirmation_button_proof_binds_one_literal_and_dialog_context(self):
        scene = ('[gd_scene format=3]\n[node name="Root" type="Node"]\n'
                 '[node name="Dialog" type="ConfirmationDialog" parent="."]\n'
                 'title = "Discard changes?"\n'
                 'dialog_text = "Your changes will be lost."\n'
                 'ok_button_text = "Discard"\n'
                 'cancel_button_text = "Cancel" ; keep editing\n'
                 'dialog_close_on_escape = false\n')
        source = self.root / 'source'
        source.mkdir()
        path = source / 'prompt.tscn'
        path.write_text(scene, encoding='utf-8')
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        godot.scene_entries(document, collector, file, 4)
        work = self.root / 'work'
        collector.finish(work)
        manifest = json.loads((work / 'manifest.json').read_bytes())
        unit, = [unit for unit in manifest['units'].values() if 'button_equivalence_proof' in unit]
        target, = unit['targets']
        self.assertEqual(document[target['start']:target['end']], '"Cancel"')
        self.assertEqual(unit['button_equivalence_proof'], {
            'version': 'godot-confirmation-cancel-1', 'controlClass': 'ConfirmationDialog',
            'action': 'cancel', 'semanticScope': 'confirmation-dialog',
            'constraints': {'title': 'Discard changes?', 'dialog_text': 'Your changes will be lost.',
                            'ok_button_text': 'Discard', 'dialog_close_on_escape': 'false'},
            'locator': {'file': file, 'target': target},
        })
        self.assertFalse(unit.get('shared_value'))
        self.assertTrue(all('button_equivalence_proof' not in row['context'] for row in collector.rows))
        context, = unit['contexts']
        native = context[RAW_CONTEXT]
        self.assertEqual((native['nodePath'], native['controlType']), ('Dialog', 'ConfirmationDialog'))
        self.assertTrue({'speaker', 'branchPath', 'choice', 'edges'}.isdisjoint(native))

    def test_native_confirmation_button_proof_declines_ambiguous_declarations(self):
        scene = ('[gd_scene format=3]\n[node name="Root" type="Node"]\n'
                 '[node name="Dialog" type="ConfirmationDialog" parent="."]\n'
                 'cancel_button_text = "Cancel"\n')
        for candidate in (
                scene.replace('type="ConfirmationDialog"', 'type="Label"').replace('cancel_button_text', 'text'),
                scene.replace('type="Node"', 'instance=ExtResource("base")'),
                scene.replace('parent="."', 'parent="Missing"'),
                scene + 'script = ExtResource("controller")\n',
                scene + '[connection signal="canceled" from="Dialog" to="." method="_on_cancel"]\n',
                scene + 'cancel_button_text = "Different"\n',
                scene + 'title = StringName("Discard changes?")\n',
                scene + '[node name="Dialog" type="Label" parent="."]\ntext = "Cancel"\n'):
            with self.subTest(candidate=candidate):
                collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
                godot.scene_entries(candidate, collector, 'menu.tscn', 4)
                self.assertTrue(all('button_equivalence_proof' not in unit for unit in collector.units.values()))

    def test_confirmation_proof_excludes_external_instances_and_keeps_independent_scene(self):
        game = self.root / 'game'
        game.mkdir()
        (game / 'project.godot').write_text(
            'config_version=5\n[application]\nrun/main_scene="res://independent.tscn"\n', encoding='utf-8')
        for file, uid in (('instances.tscn', ''), ('uid_scene.tscn', ' uid="uid://cpanel"'), ('independent.tscn', '')):
            (game / file).write_text(
                f'[gd_scene format=3{uid}]\n[node name="Dialog" type="ConfirmationDialog"]\n'
                'cancel_button_text = "Cancel"\n', encoding='utf-8')
        (game / 'container.tscn').write_text(
            '[gd_scene load_steps=4 format=3]\n'
            '[ext_resource type="PackedScene" path="res://instances.tscn" id="1"]\n'
            '[ext_resource type="PackedScene" path="uid://cpanel" id="2"]\n'
            '[ext_resource type="PackedScene" path="res://independent.tscn" id="3"]\n'
            '[node name="Choices" type="Node"]\n'
            '[node name="First" parent="." instance=ExtResource("1")]\n'
            '[node name="Second" parent="." instance=ExtResource("2")]\n'
            '[connection signal="canceled" from="First" to="Second" method="show"]\n', encoding='utf-8')
        work = self.root / 'work'
        worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        manifest = json.loads((work / 'manifest.json').read_bytes())
        self.assertEqual({unit['file']: 'button_equivalence_proof' in unit
                          for unit in manifest['units'].values() if unit['source'] == 'Cancel'},
                         {'instances.tscn': False, 'uid_scene.tscn': False, 'independent.tscn': True})

    def test_godot3_option_button_keeps_only_captions_that_survive_loading(self):
        items = 'items = [ "First", null, false, 10, null, "Second", null, true, 12, null ]\n'
        title = 'text = "Choose a route"\n'
        cases = [
            (title, ['Choose a route']),
            (title + 'items = []\n', []),
            ('items = []\n' + title + 'selected = -1\n', ['Choose a route']),
            (title + items, ['First', 'Second']),
            (items + title, ['First', 'Second', 'Choose a route']),
            (items + title + 'selected = 1\n', ['First', 'Second']),
            (items + title + 'selected = -1\n', ['First', 'Second']),
            (items + title + 'selected = 0\n', ['First', 'Second', 'Choose a route']),
            (items + title + 'selected = 3\n', ['First', 'Second', 'Choose a route']),
            (items + title + 'selected = -2\n', ['First', 'Second', 'Choose a route']),
            (items + 'selected = 1\n' + title, ['First', 'Second', 'Choose a route']),
        ]
        path = self.root / 'choices.tscn'
        for properties, expected in cases:
            with self.subTest(properties=properties):
                path.write_text('[node name="Routes" type="OptionButton"]\n' + properties, encoding='utf-8')
                collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
                file, document = collector.document(path)
                godot.scene_entries(document, collector, file, 3)
                self.assertEqual([row['source_preview'] for row in collector.rows], expected)

    def test_godot4_popup_and_tab_strings_require_their_own_controls(self):
        scene = ('[node name="Routes" type="OptionButton"]\npopup/item_11/text = "[Secret] Ferry"\n'
                 'popup/item_11/id = 91\n'
                 '[node name="Orders" type="MenuButton"]\npopup/item_0/text = "Signal the keeper"\n'
                 '[node name="Log" type="TabBar"]\ntab_0/tooltip = "Read the entries"\n'
                 '[node name="WrongType" type="Label"]\npopup/item_2/text = "reserved"\n'
                 'tab_1/tooltip = "custom"\n'
                 '[node name="Instance" parent="." instance=ExtResource("1")]\n'
                 'popup/item_2/text = "Unknown owner"\n'
                 '[sub_resource type="Resource" id="spec"]\npopup/item_0/text = "resource key"\n')
        path = self.root / 'route.tscn'
        path.write_text(scene, encoding='utf-8')
        for major in (3, 4):
            with self.subTest(major=major):
                collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
                file, document = collector.document(path)
                godot.scene_entries(document, collector, file, major)
                expected = ['[Secret] Ferry', 'Signal the keeper', 'Read the entries'] if major == 4 else []
                self.assertEqual([row['source_preview'] for row in collector.rows], expected)
                self.assertEqual([row['property'] for row in collector.review],
                                 ['popup/item_2/text'] if major == 4 else [])
                if major == 4:
                    self.assertFalse(collector.rows[0]['tokens'])

    def test_rich_text_empty_override_and_untyped_instance(self):
        path = self.root / 'inherited.tscn'
        path.write_text('[node name="Cleared" type="RichTextLabel"]\ntext = "Hidden"\nbbcode_text = ""\n'
                        '[node name="Plain" type="RichTextLabel"]\nbbcode_text = ""\ntext = "Visible"\n'
                        '[node name="Instance" parent="." instance=ExtResource(1)]\nbbcode_text = "Check my type"\n',
                        encoding='utf-8')
        collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        godot.scene_entries(document, collector, file, 3)
        self.assertEqual([row['source_preview'] for row in collector.rows], ['Visible'])
        self.assertEqual([(row['file'], row['line'], row['property'], row['kind']) for row in collector.review],
                         [(file, 8, 'bbcode_text', 'godot_control_type_required')])

    def test_literal_brackets_in_buttons_and_labels_remain_editable(self):
        scene = ('[node name="Board" type="Button"]\ntext = "[Board the ferry]"\n'
                 '[node name="Caption" type="Label"]\ntext = "[Fare: {amount}] %s"\n'
                 '[node name="Notice" type="RichTextLabel"]\nbbcode_enabled = true\n'
                 'text = "[b]Boarding[/b]"\n')
        for major in (3, 4):
            with self.subTest(major=major):
                collector = godot.formats.Collector(self.root, 'Godot', 'spans', 120)
                godot.scene_entries(scene, collector, 'quay.tscn', major)
                self.assertEqual([row['source'] for row in collector.rows],
                                 ['[Board the ferry]', '[Fare: {{CTRL0001}}] {{CTRL0002}}',
                                  '{{CTRL0001}}Boarding{{CTRL0002}}'])
                fare = collector.units[collector.rows[1]['id']]
                self.assertEqual(godot.core.restore('[票价：{{CTRL0001}}] {{CTRL0002}}', fare),
                                 ['[票价：{amount}] %s'])
                with self.assertRaises(ValueError):
                    godot.core.restore('[票价：{wrong}] {{CTRL0001}} {{CTRL0002}}', fare)

    def test_godot3_menu_captions_write_back_to_their_own_slots(self):
        source = self.root / 'source'
        source.mkdir()
        path = source / 'orchard.tscn'
        scene = ('[gd_scene format=2]\n[node name="Paths" type="OptionButton"]\n'
                 'text = "Follow the creek"\n'
                 'items = [ "[Climb the ridge]", null, false, 15, {\n'
                 '"extra": [1, "Follow the creek"], "route": "ridge"\n'
                 '}, "Follow the creek", SubResource( 1 ), false, 96, null ]\nselected = 1\n'
                 '[node name="Gifts" type="ItemList" parent="."]\n'
                 'items = [ "Lantern seeds", null, false, "A brass key", null, true ]\n'
                 '[node name="Map" type="MenuButton" parent="."]\n'
                 'text = "Map"\nitems = [ "Garden gate", null, 0, false, false, 19, 0, "door-id", "", false, '
                 '"Valley", null, 0, false, false, 12, 0, null, "ValleyPopup", false ]\n'
                 '[node name="Signs" type="PopupMenu" parent="."]\n'
                 'items = [ "Light the lamps", ExtResource( 2 ), true, false, false, 52, 76, '
                 '[ "Internal", 134 ], "", false, "Late harvest", null, false, false, false, -1, 0, null, "", true ]\n')
        path.write_text(scene, encoding='utf-8', newline='')
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        godot.scene_entries(document, collector, file, 3)
        expected = ['[Climb the ridge]', 'Follow the creek', 'Lantern seeds', 'A brass key', 'Map',
                    'Garden gate', 'Valley', 'Light the lamps', 'Late harvest']
        self.assertEqual([row['source'] for row in collector.rows], expected)
        self.assertEqual([row['context']['line'] for row in collector.rows[:2]], [4, 6])
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        output = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': collector.rows[0]['id'], 'translation': '[登上山脊]'},
                                       {'id': collector.rows[1]['id'], 'translation': '沿溪前行'}]})
        self.assertEqual((output / path.name).read_text(encoding='utf-8'),
                         scene.replace('[Climb the ridge]', '[登上山脊]')
                         .replace('}, "Follow the creek"', '}, "沿溪前行"'))

    def test_uncertain_godot3_item_layouts_do_not_expose_metadata_as_captions(self):
        path = self.root / 'items.tscn'
        scene = ('[node name="Odd" type="OptionButton"]\ntext = "Visible caption"\n'
                 'items = [ "Looks valid", null, false, 2, "metadata", "wrong", null, "bad flag", 3, null ]\n'
                 '[node name="Short" type="ItemList"]\nitems = [ "Partial", null ]\n'
                 '[node name="Instance" instance=ExtResource( 1 )]\nitems = [ "Unknown type", null, false ]\n'
                 '[node name="InventoryData" type="Node"]\nitems = [ "Internal code", null, false ]\n'
                 '[node name="Plain" type="OptionButton"]\nitems = [ ]\ntext = "Keep me"\n'
                 '[node name="Custom" type="OptionButton"]\nitems = [ "A route", null, false, 10, null ]\n'
                 'text = "Choose a route"\n')
        path.write_text(scene, encoding='utf-8')
        for major in (3, 4):
            with self.subTest(major=major):
                collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
                file, document = collector.document(path)
                godot.scene_entries(document, collector, file, major)
                expected = ['Visible caption', 'Keep me']
                if major == 3:
                    expected.append('A route')
                self.assertEqual([row['source'] for row in collector.rows], [*expected, 'Choose a route'])
                self.assertEqual([row['kind'] for row in collector.review],
                                 ['godot_menu_items_layout', 'godot_menu_items_layout',
                                  'godot_control_type_required'] if major == 3 else [])

    def test_script_display_data_helpers_and_unresolved_coverage(self):
        source = self.root / 'source'
        source.mkdir()
        helper = ('extends Control\nfunc make_caption(parent, caption: String):\n'
                  '\tvar label = Label.new()\n\tlabel.text = caption\n\treturn label\n')
        script = ('extends Control\n'
                  'const STORY = [{"id": "opening", "title": "The Arrival",\n'
                  '  "body": "Welcome to the village.", "pages": ["A whole paragraph.", "Another paragraph."]}]\n'
                  'const FLAGS = ["opening", "complete"]\n'
                  'const EXTRA = ["A custom narrative with no proven display sink."]\n'
                  'func _ready():\n'
                  '\tmake_caption(self, "Continue")\n'
                  '\tsay("One complete sentence.")\n'
                  '\t$Label.text = ("Available" if flags["ready"] else "Locked")\n'
                  '\t$Label.text = STORY[0]["body"]\n'
                  '\t$Label.text = tr("CATALOG_KEY")\n'
                  '\t$Label.text = """First line\nSecond line"""\n'
                  '\t$Label.text = "# This is visible, not a comment."\n'
                  '\tload("res://scenes/world.tscn")\n'
                  '\t# say("A commented sentence stays untouched.")\n'
                  '\tvar debug = \'set_text("A fake call stays untouched.")\'\n')
        (source / 'helper.gd').write_text(helper, encoding='utf-8')
        path = source / 'story.gd'
        path.write_text(script, encoding='utf-8')
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, text = collector.document(path)
        messages = {}
        candidates = godot.script_entries(text, collector, file, messages, godot.display_wrappers([helper, script]))
        extracted = {row['source_preview'] for row in collector.rows}
        expected = {'The Arrival', 'Welcome to the village.', 'A whole paragraph.', 'Another paragraph.',
                    'Continue', 'One complete sentence.', 'Available', 'Locked',
                    'First line\nSecond line', '# This is visible, not a comment.'}
        self.assertEqual(extracted, expected)
        self.assertIn(('CATALOG_KEY', '', None), messages)
        self.assertTrue(any(item['source'] == 'A custom narrative with no proven display sink.' for item in candidates))
        self.assertFalse(any('commented sentence' in item['source'] for item in candidates))
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        translations = [{'id': row['id'], 'translation': '\u7ee7\u7eed\u6545\u4e8b'}
                        for row in collector.rows if row['source_preview'] == 'Continue']
        output = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output), 'translations': translations})
        changed = (output / 'story.gd').read_text(encoding='utf-8')
        self.assertIn('make_caption(self, "\u7ee7\u7eed\u6545\u4e8b")', changed)
        self.assertIn('"id": "opening"', changed)
        self.assertIn('STORY[0]["body"]', changed)
        self.assertIn('tr("CATALOG_KEY")', changed)
        self.assertEqual(path.read_text(encoding='utf-8'), script)

    def test_ambiguous_helper_names_and_logic_identity(self):
        scripts = ['func label(first, second):\n\tx.text = first\n',
                   'func label(first, second):\n\tx.text = second\n']
        self.assertNotIn('label', godot.display_wrappers(scripts))
        source = self.root / 'source'
        source.mkdir()
        path = source / 'main.gd'
        path.write_text('extends Control\nfunc _ready():\n'
                        '\t$Label.text = catalog["internal lookup"]\n'
                        '\t$Label.text = "Yes" if key == "internal identity" else "No"\n'
                        '\t$Label.text = lookup("An internal lookup key")\n'
                        '\t$Label.text = &"StringNameIdentity"\n'
                        '\t$Label.text = ^"Node/Path"\n', encoding='utf-8')
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, text = collector.document(path)
        candidates = godot.script_entries(text, collector, file, {})
        self.assertEqual({row['source_preview'] for row in collector.rows}, {'Yes', 'No'})
        internal = next(item for item in candidates if item['source'] == 'internal identity')
        self.assertEqual(internal['classification'], 'logic_identity')

    def test_json_dialogue_resources_keep_keys_ids_and_original_bytes(self):
        source = self.root / 'source'
        source.mkdir()
        path = source / 'narrative.json'
        text = ('{ "scenes": [{"id":"intro", "trigger":"start", "title":"The Invitation", '
                '"pages":["A complete opening paragraph.", "An escaped \\"word\\" appears."], '
                '"choices":[{"id":"accept", "text":"Accept the invitation"}]}], '
                '"items":{"key_01":{"name":"Silver Key", "desc":"Opens the garden gate."}}, '
                '"asset":"res://art/scene.png", "internal_names":["An unresolved custom list."] }')
        path.write_text(text, encoding='utf-8')
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        candidates = godot.json_display_entries(document, collector, file)
        extracted = {row['source_preview'] for row in collector.rows}
        self.assertEqual(extracted, {'The Invitation', 'A complete opening paragraph.', 'An escaped "word" appears.',
                                     'Accept the invitation', 'Silver Key', 'Opens the garden gate.'})
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]['path'], ['internal_names', 0])
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        output = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': row['id'], 'translation': '\u5b8c\u6574\u5bf9\u767d'}
                                       for row in collector.rows]})
        built = json.loads((output / 'narrative.json').read_text(encoding='utf-8'))
        self.assertEqual(built['scenes'][0]['id'], 'intro')
        self.assertEqual(built['scenes'][0]['trigger'], 'start')
        self.assertEqual(built['scenes'][0]['choices'][0]['id'], 'accept')
        self.assertEqual(built['scenes'][0]['pages'], ['\u5b8c\u6574\u5bf9\u767d', '\u5b8c\u6574\u5bf9\u767d'])
        self.assertEqual(path.read_text(encoding='utf-8'), text)
        for invalid in ('{"text":"One", "text":"Two"}', '{"text":"One",}', '{"text":"One"} extra'):
            empty = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
            with self.assertRaises(ValueError):
                godot.json_display_entries(invalid, empty, file)
            self.assertEqual(empty.rows, [])

    def test_missing_script_data_resource_becomes_an_adaptation_candidate(self):
        collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
        candidates = godot.script_entries('var data = JSON.parse_string(FileAccess.get_file_as_string("res://content/dialogue.json"))',
                                          collector, 'main.gd', {})
        self.assertEqual(candidates[0]['kind'], 'godot_missing_resource')
        self.assertEqual(candidates[0]['resource'], 'content/dialogue.json')

    def test_explicit_empty_native_workbench_keeps_configuration_and_source(self):
        if not godot.executable():
            self.skipTest('Prepare the pinned Godot resource tool')
        game = self.root / 'empty-game'
        game.mkdir()
        (game / 'project.godot').write_text('config_version=5\n[application]\nrun/main_scene="res://empty.tscn"\n', encoding='utf-8')
        (game / 'empty.tscn').write_text('[gd_scene format=3]\n[node name="Main" type="Node"]\n', encoding='utf-8')
        before = snapshot(game)
        with self.assertRaises(ValueError):
            godot.extract(game, self.root / 'default-empty-work', godot.probe(game), worker, {})
        work = self.root / 'allowed-empty-work'
        result = godot.extract(game, work, godot.probe(game), worker, {'allowEmpty':True})
        self.assertEqual(result['units'], [])
        self.assertEqual(result['files'], 2)
        self.assertTrue(worker.roundtrip({'workspaceDir':str(work)})['byteIdentical'])
        built = self.root / 'empty-built'
        worker.build({'workspaceDir':str(work), 'outputDir':str(built)})
        for file, data in before.items():
            self.assertEqual((built / file).read_bytes(), data)
        self.assertEqual(snapshot(game), before)

    def dialogue_source(self, text, rel='.godot/imported/story.dialogue-abc123.tres'):
        source = self.root / 'source'
        source.mkdir(exist_ok=True)
        path = source / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = text.encode('utf-8')
        path.write_bytes(raw)
        collector = worker.source_native.formats.Collector(source, 'Godot', 'spans', 120)
        file, document = collector.document(path)
        self.assertTrue(godot.dialogue_resource_candidate(document))
        godot.dialogue_resource_entries(document, collector, file)
        return source, path, raw, collector, file

    @staticmethod
    def expected_dialogue_spans(raw, collector, values):
        text = raw.decode('utf-8')
        for unit in sorted(collector.units.values(),
                           key=lambda item: item['targets'][0]['start'], reverse=True):
            start, end = unit['targets'][0]['start'], unit['targets'][0]['end']
            restored = godot.core.restore(values[unit['id']], unit)[0]
            text = text[:start] + json.dumps(restored, ensure_ascii=False) + text[end:]
        return text.encode('utf-8')

    def test_dialogue_resource_import_cache_discovery_and_precise_lines(self):
        self.assertTrue(godot.native_text_document('.godot/imported/story.dialogue-abc123.tres'))
        self.assertTrue(godot.native_text_document('dialogue/story.tres'))
        self.assertFalse(godot.native_text_document('.godot/imported/icon.ctex'))
        self.assertFalse(godot.native_text_document('.godot/editor/project_metadata.cfg'))
        self.assertFalse(godot.native_text_document('.import/story.tres'))
        text = '''[gd_resource type="Resource" script_class="DialogueResource" format=3]

[ext_resource type="Script" uid="uid://dq1" path="res://addons/dialogue_manager/dialogue_resource.gd" id="1_cjyhd"]

[resource]
script = ExtResource("1_cjyhd")
using_states = PackedStringArray()
titles = {
  "after_check": "218",
  "with_text": "TITLES TEXT MUST STAY"
}
character_names = PackedStringArray("Player", "Guide")
text_replacements = {
  "Player": "Narrator"
}
lines = {
  "17": {
    &"id": "17",
    &"next_id": "18",
    &"text": "What happened here?",
    &"type": "dialogue"
  },
  "10": {
    &"id": "10",
    &"character": "Guide",
    &"mutation": { &"expression": Array[Dictionary]([{ &"type": "expression", &"value": "x" }]), &"is_blocking": true },
    &"next_id": "2",
    &"text": "Welcome to the harbor.",
    &"type": "dialogue"
  },
  "103": {
    &"id": "103",
    &"next_id": "104",
    &"tags": PackedStringArray("calm"),
    &"text": "I need to check on Quinn.",
    &"type": "response"
  },
  "169": {
    &"character": "Player",
    &"id": "169",
    &"next_id": "173",
    &"next_sibling_id": "170",
    &"text": "No, I checked, they're not breathing and there's no pulse!",
    &"type": "dialogue"
  },
  "170": {
    &"condition": { &"expression": Array[Dictionary]([{ &"type": "expression" }]) },
    &"id": "170",
    &"next_id": "171",
    &"next_id_after": "173",
    &"text": "CONDITION TEXT MUST STAY",
    &"type": "condition"
  },
  "171": {
    &"id": "171",
    &"mutation": { &"expression": Array[Dictionary]([]) },
    &"text": "MUTATION TEXT MUST STAY",
    &"type": "mutation"
  },
  "172": {
    &"id": "172",
    &"next_id": "173",
    &"text": "GOTO TEXT MUST STAY",
    &"type": "goto"
  },
  "173": {
    &"id": "173",
    &"text": "TITLE TEXT MUST STAY",
    &"type": "title"
  }
}
'''
        _, _, _, collector, file = self.dialogue_source(text)
        rows = collector.rows
        self.assertEqual([(row['source_preview'], row['context']['type'], row['context'].get('character'))
                          for row in rows], [
            ('Welcome to the harbor.', 'dialogue', 'Guide'),
            ('What happened here?', 'dialogue', None),
            ('I need to check on Quinn.', 'response', None),
            ("No, I checked, they're not breathing and there's no pulse!", 'dialogue', 'Player'),
        ])
        self.assertEqual([row['context']['line_id'] for row in rows], ['10', '17', '103', '169'])
        self.assertEqual({row['context']['file'] for row in rows}, {file})
        extracted = {row['source_preview'] for row in rows}
        for hidden in ('TITLES TEXT MUST STAY', 'CONDITION TEXT MUST STAY', 'MUTATION TEXT MUST STAY',
                       'GOTO TEXT MUST STAY', 'TITLE TEXT MUST STAY', '218', 'Narrator', 'calm',
                       'Player', 'Guide'):
            self.assertNotIn(hidden, extracted)
        unit = collector.units[rows[0]['id']]
        self.assertEqual((unit['syntax'], unit['targets'][0]['render']), ('godot_dialogue', 'quoted'))
        fallback = text.replace(' script_class="DialogueResource"', '')
        self.assertTrue(godot.dialogue_resource_candidate(fallback))
        self.assertFalse(godot.dialogue_resource_candidate(fallback.replace('lines = {', 'other = {')))
        self.assertFalse(godot.dialogue_resource_candidate(
            '[gd_resource type="Resource" format=3]\n[resource]\nlines = {\n}\n'))
        _, _, _, fallback_collector, _ = self.dialogue_source(fallback, 'dialogue/fallback.tres')
        self.assertEqual([row['context']['line_id'] for row in fallback_collector.rows],
                         ['10', '17', '103', '169'])

    def test_native_dialogue_context_resolves_only_unique_static_targets_and_keeps_write_spans(self):
        text = '''[gd_resource type="Resource" script_class="DialogueResource" format=3]
[resource]
lines = {
  "50": { &"type": "response", &"text": "Board [b]now[/b].", &"condition": {"expression": []}, &"next_id": "5" },
  "5": { &"type": "goto", &"next_id": "30" },
  "30": { &"type": "dialogue", &"character": "Guide", &"text": "Welcome, [b]friend[/b]." },
  "7": { &"type": "dialogue", &"text": "Dynamic route.", &"next_id": "30", &"next_id_expression": [] },
  "8": { &"type": "dialogue", &"text": "Missing route.", &"next_id": "missing" },
  "9": { &"type": "dialogue", &"text": "Repeated key route.", &"next_id": "42" },
  "42": { &"type": "goto", &"next_id": "30" },
  "42": { &"type": "goto", &"next_id": "30" }
}
'''
        _, path, raw, collector, file = self.dialogue_source(text, 'story/main.tres')
        rows = collector.rows
        by_line = {row['context']['line_id']: row['context'][RAW_CONTEXT] for row in rows}
        self.assertEqual(by_line['50']['edges'], [
            {'kind': 'choice', 'fromRecordKey': '50', 'targetRecordKey': '5'},
            {'kind': 'jump', 'fromRecordKey': '5', 'targetRecordKey': '30'}])
        self.assertEqual(by_line['50']['choice'], {'key': '50', 'conditional': True})
        self.assertEqual(by_line['50']['branchPath'], ['response:50'])
        self.assertEqual(by_line['30']['speaker'], {'namespace': 'godot.dialogue.character',
                                                  'key': 'Guide', 'label': 'Guide', 'scope': 'record'})
        self.assertEqual(by_line['30']['origin'], {'engine': 'godot', 'carrier': file, 'member': file, 'objectKey': 'lines'})
        self.assertEqual([by_line[key]['ordinal'] for key in ('7', '8', '9', '30', '50')], [3, 4, 5, 2, 0])
        for control, field in [('7', 'next_id_expression'), ('8', 'next_id'), ('9', 'next_id')]:
            context = by_line[control]
            self.assertNotIn('edges', context)
            self.assertEqual(context['facts']['edges']['state'], 'unknown')
            self.assertEqual(context['facts']['edges']['locator']['unresolved'][0]['field'], field)
            self.assertEqual(context['facts']['branchPath']['state'], 'unknown')
        self.assertEqual([row['context']['line_id'] for row in rows], ['7', '8', '9', '30', '50'])
        self.assertEqual([row['id'] for row in rows], [f'{file}:{n:05}' for n in range(1, 6)])
        self.assertEqual([row['source_preview'] for row in rows], [
            'Dynamic route.', 'Missing route.', 'Repeated key route.', 'Welcome, [b]friend[/b].', 'Board [b]now[/b].'])
        for row in rows:
            literal = json.dumps(row['source_preview'])
            offset = text.index(literal)
            unit = collector.units[row['id']]
            self.assertEqual(unit['targets'], [godot.formats.span(offset, offset + len(literal), 'quoted')])
            self.assertEqual(list(unit['controls'].values()), ['[b]', '[/b]'] if '[b]' in literal else [])
        work, built = self.root / 'work', self.root / 'built'
        collector.finish(work)
        values = {row['id']: row['translation'].replace('friend', '朋友') for row in rows}
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                      'translations': [{'id': key, 'translation': value} for key, value in values.items()]})
        self.assertEqual((built / file).read_bytes(), self.expected_dialogue_spans(raw, collector, values))
        self.assertEqual(path.read_bytes(), raw)

    def test_native_dialogue_context_reads_conditional_edges_through_non_display_rows(self):
        text = '''[gd_resource type="Resource" script_class="DialogueResource" format=3]
[resource]
lines = {
  "1": { &"type": "dialogue", &"text": "First.", &"next_id": "2" },
  "2": { &"type": "condition", &"condition": {"expression": []}, &"next_id": "3", &"next_sibling_id": "4", &"next_id_after": "5" },
  "3": { &"type": "dialogue", &"text": "When ready." },
  "4": { &"type": "dialogue", &"text": "Otherwise." },
  "5": { &"type": "title" },
  "6": { &"type": "dialogue", &"id": "other", &"text": "Mismatched identity." }
}
'''
        _, _, _, collector, _ = self.dialogue_source(text)
        context = collector.rows[0]['context'][RAW_CONTEXT]
        self.assertEqual([(edge['kind'], edge['targetRecordKey']) for edge in context['edges']], [
            ('next', '2'), ('condition-true', '3'), ('condition-false', '4')])
        self.assertEqual([row['context']['line_id'] for row in collector.rows], ['1', '3', '4', '6'])
        context = collector.rows[-1]['context'][RAW_CONTEXT]
        self.assertNotIn('recordKey', context)
        self.assertEqual(context['facts']['recordKey']['state'], 'unknown')

    def test_native_dialogue_context_routes_unique_literal_response_options(self):
        text = '''[gd_resource type="Resource" script_class="DialogueResource" format=3]
[resource]
lines = {
  "1": { &"type": "response", &"text": "Left.", &"responses": PackedStringArray("1", "2", "3", "5", "5", "missing", "external@2") },
  "2": { &"type": "response", &"text": "Right.", &"next_id": "end" },
  "3": { &"type": "dialogue", &"text": "Plain text." },
  "4": { &"type": "response", &"text": "Unsupported options.", &"responses": get_routes() },
  "5": { &"type": "response", &"text": "Duplicate option." },
  "end": { &"type": "response", &"text": "Not the engine terminator." }
}
'''
        _, _, _, collector, _ = self.dialogue_source(text)
        first, second, _, dynamic, _, _ = (row['context'][RAW_CONTEXT] for row in collector.rows)
        self.assertEqual(first['edges'], [{'kind': 'response-option', 'fromRecordKey': '1', 'targetRecordKey': '2'}])
        self.assertEqual(len(first['facts']['edges']['locator']['unresolved']), 5)
        self.assertNotIn('edges', second)
        self.assertNotIn('edges', dynamic)
        self.assertEqual(dynamic['facts']['edges']['state'], 'unknown')

    def test_native_scene_paths_and_script_methods_keep_separate_boundaries(self):
        scene = ('[gd_scene format=3]\n'
                 '[ext_resource type="Script" path="res://route.gd" id="1"]\n'
                 '[node name="Root" type="Control"]\nscript = ExtResource("1")\n'
                 '[node name="Left" type="Control" parent="."]\n'
                 '[node name="Right" type="Control" parent="."]\n'
                 '[node name="Caption" type="Label" parent="Left"]\ntext = "Left caption"\n'
                 '[node name="Caption" type="Button" parent="Right"]\ntext = "Right caption"\n'
                 '[node name="Caption" type="Label" parent="Missing"]\ntext = "Unproven caption"\n')
        script = ('extends Control\n'
                  'func first():\n\tsay("First line.")\n'
                  'func second():\n\tsay("Second line.")\n')
        collector = worker.source_native.formats.Collector(self.root, 'Godot', 'spans', 120)
        documents = []
        for file, content in [('route.tscn', scene), ('route.gd', script)]:
            path = self.root / file
            path.write_text(content, encoding='utf-8')
            documents.append((path, *collector.document(path)))
        provenance = godot.godot_source_trace.analyze(documents, godot.script_literals, godot.value_at,
                                                      godot.DISPLAY, godot.DISPLAY_CALLS)
        godot.scene_entries(scene, collector, 'route.tscn', 4)
        godot.script_entries(script, collector, 'route.gd', {}, provenance=provenance)
        self.assertEqual([row['source_preview'] for row in collector.rows],
                         ['Left caption', 'Right caption', 'Unproven caption', 'First line.', 'Second line.'])
        left, right, missing, first, second = (row['context'][RAW_CONTEXT] for row in collector.rows)
        self.assertEqual([(item['nodePath'], item['controlType']) for item in (left, right)],
                         [('Left/Caption', 'Label'), ('Right/Caption', 'Button')])
        self.assertNotIn('blockKey', missing)
        self.assertNotIn('nodePath', missing)
        self.assertEqual([(item['scriptPath'], item['method'], item['blockKey']) for item in (first, second)],
                         [('route.gd', 'first', 'method:first'), ('route.gd', 'second', 'method:second')])

    def test_dialogue_resource_escapes_bbcode_and_placeholder_roundtrip(self):
        text = r'''[gd_resource type="Resource" script_class="DialogueResource" format=3]

[ext_resource type="Script" path="res://addons/dialogue_manager/dialogue_resource.gd" id="1"]

[resource]
lines = {
  "1": {
    &"id": "1",
    &"text": "They said \"hello\" and left.\\",
    &"type": "dialogue"
  },
  "2": {
    &"id": "2",
    &"text": "First line\nSecond line",
    &"type": "dialogue"
  },
  "3": {
    &"id": "3",
    &"text": "[shake]Hello[/shake] {{name}}",
    &"type": "response"
  }
}
'''
        _, path, raw, collector, _ = self.dialogue_source(text, 'dialogue/special.tres')
        self.assertEqual([row['source_preview'] for row in collector.rows],
                         ['They said "hello" and left.\\', 'First line\nSecond line',
                          '[shake]Hello[/shake] {{name}}'])
        by_line = {row['context']['line_id']: row for row in collector.rows}
        self.assertEqual(by_line['1']['source'], 'They said "hello" and left.{{CTRL0001}}')
        self.assertEqual(by_line['2']['source'], 'First line{{CTRL0001}}Second line')
        self.assertEqual(by_line['3']['source'], '{{CTRL0001}}Hello{{CTRL0002}} {{CTRL0003}}')
        unit3 = collector.units[by_line['3']['id']]
        self.assertEqual(list(unit3['controls'].values()), ['[shake]', '[/shake]', '{{name}}'])
        self.assertEqual(godot.core.restore('{{CTRL0001}}你好{{CTRL0002}} {{CTRL0003}}', unit3),
                         ['[shake]你好[/shake] {{name}}'])
        with self.assertRaises(ValueError):
            godot.core.restore('{{CTRL0001}}你好{{CTRL0002}} [新] {{CTRL0003}}', unit3)
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        values = {by_line['1']['id']: '他们说"你好"然后离开。{{CTRL0001}}',
                  by_line['2']['id']: '第一行{{CTRL0001}}第二行',
                  by_line['3']['id']: '{{CTRL0001}}你好{{CTRL0002}} {{CTRL0003}}'}
        built = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                      'translations': [{'id': key, 'translation': value} for key, value in values.items()]})
        self.assertEqual((built / 'dialogue/special.tres').read_bytes(),
                         self.expected_dialogue_spans(raw, collector, values))
        self.assertEqual(path.read_bytes(), raw)

    def test_dialogue_resource_variable_length_chinese_writeback_and_reread(self):
        text = ('[gd_resource type="Resource" script_class="DialogueResource" format=3]\r\n'
                '[ext_resource type="Script" path="res://addons/dialogue_manager/dialogue_resource.gd" id="1"]\r\n'
                '[resource]\r\n'
                'titles = { "route": "3" }\r\n'
                'character_names = PackedStringArray("Hero")\r\n'
                'lines = {\r\n'
                '  "3": { &"id": "3", &"next_id": "4", &"text": "A long English sentence.", &"type": "dialogue" },\r\n'
                '  "1": { &"id": "1", &"character": "Hero", &"text": "Hi", &"type": "dialogue" },\r\n'
                '  "2": { &"id": "2", &"tags": PackedStringArray("calm"), &"text": "abc", &"type": "response" },\r\n'
                '  "9": { &"id": "9", &"type": "mutation", &"mutation": { &"expression": Array[Dictionary]([]) } }\r\n'
                '}\r\n')
        _, path, raw, collector, _ = self.dialogue_source(text)
        by_line = {row['context']['line_id']: row for row in collector.rows}
        self.assertEqual([row['context']['line_id'] for row in collector.rows], ['1', '2', '3'])
        values = {by_line['1']['id']: '你好', by_line['2']['id']: '中', by_line['3']['id']: '短'}
        self.assertGreater(len('你好'.encode('utf-8')), len('Hi'.encode('utf-8')))
        self.assertEqual(len('中'.encode('utf-8')), len('abc'.encode('utf-8')))
        self.assertLess(len('短'.encode('utf-8')), len('A long English sentence.'.encode('utf-8')))
        work = self.root / 'work'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        built = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                      'translations': [{'id': key, 'translation': value} for key, value in values.items()]})
        built_path = built / '.godot/imported/story.dialogue-abc123.tres'
        self.assertEqual(built_path.read_bytes(), self.expected_dialogue_spans(raw, collector, values))
        reread = worker.source_native.formats.Collector(built, 'Godot', 'spans', 120)
        file, document = reread.document(built_path)
        godot.dialogue_resource_entries(document, reread, file)
        self.assertEqual([(row['context']['line_id'], row['source_preview']) for row in reread.rows],
                         [('1', '你好'), ('2', '中'), ('3', '短')])
        self.assertEqual(path.read_bytes(), raw)

    def test_dialogue_tag_collections_preserve_existing_ids_and_variant_syntax(self):
        text = r'''[gd_resource type="Resource" script_class="DialogueResource" format=3]
[resource]
lines = {
  "2": { &"type": "response", &"text": "Leave", &"tags": [
      'hover_caption=Hold the bell', "flag", "speaker_id=hero_01", "state=active",
      "asset=res://Audio Files/bell.ogg", "expr=left - right", "name=Alba",
      "switch=isReady", "volume=0.75", "bool=false", "code=signal.emit()", "expr=a and b",
      {"nested": "other=Never select this."}, &"other=Keep this reference."] },
  "1": { &"character": "Herald", &"type": "dialogue", &"text": "Stay",
      &"tags": PackedStringArray("flag", "alt_prompt  =  Wait, {{traveler}}!  ",
                                 "urgent_label=Hurry…", "other=gate.opened") },
  "3": { &"type": "dialogue", &"text": "Return", &"tags": {
      &"long_form": "Say \"hello\" again.\nRight now!", "sequence": "check_count",
      "config": Vector2(4, 8), "reference": &"Keep this identifier!" } },
  "4": { &"type": "response", &"text": "Again", &"tags": Array[String](["alt_prompt=Try again?"]) },
  "5": { &"type": "condition", &"text": "Internal", &"tags": ["alt_prompt=Condition only."] }
}
'''.replace('\n', '\r\n')
        _, path, raw, collector, file = self.dialogue_source(text)
        regular, tags = collector.rows[:4], collector.rows[4:]
        self.assertEqual([(r['id'], r['kind'], r['source_preview']) for r in regular], [
            (file + ':00001', 'dialogue', 'Stay'), (file + ':00002', 'choice', 'Leave'),
            (file + ':00003', 'dialogue', 'Return'), (file + ':00004', 'choice', 'Again')])
        self.assertEqual(regular[0]['context']['character'], 'Herald')
        self.assertEqual([(r['context']['line_id'], r['context']['tag'], r['source_preview']) for r in tags], [
            ('1', 'alt_prompt', 'Wait, {{traveler}}!'), ('1', 'urgent_label', 'Hurry…'),
            ('2', 'hover_caption', 'Hold the bell'), ('3', 'long_form', 'Say "hello" again.\nRight now!'),
            ('4', 'alt_prompt', 'Try again?')])
        work, output = self.root / 'work', self.root / 'output'
        collector.finish(work)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        values = ['{{CTRL0001}}，请在这儿稍等片刻！', '快！', "请轻轻拉响'钟'。", '请说"你好"。{{CTRL0001}}就在现在！',
                  '愿意重新试一次吗？']
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': row['id'], 'translation': value} for row, value in zip(tags, values)]})
        # Independently compare the complete file, including CRLF, commas, keys, escaping and untouched rows.
        expected = text.replace('Wait, {{traveler}}!', '{{traveler}}，请在这儿稍等片刻！').replace('Hurry…', '快！')
        expected = expected.replace('Hold the bell', r"请轻轻拉响\'钟\'。").replace('Try again?', values[-1])
        expected = expected.replace(r'Say \"hello\" again.\nRight now!', r'请说\"你好\"。\n就在现在！')
        self.assertEqual((output / file).read_bytes(), expected.encode('utf-8'))
        self.assertEqual(path.read_bytes(), raw)
        reread = godot.formats.Collector(output, 'Godot', 'spans', 120)
        _, document = reread.document(output / file)
        godot.dialogue_resource_entries(document, reread, file)
        self.assertEqual([r['id'] for r in reread.rows], [r['id'] for r in collector.rows])
        self.assertEqual([r['source'] for r in reread.rows], [r['source'] for r in regular] + values)

    def test_dialogue_tag_escaped_controls_keep_their_original_resource_spelling(self):
        before = r"The clock won\\\'t turn \u007b\u007bwheel}}.\nTry twice!"
        text = ('[gd_resource script_class="DialogueResource"]\n[resource]\nlines = {\n'
                ' "8": { &"type": "dialogue", &"text": "Hold.", &"tags": ['
                '"width=1920 x 1080", "mode=RGBA 8 bit", "size=12 pt serif", "type=item as Node", '
                '"logic=left; right", "x=Wait; the handle is stuck!", "y=' + before + '"] }\n}\n')
        _, path, raw, collector, file = self.dialogue_source(text)
        self.assertEqual([r['source'] for r in collector.rows], [
            'Hold.', 'Wait; the handle is stuck!', 'The clock won{{CTRL0001}}t turn {{CTRL0002}}.{{CTRL0003}}Try twice!'])
        work, output = self.root / 'work', self.root / 'output'
        collector.finish(work)
        translated = '再试{{CTRL0001}}一下{{CTRL0002}}{{CTRL0003}}就好了！'
        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                      'translations': [{'id': collector.rows[-1]['id'], 'translation': translated}]})
        after = r"再试\\\'一下\u007b\u007bwheel}}\n就好了！"
        self.assertEqual((output / file).read_bytes(), raw.replace(before.encode(), after.encode()))
        self.assertEqual(path.read_bytes(), raw)
        reread = godot.formats.Collector(output, 'Godot', 'spans', 120)
        _, document = reread.document(output / file)
        godot.dialogue_resource_entries(document, reread, file)
        self.assertEqual(reread.rows[-1]['id'], collector.rows[-1]['id'])
        self.assertEqual(reread.rows[-1]['source'], translated)

    def test_chapter_pack_mounts_imported_dialogue_resource(self):
        game, source = self.root / 'game', self.root / 'native'
        game.mkdir()
        source.mkdir()
        archive = 'story.pck'
        (source / 'main.gd').write_text(
            'extends Node\nfunc _ready():\n\tProjectSettings.load_resource_pack("' + archive + '")\n',
            encoding='utf-8')
        member = '.godot/imported/story.dialogue-abc123.tres'
        payload = ('[gd_resource type="Resource" script_class="DialogueResource" format=3]\n'
                   '[resource]\nlines = {\n  "1": { &"id": "1", &"text": "Mounted.", &"type": "dialogue" }\n}\n').encode('utf-8')
        simple_pack(game / archive, {member: payload, 'sound.ogg': b'opaque'})
        main_index = {'entries': [{'file': 'project.godot'}], 'version': [4, 4, 1], 'removed': []}
        members, remaps, issues, selected, catalogs = godot.chapter_sources(
            game, source, main_index, [archive], worker, game_files=[archive])
        self.assertEqual(members, {archive: [member]})
        self.assertEqual((remaps, issues, catalogs), ({}, [], {}))
        self.assertEqual(selected, [archive])
        self.assertEqual((source / member).read_bytes(), payload)


RUNTIME = os.environ.get('PINHAO_TEST_GODOT')
if not RUNTIME:
    candidate = worker.ROOT / 'local/dependencies/godot/Godot_v4.4.1-stable_win64.exe'
    RUNTIME = str(candidate) if candidate.is_file() else None


class GodotRuntimeFixture:
    VERSION = '4.4.1'
    RUNTIME = RUNTIME

    def setUp(self):
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=parent)
        self.root = Path(self.temp.name)
        self.game = self.root / 'game'
        self.game.mkdir()
        self.source = self.root / 'source'
        self.source.mkdir()
        self.major = int(self.VERSION[0])
        self.pack_format = 2 if self.major >= 4 else 1 if self.major == 3 else 0
        config = 'config_version=' + ('5' if self.major >= 4 else '4') + '\n[application]\nconfig/name="Neutral"\nrun/main_scene="res://main.tscn"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n'
        (self.source / 'project.godot').write_text(config, encoding='utf-8')
        if self.major == 2:
            (self.source / 'project.godot').unlink()
            (self.source / 'engine.cfg').write_text('[application]\nname="Neutral"\nmain_scene="res://main.tscn"\n', encoding='utf-8')
        scene = '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Control"]\nscript = ExtResource("1")\n[node name="Label" type="Label" parent="."]\ntext = "Whole scene text"\n'
        if self.major <= 3:
            scene = scene.replace('format=3', 'format=2').replace('id="1"', 'id=1').replace('ExtResource("1")', 'ExtResource(1)')
        if self.major == 2:
            scene = scene.replace('format=2', 'format=1').replace('script =', 'script/script =')
        (self.source / 'main.tscn').write_text(scene, encoding='utf-8')
        font_check = '$Label.get_theme_font("font").has_char(20013)' if self.major >= 4 else '$Label.get_font("font") is DynamicFont and $Label.get_font("font").font_data.font_path == "res://.pinhao/font.ttf"'
        script = 'extends Control\nfunc _ready():\n\tprint("PINHAO_SCENE=", $Label.text)\n\tprint("PINHAO_DYNAMIC=", tr("Dynamic greeting"))\n\tprint("PINHAO_FONT=", ' + font_check + ')\n\tget_tree().quit()\n'
        title = 'Globals.get("application/name")' if self.major == 2 else 'ProjectSettings.get_setting("application/config/name")'
        script = script.replace('func _ready():\n', 'func _ready():\n\tprint("PINHAO_TITLE=", ' + title + ')\n')
        if self.major == 2:
            script = script.replace('$Label', 'get_node("Label")').replace(' is DynamicFont', ' extends DynamicFont').replace('get_node("Label").text', 'get_node("Label").get_text()').replace('.font_data.font_path', '.get_font_data().get_font_path()')
            script = script.replace('\tprint("PINHAO_FONT=",', '\tcall_deferred("_finish")\nfunc _finish():\n\tprint("PINHAO_FONT=",')
        texture = 'res://.pinhao/images/' + hashlib.sha256(b'picture.png').hexdigest()[:20] + '.tres'
        check = 'FileAccess.file_exists(' + json.dumps(texture) + ')' if self.major >= 4 else 'File.new().file_exists(' + json.dumps(texture) + ')'
        image = 'get_image()' if self.major >= 4 else 'get_data()'
        script = script.replace('\tget_tree().quit()', '\tif ' + check + ':\n\t\tvar texture = load("res://picture.png")\n\t\tprint("PINHAO_IMAGE=", texture.' + image + '.get_pixel(0, 0).g > 0.9)\n\tget_tree().quit()')
        if self.major == 3:
            script = script.replace('\t\tprint("PINHAO_IMAGE=", texture.get_data().get_pixel(0, 0).g > 0.9)', '\t\tvar pixels = texture.get_data()\n\t\tpixels.lock()\n\t\tprint("PINHAO_IMAGE=", pixels.get_pixel(0, 0).g > 0.9)\n\t\tpixels.unlock()')
        if self.major >= 4:
            script = script.replace('\tget_tree().quit()',
                                    '\tvar data = JSON.parse_string(FileAccess.get_file_as_string("res://content/story.json"))\n'
                                    '\tvar story_title = Label.new()\n'
                                    '\tvar story_body = Label.new()\n'
                                    '\tadd_child(story_title)\n'
                                    '\tadd_child(story_body)\n'
                                    '\tstory_title.position.y = 40\n'
                                    '\tstory_body.position.y = 80\n'
                                    '\tstory_title.text = data["title"]\n'
                                    '\tstory_body.text = data["pages"][0]\n'
                                    '\tprint("PINHAO_JSON_TITLE=", story_title.text)\n'
                                    '\tprint("PINHAO_JSON_BODY=", story_body.text)\n'
                                    '\tprint("PINHAO_HELPER=", message_caption("A helper label"))\n'
                                    '\tget_tree().quit()')
            script += ('func message_caption(value):\n\tvar label = Label.new()\n\tlabel.text = value\n'
                       '\tvar result = label.text\n\tlabel.free()\n\treturn result\n')
        (self.source / 'main.gd').write_text(script, encoding='utf-8')
        self.resources = self.root / 'resources'
        self.resources.mkdir()
        if self.major >= 4:
            (self.resources / 'content').mkdir()
            (self.resources / 'content/story.json').write_text(
                '{"id":"story_01", "title":"The Invitation", "pages":["Whole JSON paragraph."]}', encoding='utf-8')
        (self.resources / 'picture.png').write_bytes(png(0, 0, 255))
        for name, payload in {'save/private.json': b'{"personal":"private save"}',
                              'PinHao-assist-session.json': b'{"token":"neutral-private-session"}',
                              'img/save/template.bin': b'authored static resource',
                              'cache/story.bin': b'authored static cache'}.items():
            target = self.resources / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(payload)
        (self.resources / '.godot/exported').mkdir(parents=True)
        maker = 'extends SceneTree\nfunc _initialize():\n\tvar destination = OS.get_cmdline_user_args()[0]\n\tassert(ResourceSaver.save(load("res://main.tscn"), destination + "/.godot/exported/main.scn") == OK)\n\tassert(ProjectSettings.save_custom(destination + "/project.binary") == OK)\n\tquit()\n'
        if self.major <= 3:
            maker = maker.replace('_initialize', '_init').replace('OS.get_cmdline_user_args()[0]', 'OS.get_cmdline_args()[OS.get_cmdline_args().size() - 1]').replace('ResourceSaver.save(load("res://main.tscn"), destination + "/.godot/exported/main.scn")', 'ResourceSaver.save(destination + "/.godot/exported/main.scn", load("res://main.tscn"))')
        if self.major == 2:
            maker = maker.replace('OS.get_cmdline_args()[OS.get_cmdline_args().size() - 1]', json.dumps(self.resources.as_posix(), ensure_ascii=False)).replace('ProjectSettings.save_custom(destination + "/project.binary")', 'Globals.save_custom(destination + "/engine.cfb")')
            maker = maker.replace('\tassert(Globals.save_custom', '\tGlobals.set("remap/all", StringArray(["res://main.tscn", "res://.godot/exported/main.scn", "res://main.gd", "res://main.gdc"]))\n\tassert(Globals.save_custom')
            maker = maker.replace('\tassert(Globals.save_custom', '\tGlobals.set_persisting("remap/all", true)\n\tassert(Globals.save_custom')
        (self.source / 'make.gd').write_text(maker, encoding='utf-8')
        self.engine('--headless', '--path', str(self.source), '--script', 'res://make.gd', *(['--', str(self.resources)] if self.major >= 3 else []))
        godot.run(godot.executable(), ['--compile=' + str(self.source / 'main.gd'), '--bytecode=' + self.VERSION, '--output=' + str(self.resources)])
        (self.resources / 'main.tscn.remap').write_text('[remap]\npath="res://.godot/exported/main.scn"\n', encoding='utf-8')
        (self.resources / 'main.gd.remap').write_text('[remap]\npath="res://main.gdc"\n', encoding='utf-8')
        # A binary-only copy is the actual input; the workbench never sees source files.
        shutil.copyfile(self.RUNTIME, self.game / 'Neutral.exe')
        (self.game / 'save').mkdir()
        (self.game / 'save/slot.save').write_bytes(b'private fixture')

    def tearDown(self):
        cleanup_temporary(self.temp)

    def engine(self, *args):
        switches = {'--headless': '-nowindow', '--main-pack': '-main_pack', '--path': '-path', '--script': '-s'} if self.major == 2 else {'--headless': '--no-window'} if self.major == 3 else {}
        args = [switches.get(arg, arg) for arg in args]
        result = subprocess.run([self.RUNTIME, *args], capture_output=True, timeout=60,
                                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        output = self.decode(result.stdout + result.stderr)
        self.assertEqual(result.returncode, 0, output)
        self.assertNotIn('SCRIPT ERROR:', output)
        self.assertNotIn('Parse Error:', output)
        return output

    def decode(self, raw):
        try:
            return raw.decode('utf-8')
        except UnicodeDecodeError:
            return raw.decode('mbcs' if os.name == 'nt' else 'utf-8', errors='replace')


@unittest.skipUnless(RUNTIME and godot.executable(), 'Godot runtime and GDRETools enable native acceptance')
class GodotRuntimeAcceptance(GodotRuntimeFixture, unittest.TestCase):
    def pipeline(self, embedded=False, image_overlay=False, text_overlay=False):
        pack = self.game / ('Neutral.exe' if embedded else 'Neutral.pck')
        args = ['--pck-create=' + str(self.resources), '--pck-version=' + str(self.pack_format), '--pck-engine-version=' + self.VERSION, '--output=' + str(pack)]
        if embedded:
            # Input and output executables are separate files.
            pack = self.game / 'Embedded.exe'
            standalone = self.root / 'original.pck'
            args[-1] = '--output=' + str(standalone)
            godot.run(godot.executable(), args)
            godot.embed_pack(self.game / 'Neutral.exe', standalone, pack)
            (self.game / 'Neutral.exe').unlink()
        else:
            godot.run(godot.executable(), args)
        original = snapshot(self.game)
        self.assertIn('PINHAO_DYNAMIC=Dynamic greeting', self.engine('--headless', '--main-pack', str(pack)))
        info = godot.probe(self.game)
        self.assertEqual(info['support'], godot.READY)
        work = self.root / 'work'
        result = godot.extract(self.game, work, info, worker, {})
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        words = {'Whole scene text': '\u6574\u53e5\u573a\u666f\u6587\u5b57', 'Dynamic greeting': '\u52a8\u6001\u95ee\u5019', 'Neutral': '\u4e2d\u6027\u6d4b\u8bd5'}
        if self.major >= 4:
            words.update({'The Invitation': '\u9080\u8bf7', 'Whole JSON paragraph.': '\u5b8c\u6574\u6570\u636e\u6bb5\u843d\u3002',
                          'A helper label': '\u81ea\u5b9a\u4e49\u6807\u7b7e'})
        translations = [{'id': row['id'], 'translation': words[row['source']]}
                        for row in result['units'] if row['source'] in words]
        self.assertEqual(len(translations), len(words))
        built = self.root / 'built'
        worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': translations})
        output = self.root / 'output'
        font = worker.ROOT / 'local/runtime/fonts/LXGWWenKai-Regular.ttf'
        self.assertTrue(font.is_file())
        args = {'gameDir': str(self.game), 'workspaceDir': str(work), 'buildDir': str(built),
                'outputDir': str(output), 'fontPath': str(font)}
        sealed = snapshot(built)
        if text_overlay:
            overlay = self.root / 'text-overlay'
            rows = []
            for rel, before, after in (
                    ('main.gd', '\u81ea\u5b9a\u4e49\u6807\u7b7e', '\u8865\u5145\u6807\u7b7e'),
                    ('content/story.json', '\u5b8c\u6574\u6570\u636e\u6bb5\u843d\u3002', '\u8865\u5145\u6570\u636e\u6bb5\u843d\u3002')):
                original_bytes = (built / rel).read_bytes()
                target = overlay / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(original_bytes.decode('utf-8').replace(before, after), encoding='utf-8')
                rows.append({'file': rel, 'sha256': worker.digest_file(target),
                             'sourceHash': hashlib.sha256(original_bytes).hexdigest()})
            args.update(adapterOverlayDir=str(overlay), adapterOverlayFiles=rows)
        if image_overlay:
            overlay = self.root / 'overlay'
            overlay.mkdir()
            (overlay / 'picture.png').write_bytes(png(0, 255, 0))
            args.update(assetOverlayDir=str(overlay), assetOverlayFiles=[{'file': 'picture.png', 'sha256': worker.digest_file(overlay / 'picture.png'), 'sourceHash': worker.digest_file(self.resources / 'picture.png')}])
        result = godot.assemble(args, worker)
        launcher = 'Embedded.exe' if embedded else 'Neutral.exe'
        assert_release_notes(self, output, '本汉化成果由拼好汉化免费分享。\n切勿付费购买；如已付款，请联系交易平台申请退款。\n'
                             f'启动 {launcher} 即可游玩。')
        self.assertFalse(result['sourceOnly'])
        self.assertFalse((output / 'save').exists())
        members = {entry['file'] for entry in godot.pack_index(output / result['pack'])['entries']}
        self.assertNotIn('save/private.json', members)
        self.assertNotIn('PinHao-assist-session.json', members)
        self.assertIn('img/save/template.bin', members)
        self.assertIn('cache/story.bin', members)
        output_text = self.engine('--headless', '--main-pack', str(output / result['pack']))
        self.assertIn('PINHAO_SCENE=\u6574\u53e5\u573a\u666f\u6587\u5b57', output_text)
        self.assertIn('PINHAO_DYNAMIC=\u52a8\u6001\u95ee\u5019', output_text)
        self.assertIn('PINHAO_TITLE=\u4e2d\u6027\u6d4b\u8bd5', output_text)
        if self.major >= 4:
            self.assertIn('PINHAO_JSON_TITLE=\u9080\u8bf7', output_text)
            self.assertIn('PINHAO_JSON_BODY=' + ('\u8865\u5145' if text_overlay else '\u5b8c\u6574') + '\u6570\u636e\u6bb5\u843d\u3002', output_text)
            self.assertIn('PINHAO_HELPER=' + ('\u8865\u5145\u6807\u7b7e' if text_overlay else '\u81ea\u5b9a\u4e49\u6807\u7b7e'), output_text)
        self.assertIn('pinhao_font=true', output_text.lower())
        if image_overlay:
            self.assertIn('pinhao_image=true', output_text.lower())
            self.assertFalse((output / 'picture.png').exists())
            self.assertEqual(result['imageFiles'], 1)
        # The generated game also starts itself without a workbench or --main-pack.
        launched = subprocess.run([result['launchPath'], '--headless' if self.major >= 4 else '--no-window' if self.major == 3 else '-nowindow'], cwd=output, capture_output=True, timeout=60,
                                  creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        launched_text = self.decode(launched.stdout + launched.stderr)
        self.assertEqual(launched.returncode, 0, launched_text)
        self.assertIn('PINHAO_DYNAMIC=\u52a8\u6001\u95ee\u5019', launched_text)
        self.assertEqual(snapshot(self.game), original)
        self.assertEqual(snapshot(built), sealed)
        if text_overlay:
            self.assertEqual(result['adapterFiles'], 2)
        return work, built

    def test_external_pack_game(self):
        self.pipeline()

    def test_embedded_pack_game(self):
        self.pipeline(embedded=True)

    def test_native_png_resource_overlay(self):
        self.pipeline(image_overlay=True)

    def test_native_text_and_png_overlay_preserve_sealed_build(self):
        if self.major < 4:
            self.skipTest('JSON fixture and text overlay assertions use Godot 4')
        self.pipeline(image_overlay=True, text_overlay=True)


@unittest.skipUnless(RUNTIME and godot.executable(), 'Godot 4 and GDRETools enable compiled chapter acceptance')
class Godot4ChapterAcceptance(GodotRuntimeFixture, unittest.TestCase):
    def test_chapter_catalogs_open_on_use_and_report_the_original_member_on_failure(self):
        archive = 'chapters/story.pck'
        menu = ('[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n'
                '[node name="Menu" type="Control"]\nscript = ExtResource("1")\n'
                '[node name="Board" type="Button" parent="."]\n'
                '[connection signal="pressed" from="Board" to="." method="open_hall"]\n')
        script = ('extends Control\nfunc _ready():\n'
                  f'\tProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("{archive}"))\n'
                  'func open_hall():\n\tget_tree().change_scene_to_file("res://hall.tscn")\n')
        simple_pack(self.game / 'Neutral.pck', {'project.godot': (self.source / 'project.godot').read_bytes(),
                                                'main.tscn': menu.encode(), 'main.gd': script.encode()})
        hall = ('[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://hall.gd" id="1"]\n'
                '[node name="Hall" type="Label"]\nscript = ExtResource("1")\n')
        action = ('extends Label\nfunc _ready():\n\tTranslationServer.add_translation(load("res://i18n/hall.po"))\n'
                  '\tTranslationServer.add_translation(load("res://i18n/damaged.mo"))\n'
                  '\tTranslationServer.add_translation(load("res://i18n/damaged.translation"))\n\ttext = tr("BOARD")\n')
        table = b'msgid ""\nmsgstr ""\n"Language: fr\\n"\nmsgid "BOARD"\nmsgstr "La derniere rame"\n'
        (self.game / 'chapters').mkdir()
        simple_pack(self.game / archive, {'hall.tscn': hall.encode(), 'hall.gd': action.encode(),
                    'i18n/hall.po': table, 'i18n/damaged.mo': b'unknown', 'i18n/unused.mo': b'also unknown',
                    'i18n/damaged.translation': b'damaged', 'i18n/unused.translation': b'unloaded'})
        work = self.root / 'work'
        result = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})
        row, = [u for u in result['units'] if u['source'] == 'La derniere rame']
        self.assertEqual((row['file'], row['context']['carrier']), ('i18n/hall.po', archive))
        issues = [(i['members'], i['reasonKind']) for i in result['reviewItems'] if i.get('file') == archive]
        self.assertCountEqual(issues, [(['i18n/damaged.mo'], 'godot_mo_unresolved'),
                                      (['i18n/damaged.translation'], 'godot_compiled_translation_unresolved')])
        native = Path(worker.native.read(work / 'technical/product-source.json')['nativeSource'])
        for name in ('i18n/unused.mo', 'i18n/unused.translation'):
            self.assertFalse((native / name).exists())
            entry, = [r for r in result['coverage']['resources'] if r['file'] == name]
            self.assertEqual((entry['archive'], entry['units']), (archive, 0))

    def test_nested_player_pack_rebuilds_in_original_folder_and_preserves_an_unloaded_namesake(self):
        archive = 'chapters/part2.pck'
        loader = ('extends Node\nfunc _ready():\n'
                  f'\tif ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("{archive}")):\n'
                  '\t\tvar label = load("res://episode/rail.tscn").instantiate()\n'
                  '\t\tadd_child(label)\n\t\tprint("PLAYER_LABEL ", label.text)\n\tget_tree().quit()\n')
        menu = (b'[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n'
                b'[node name="Menu" type="Node"]\nscript = ExtResource("1")\n')
        simple_pack(self.game / 'Neutral.pck', {'project.godot': (self.source / 'project.godot').read_bytes(),
                    'main.tscn': menu, 'main.gd': loader.encode(),
                    'unused.gd': loader.replace(archive, 'draft/part2.pck').encode()})
        scene = '[gd_scene format=3]\n[node name="Station" type="Label"]\ntext = "%s"\n'
        names = {'chapters': 'Wait for the last train.', 'draft': 'Unpublished scene.', 'saves': 'Private text.'}
        for folder, text in names.items():
            (self.game / folder).mkdir()
            simple_pack(self.game / folder / 'part2.pck',
                        {'episode/rail.tscn': (scene % text).encode(), 'episode/sound.ogg': b'opaque sound'})
        work, built, out = [self.root / name for name in ('work', 'built', 'output')]
        original = (self.game / archive).read_bytes()
        rows = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work)})['units']
        selected = [row for row in rows if row['source'] in names.values()]
        self.assertEqual([(r['source'], r['context']['carrier']) for r in selected], [(names['chapters'], archive)])
        worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                      'translations': [{'id': selected[0]['id'], 'translation': '请等候末班列车。'}]})
        result = worker.assemble({'gameDir': str(self.game), 'workspaceDir': str(work),
                                  'buildDir': str(built), 'outputDir': str(out), 'share': False})
        self.assertEqual(result['localizedChapterPacks'], [archive])
        self.assertEqual((self.game / archive).read_bytes(), original)
        self.assertEqual((out / 'draft/part2.pck').read_bytes(), (self.game / 'draft/part2.pck').read_bytes())
        self.assertFalse((out / 'saves/part2.pck').exists())
        self.assertNotIn('episode/rail.tscn', [row['file'] for row in godot.pack_index(out / 'Neutral.pck')['entries']])
        display = subprocess.run([str(out / 'Neutral.exe'), '--headless', '--main-pack', str(out / 'Neutral.pck'),
                                  '--log-file', str(self.root / 'chapter.log')], cwd=out, capture_output=True, timeout=30)
        self.assertEqual(display.returncode, 0, self.decode(display.stderr))
        self.assertIn('PLAYER_LABEL 请等候末班列车。', self.decode(display.stdout))

    def test_extracts_dialogue_from_a_loaded_compiled_chapter(self):
        scene = 'chapter/tower.tscn'
        compiled = '.godot/exported/main.scn'
        episode = self.root / 'episode'
        (episode / 'chapter').mkdir(parents=True)
        (episode / compiled).parent.mkdir(parents=True)
        shutil.copyfile(self.resources / 'main.tscn.remap', episode / (scene + '.remap'))
        shutil.copyfile(self.resources / compiled, episode / compiled)
        menu = self.root / 'menu'
        menu.mkdir()
        shutil.copyfile(self.source / 'project.godot', menu / 'project.godot')
        (menu / 'main.tscn').write_bytes((self.source / 'main.tscn').read_bytes().replace(
            b'Whole scene text', b'Open the tower'))
        loader = ('extends Control\nfunc _ready():\n'
                  '\tif scene_file_path == "res://main.tscn" and ProjectSettings.load_resource_pack("episode.pck"):\n'
                  f'\t\tget_tree().change_scene_to_file.call_deferred("res://{scene}")\n')
        (menu / 'main.gd').write_text(loader, encoding='utf-8')
        for directory, name in ((menu, 'Neutral.pck'), (episode, 'episode.pck')):
            godot.run(godot.executable(), ['--pck-create=' + str(directory), '--pck-version=2',
                      '--pck-engine-version=' + self.VERSION, '--output=' + str(self.game / name)])
        result = worker.extract({'gameDir': str(self.game), 'workspaceDir': str(self.root / 'work')})
        row, = [row for row in result['units'] if row['source'] == 'Whole scene text']
        self.assertEqual(row['file'], scene)
        origin = row['context'][RAW_CONTEXT]['origin']
        self.assertEqual((origin['carrier'], origin['member']), ('episode.pck', compiled))
        row, = [row for row in result['units'] if row['source'] == 'Open the tower']
        self.assertEqual(row['file'], 'main.tscn')
        origin = row['context'][RAW_CONTEXT]['origin']
        self.assertEqual((origin['carrier'], origin['member']), ('Neutral.pck', 'main.tscn'))
        owners = [row.get('archive') for row in result['coverage']['resources'] if row['file'] == scene]
        self.assertEqual(owners, ['episode.pck'])


GODOT3 = worker.ROOT / 'local/dependencies/godot3/Godot_v3.6.1-stable_win64.exe'


@unittest.skipUnless(GODOT3.is_file() and godot.executable(), 'Godot 3 runtime enables legacy native acceptance')
class Godot3RuntimeAcceptance(GodotRuntimeAcceptance):
    VERSION = '3.6.1'
    RUNTIME = str(GODOT3)


GODOT2 = worker.ROOT / 'local/dependencies/godot2/Godot_v2.1.6-stable_win64.exe'


@unittest.skipUnless(GODOT2.is_file() and godot.executable(), 'Godot 2 runtime enables legacy native acceptance')
class Godot2RuntimeAcceptance(GodotRuntimeAcceptance):
    VERSION = '2.1.6'
    RUNTIME = str(GODOT2)


if __name__ == '__main__':
    unittest.main()
