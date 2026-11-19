import hashlib
from pathlib import Path
import shutil
import tempfile
import unittest
from types import SimpleNamespace

import worker
import godot_direct_scene as direct
import godot_native as godot
from test_godot_native import GODOT3, GodotRuntimeFixture, simple_pack


class GodotDirectMainScene(unittest.TestCase):
    def setUp(self):
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=parent)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        self.original = 'rooms/Map.scn'
        self.binary = b'RSRC synthetic binary'
        self.config = '[application]\nrun/main_scene="res://rooms/Map.scn"\n'
        self.pack = self.root / 'Garden.pck'
        simple_pack(self.pack, {self.original: self.binary, 'unrelated.bin': b'never copy'}, 1, 3)
        self.collector = SimpleNamespace(review=[])

    def recover(self, config=None, **kwargs):
        def convert(exe, args):
            view, result = (Path(arg.split('=', 1)[1]) for arg in args)
            files = sorted(p.relative_to(view).as_posix() for p in view.rglob('*') if p.is_file())
            remap, = [name for name in files if name.endswith('.remap')]
            self.assertEqual(files, sorted([self.original, 'project.godot', remap]))
            self.assertEqual((view / self.original).read_bytes(), self.binary)
            self.assertIn('"res://rooms/Map.scn"', (view / remap).read_text(encoding='utf-8'))
            target = result / remap.removesuffix('.remap')
            target.parent.mkdir(parents=True)
            target.write_text('[gd_scene format=2]\n[node name="Greeting" type="Label"]\ntext = "Welcome"\n',
                              encoding='utf-8')
            return 'Successfully converted: 1\nLossy: 0'
        return direct.recover_main(self.pack, godot.pack_index(self.pack), self.source,
                                   self.config if config is None else config, self.collector, worker, 'codec',
                                   kwargs.pop('run', convert), godot.unpack_entry, read_index=godot.pack_index, **kwargs)

    def test_only_edited_scene_is_bound_after_hash_and_remap_checks(self):
        extra = self.root / 'chapter.pck'
        simple_pack(extra, {'chapter/Harbor.scn': b'unrelated'}, 1, 3)
        binding = self.recover(additional_archives=[extra.name])
        self.assertEqual(self.collector.review, [])
        self.assertEqual(binding['originalSha256'], hashlib.sha256(self.binary).hexdigest())
        edited = binding['editable']
        self.assertEqual(Path(edited).parent, Path(self.original).parent)
        manifest = {'files': {edited: {'sha256': worker.digest_file(self.source / edited)}}}
        stage = self.root / 'stage'
        (stage / self.original).parent.mkdir(parents=True)
        (stage / self.original).write_bytes(self.binary)
        marker = stage / (self.original + '.remap')
        changes = {'res://' + edited}
        direct.stage_remap(stage, binding, set(), manifest, worker)
        self.assertFalse(marker.exists())
        shutil.copy2(self.source / edited, stage / edited)
        direct.stage_remap(stage, binding, changes, manifest, worker)
        self.assertFalse(marker.exists())
        self.assertFalse((stage / edited).exists())
        (stage / edited).write_text((self.source / edited).read_text(encoding='utf-8').replace('Welcome', '欢迎'),
                                    encoding='utf-8')
        direct.stage_remap(stage, binding, changes, manifest, worker)
        self.assertEqual(marker.read_text(encoding='utf-8'), f'[remap]\npath="res://{edited}"\n')
        self.assertEqual((stage / self.original).read_bytes(), self.binary)
        with self.assertRaises(worker.WorkerError):
            direct.stage_remap(stage, binding, changes, manifest, worker)
        marker.unlink()
        (stage / self.original).write_bytes(b'different source')
        with self.assertRaises(worker.WorkerError):
            direct.stage_remap(stage, binding, changes, manifest, worker)
        self.assertFalse(marker.exists())

    def test_declines_feature_overrides_unsafe_paths_and_other_pack_ownership(self):
        for config in (self.config + 'run/main_scene.mobile="res://other.tscn"\n',
                       self.config + 'run/main_scene.mobile=null\n', self.config + self.config,
                       self.config.replace('rooms/Map', '../Map')):
            with self.subTest(config=config):
                self.assertIsNone(self.recover(config))
                self.assertEqual(self.collector.review[-1]['file'], self.pack.name)
                self.assertEqual(self.collector.review[-1]['category'], 'extraction-failure')
        for member in ('rooms', 'ROOMS/map.scn', 'rooms/Map.scn.remap', 'rooms/Map.scn/imported'):
            with self.subTest(member=member):
                chapter = self.root / 'chapter.pck'
                simple_pack(chapter, {member: b'x'}, 1, 3)
                self.assertIsNone(self.recover(additional_archives=[chapter.name]))
                self.assertEqual(self.collector.review[-1]['members'], [self.original])
                self.assertIn(chapter.name, self.collector.review[-1]['detail'])
                self.assertEqual(self.collector.review[-1]['archiveFormat'], 'pck')
        self.assertEqual(list(self.source.iterdir()), [])

    def test_unsuccessful_conversion_and_existing_files_stay_out_of_workbench(self):
        def no_nodes(exe, args):
            view, result = (Path(arg.split('=', 1)[1]) for arg in args)
            logical = next(view.rglob('*.remap')).relative_to(view).as_posix().removesuffix('.remap')
            output = result / logical
            output.parent.mkdir(parents=True)
            output.write_text('[gd_resource format=2]\n[resource]\n', encoding='utf-8')
            return 'Successfully converted: 1'
        self.assertIsNone(self.recover(run=no_nodes))
        self.assertIsNone(self.recover(run=lambda *_: 'Successfully converted: 1\nLossy: 1'))
        self.assertEqual(list(self.source.iterdir()), [])
        first = self.recover()
        target = self.source / first['editable']
        target.write_bytes(b'keep existing file')
        self.assertIsNone(self.recover())
        self.assertEqual(target.read_bytes(), b'keep existing file')

    def test_project_path_and_locale_remaps_precede_file_remaps(self):
        for competing in (
                '[path_remap]\nremapped_paths=PoolStringArray("res://rooms/Map.scn", "res://Alternate.tscn")',
                '[locale]\ntranslation_remaps={\n"res://rooms/Map.scn": PoolStringArray("res://MapEn.tscn:en")\n}',
                '[path_remap]\nremapped_paths.mobile=[ "res://rooms/Map.scn", "res://Alt.scn" ]',
                '[locale]\ntranslation_remaps="unknown representation"'):
            with self.subTest(competing=competing):
                self.assertIsNone(self.recover(self.config + competing))
                self.assertEqual(self.collector.review[-1]['members'], [self.original])
        unrelated = ('[locale]\ntranslation_remaps={ "res://water.png": PoolStringArray("res://water_es.png:es") }\n'
                     '[path_remap]\nremapped_paths=PoolStringArray("res://another.scn", "res://rooms/Map.scn")\n')
        self.assertIsNotNone(self.recover(self.config + unrelated))

    def test_invalid_member_checksum_is_reported_without_publishing_an_alias(self):
        raw = bytearray(self.pack.read_bytes())
        entry = next(row for row in godot.pack_index(self.pack)['entries'] if row['file'] == self.original)
        raw[entry['offset'] + 4] ^= 1
        self.pack.write_bytes(raw)
        self.assertIsNone(self.recover())
        issue, = self.collector.review
        self.assertEqual((issue['file'], issue['members']), (self.pack.name, [self.original]))
        self.assertEqual(list(self.source.iterdir()), [])

    def test_unique_global_target_uses_the_existing_text_importer(self):
        alt = 'Boat.tscn'
        scene = b'[gd_scene format=2]\n[node name="Boat" type="Label"]\ntext = "Board the ferry"\n'
        simple_pack(self.pack, {self.original: self.binary, alt: scene}, 1, 3)
        (self.source / alt).write_bytes(scene)
        config = self.config + '[path_remap]\nremapped_paths=PoolStringArray("res://rooms/Map.scn", "res://Boat.tscn")\n'
        self.assertIsNone(self.recover(config))
        self.assertEqual(self.collector.review, [])
        self.assertEqual([p.name for p in self.source.iterdir()], [alt])
        (self.source / alt).write_bytes(b'incomplete conversion')
        self.assertIsNone(self.recover(config))
        self.assertEqual(self.collector.review[-1]['members'], [self.original])


@unittest.skipUnless(GODOT3.is_file() and godot.executable(), 'Godot 3 and GDRETools enable direct-scene acceptance')
class GodotDirectSceneRuntime(GodotRuntimeFixture, unittest.TestCase):
    VERSION = '3.6.1'
    RUNTIME = str(GODOT3)

    def test_play_main_scene_by_its_original_binary_path_after_translation(self):
        resources = self.root / 'direct'
        (resources / 'rooms').mkdir(parents=True)
        original = 'rooms/start.scn'
        binary = (self.resources / '.godot/exported/main.scn').read_bytes()
        (resources / original).write_bytes(binary)
        (resources / 'project.godot').write_text(
            (self.source / 'project.godot').read_text(encoding='utf-8').replace('res://main.tscn', 'res://' + original),
            encoding='utf-8')
        shutil.copyfile(self.source / 'main.gd', resources / 'main.gd')
        pack = self.game / 'Neutral.pck'
        godot.run(godot.executable(), ['--pck-create=' + str(resources), '--pck-version=1',
                                       '--pck-engine-version=' + self.VERSION, '--output=' + str(pack)])
        self.assertIn('PINHAO_SCENE=Whole scene text', self.engine('--headless', '--main-pack', str(pack)))
        args = {'gameDir': str(self.game), 'workspaceDir': str(self.root / 'work')}
        result = worker.extract(args)
        row, = [row for row in result['units'] if row['source'] == 'Whole scene text']
        self.assertTrue(worker.roundtrip(args)['byteIdentical'])
        worker.build({**args, 'outputDir': str(self.root / 'built'),
                      'translations': [{'id': row['id'], 'translation': '抵达渡口'}]})
        output = self.root / 'localized'
        release = worker.assemble({**args, 'buildDir': str(self.root / 'built'), 'outputDir': str(output)})
        localized = output / release['pack']
        self.assertIn('PINHAO_SCENE=抵达渡口', self.engine('--headless', '--main-pack', str(localized)))
        staged = self.root / 'unpacked'
        godot.unpack(localized, staged, worker)
        self.assertEqual((staged / original).read_bytes(), binary)
        self.assertTrue((staged / (original + '.remap')).is_file())
