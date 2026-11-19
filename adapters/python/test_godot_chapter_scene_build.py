import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import worker
import godot_chapter_scene_build as writer
import godot_direct_scene as direct
import godot_native as godot
from test_godot_native import simple_pack


class GodotSceneOwnerWrite(unittest.TestCase):
    def setUp(self):
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(exist_ok=True, parents=True)
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(dir=parent)))
        self.enterContext(patch.dict(os.environ, APPDATA=str(self.root), LOCALAPPDATA=str(self.root)))
        self.stage = self.root / 'stage'
        self.stage.mkdir()
        self.carrier = 'night.pck'
        self.member = 'rooms/start.scn'
        self.editable = direct._editable_name(self.member, self.carrier)
        self.scene = '[gd_scene format=2]\n\n[node name="Story" type="Label"]\n\ntext = "Day"\n'
        self.pending = self.stage / self.editable
        self.pending.parent.mkdir(parents=True)
        self.pending.write_text(self.scene, encoding='utf-8')
        self.binding = {'original': self.member, 'archive': self.carrier, 'editable': self.editable,
                        'editableSha256': worker.digest_file(self.pending), 'binaryOverride': True}
        self.info = {'archives': ['game.pck'], 'sourceFiles': {self.carrier: ''},
                     'godot': {'directScenes': [self.binding]}}
        self.manifest = {'files': {self.editable: {'sha256': self.binding['editableSha256']}}}

    def prepare(self, binary):
        self.binding['originalSha256'] = hashlib.sha256(binary).hexdigest()
        simple_pack(self.root / self.carrier, {self.member: binary, 'music.ogg': b'unchanged'}, 1, 3)

    def stage_edits(self, changes=None):
        owners = {} if changes is None else changes
        writer.stage_scene_edits(self.root, self.stage, self.root / 'chapters', {'res://' + self.editable},
                                 self.info, self.manifest, owners, worker)
        return owners

    def test_existing_baseline_skips_encoding_and_creates_no_chapter(self):
        self.prepare(b'original bytes')
        self.assertEqual(self.stage_edits(), {})
        self.assertFalse(self.pending.exists())

    def test_crossed_binding_and_foreign_baseline_are_rejected(self):
        self.prepare(b'original bytes')
        self.pending.write_text('changed text', encoding='utf-8')
        self.binding['archive'] = 'game.pck'
        self.info['sourceFiles']['game.pck'] = ''
        with self.assertRaisesRegex(worker.WorkerError, '基线不匹配'):
            self.stage_edits()
        self.binding['archive'] = self.carrier
        self.binding['originalSha256'] = '0' * 64
        with self.assertRaisesRegex(worker.WorkerError, '提取基线不一致'):
            self.stage_edits()

    @unittest.skipUnless(godot.executable(), 'GDRETools enables binary scene roundtrip')
    def test_recovered_compiled_scene_keeps_literal_newline_and_all_other_nodes(self):
        raw = self.root / 'base.tscn'
        raw.write_text(self.scene + '[node name="Other" type="Label" parent="."]\ntext = "Night"\n', encoding='utf-8')
        godot.run(godot.executable(), ['--txt-to-bin=' + str(raw), '--output=' + str(self.root)])
        native = self.root / 'base.scn'
        self.prepare(native.read_bytes())
        baseline = writer.read_binary_scene(native, self.member, self.editable, self.root / 'original', worker)
        self.binding['editableSha256'] = worker.digest_file(baseline)
        self.manifest['files'][self.editable]['sha256'] = self.binding['editableSha256']
        edited = baseline.read_text(encoding='utf-8').replace('"Day"', '"黎明\\n启航"')
        self.pending.write_text(edited, encoding='utf-8')
        owners = self.stage_edits()
        changes, omitted = owners[self.carrier]
        self.assertEqual(omitted, [])
        self.assertEqual([f.relative_to(changes).as_posix() for f in changes.rglob('*') if f.is_file()], [self.member])
        restored = writer.read_binary_scene(changes / self.member, self.member, self.editable,
                                            self.root / 'final', worker)
        self.assertEqual(list(writer._scene_parts(edited)), list(writer._scene_parts(restored.read_text(encoding='utf-8'))))
        self.assertFalse(self.pending.exists())

    @unittest.skipUnless(godot.executable(), 'GDRETools enables verified compilation')
    def test_compiler_cannot_drop_an_unedited_node(self):
        self.prepare(b'original bytes')
        self.pending.write_text(self.scene.replace('"Day"', '"白班"'), encoding='utf-8')
        lost = self.root / 'wrong-readback.tscn'
        lost.write_text('[gd_scene format=2]\n[node name="Empty" type="Node"]\n', encoding='utf-8')
        with patch.object(writer, 'read_binary_scene', return_value=lost):
            with self.assertRaisesRegex(worker.WorkerError, '依赖与定稿不一致'):
                self.stage_edits()
        self.assertTrue(self.pending.is_file())
