from pathlib import Path
import tempfile
import unittest

import worker
import godot_native as godot
from godot_csv_sources import TableSources
from test_godot_native import simple_pack


class GodotTableOwners(unittest.TestCase):
    table = 'routes/ferry.tsv'
    chapter = 'chapters/night.pck'
    raw = b'key\tcaption\nferry\tBoard here\n'

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.game, self.source = self.root / 'game', self.root / 'source'
        (self.game / 'chapters').mkdir(parents=True)
        self.source.mkdir()
        self.main = self.game / 'day.pck'
        self.config = {'project.godot': b'config_version=5\n[application]\nrun/main_scene="res://main.tscn"\n',
                       'main.tscn': (b'[gd_scene format=3]\n[ext_resource type="Script" path="res://attached.gd" id="1"]\n'
                                     b'[node name="Menu" type="Control"]\nscript = ExtResource("1")\n')}
        self.call = 'ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("chapters/night.pck"))'
        self.script = ('extends Control\nfunc _ready():\n\t' + self.call + '\n').encode()

    def fixture(self, *, active=True, main_table=False, other_files=None):
        files = {**self.config, 'attached.gd': self.script if active else b'extends Control\n',
                 'unused.gd': self.script}
        if main_table:
            files[self.table] = b'day rows'
        simple_pack(self.main, files)
        for name in self.config.keys() | {'attached.gd', 'unused.gd'}:
            (self.source / name).write_bytes(files[name])
        simple_pack(self.game / self.chapter, {self.table: self.raw, 'unused.csv': b'draft', 'music.ogg': b'wave',
                                               **(other_files or {})})
        index = godot.pack_index(self.main)
        names = [self.main.name, self.chapter]
        tables = TableSources(self.game, self.source, self.main, index, worker, names, godot.pack_index)
        chapters, _, _, archives, _ = godot.chapter_sources(self.game, self.source, index, [], worker,
                                                            game_files=names, csv_sources=tables)
        return tables, chapters, archives, index

    def test_mounted_pack_writes_only_requested_original_member(self):
        tables, chapters, archives, index = self.fixture()
        self.assertFalse((self.source / self.table).exists())
        owners = {}
        self.assertEqual(tables.read(self.table, set(), chapters, owners), self.raw)
        self.assertEqual(owners, {self.table: self.chapter})
        self.assertEqual(chapters, {self.chapter: [self.table]})
        self.assertFalse((self.source / 'unused.csv').exists())
        self.assertFalse((self.source / 'music.ogg').exists())
        stage = self.root / 'stage'
        translated = stage / self.table
        translated.parent.mkdir(parents=True)
        translated.write_bytes(b'translated')
        metadata = {'archives': [self.main.name], 'sourceFiles': {self.chapter: worker.digest_file(self.game / self.chapter)},
                    'godot': {'additionalArchives': archives, 'chapterPacks': chapters}}
        manifest = {'files': {self.table: {'sha256': worker.digest_file(self.source / self.table)}}}
        edits = godot.take_chapter_edits(self.game, stage, self.root / 'changes', {'res://' + self.table},
                                         index, metadata, manifest, worker)
        self.assertEqual(set(edits), {self.chapter})
        self.assertEqual((edits[self.chapter][0] / self.table).read_bytes(), b'translated')
        self.assertFalse(translated.exists())

    def test_same_name_and_unattached_loader_cannot_select_a_chapter(self):
        tables, chapters, _, _ = self.fixture(active=False)
        with self.assertRaisesRegex(ValueError, 'chapters/night.pck'):
            tables.read(self.table, set(), chapters, {})
        self.assertFalse((self.source / self.table).exists())
        tables, chapters, _, _ = self.fixture(main_table=True)
        with self.assertRaises(ValueError) as conflict:
            tables.read(self.table, set(), chapters, {})
        self.assertIn('day.pck', str(conflict.exception))
        self.assertIn('chapters/night.pck', str(conflict.exception))

    def test_loose_collision_and_recovery_only_file_never_authorize_edits(self):
        original = self.game / self.table
        original.parent.mkdir()
        original.write_bytes(self.raw)
        loose = TableSources(self.game, self.source, None, {}, worker, [], godot.pack_index)
        self.assertEqual(loose.read(self.table, set(), {}, {}), self.raw)
        simple_pack(self.game / self.chapter, {self.table: b'separate copy'})
        loose = TableSources(self.game, self.source, None, {}, worker, [self.chapter], godot.pack_index)
        self.assertEqual(loose.read(self.table, set(), {}, {}), self.raw)
        loose = TableSources(self.game, self.source, None, {}, worker, [self.chapter], godot.pack_index)
        loose.mount_hints('func _ready():\n\tProjectSettings.load_resource_pack(find_path())',
                          godot.script_literals, godot.CHAPTER_CALL)
        with self.assertRaisesRegex(ValueError, 'chapters/night.pck'):
            loose.read(self.table, set(), {}, {})
        simple_pack(self.main, self.config)
        packed = TableSources(self.game, self.source, self.main, godot.pack_index(self.main), worker, [], godot.pack_index)
        with self.assertRaisesRegex(ValueError, '未列入原始包'):
            packed.read(self.table, set(), {}, {})

    def test_script_named_table_is_independent_of_its_suffix(self):
        rel = 'routes/ferry.dialogue'
        simple_pack(self.main, {rel: self.raw, 'art.ttf': self.raw, 'inventory.txt': b'unused'})
        tables = TableSources(self.game, self.source, self.main, godot.pack_index(self.main), worker, [], godot.pack_index)
        self.assertEqual(tables.read(rel, set(), {}, {}), self.raw)
        with self.assertRaisesRegex(ValueError, '原生资源'):
            tables.read('art.ttf', set(), {}, {})
        self.assertEqual(set(tables.locations), {rel})

    def test_handoff_keeps_every_other_unknown_member_after_an_accepted_read(self):
        other = {f'data-{n}.bin': b'unknown' for n in range(10)}
        tables, chapters, _, _ = self.fixture(other_files=other)
        issues = [item for item, _ in tables.chapter_reviews]
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]['memberCount'], 12)
        self.assertNotIn(self.table, issues[0]['members'])
        owners = {}
        tables.read(self.table, set(), chapters, owners)
        tables.resolve_reviews({self.table}, owners, issues)
        self.assertEqual(issues[0]['memberCount'], 11)
        self.assertEqual(issues[0]['members'], sorted(other)[:8])
