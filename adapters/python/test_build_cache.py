"""Acceptance through the native build and assembly entry points."""
from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import time
import tempfile
import unittest
from unittest import mock

import worker
import godot_native as godot
import unity_native as unity
from test_godot_native import simple_pack
from test_rpgmaker import json_game
from test_unity_native import unity_archive, unity_game, unity_serialized
from test_unity_semantics import COMPILER, SOURCE as DISPLAY_FIXTURE
from test_worker import font_fixture, snapshot


class CarrierBuildTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='carrier-build-')))
        self.game, self.work = self.root / 'game', self.root / 'work'
        self.cache = {'root': str(self.work / 'cache/carriers-v1')}

    def extract(self, work=None):
        return worker.extract({'gameDir': str(self.game), 'workspaceDir': str(work or self.work)})['units']

    def build(self, name, translations, *, cache=None, work=None, **delivery):
        build, product = self.root / (name + '-data'), self.root / (name + '-product')
        options = {'workspaceDir': str(work or self.work)}
        if cache is not None:
            options['carrierCache'] = cache
        built = worker.build({**options, 'outputDir': str(build), 'translations': translations})
        assembled = worker.assemble({**options, **delivery, 'gameDir': str(self.game),
                                     'buildDir': str(build), 'outputDir': str(product)})
        return build, product, [*built.get('carrierCacheReceipts', []), *assembled.get('carrierCacheReceipts', [])]

    def independent(self, *roots):
        for root in roots:
            for rel, path in worker.files_in(root):
                self.assertEqual(path.stat().st_nlink, 1, str(root / rel))
                self.assertFalse(worker.linked(path), str(root / rel))

    def compare(self, left, right):
        for a, b in zip(left[:2], right[:2]):
            before, after = snapshot(a), snapshot(b)
            self.assertEqual(before.keys(), after.keys())
            name = 'PinHao-build-report.json'
            if name in before:
                reports = [json.loads(files[name]) for files in (before, after)]
                if reports[0].get('engine') == 'Godot':
                    for report, files in zip(reports, (before, after)):
                        timing = report.pop('godotAssemblyTiming')
                        self.assertEqual(set(timing), {'extract', 'write', 'gdre', 'verify', 'copy_tree'})
                        files[name] = report
            self.assertEqual([name for name in before if before[name] != after[name]], [])

    def receipts(self, result):
        receipts = {row['carrier'].split(':', 1)[-1]: row for row in result[2]}
        self.assertEqual(len(receipts), len(result[2]))
        return receipts

    def mv_fixture(self, engine='MV'):
        json_game(self.game, engine)
        names = {('Lin', 'database_name'): '林', ('Demo', 'system_text'): '渡口',
                 ('Inn', 'map_display_name'): '旅店'}
        return [{'id': row['id'], 'translation': names[(row['source'], row['kind'])]}
                for row in self.extract() if (row['source'], row['kind']) in names]

    def test_mv_three_to_one_with_eleven_identical_delivery_files(self):
        translations = self.mv_fixture()
        self.assertEqual(len(translations), 3)
        originals = snapshot(self.game)
        second_work = self.root / 'alternate-work'
        self.extract(second_work)
        first = self.build('cold-a', translations, hardLink=True)
        time.sleep(1.01)
        cold_b = self.build('cold-b', translations, work=second_work, hardLink=True)
        self.compare(first, cold_b)
        with mock.patch.object(worker.native, 'encode_json_plan', wraps=worker.native.encode_json_plan) as encoder:
            seeded = self.build('seed', translations, cache=self.cache, hardLink=True)
            self.assertEqual(encoder.call_count, 3)
            encoder.reset_mock()
            hot = self.build('hot-unchanged', translations, cache=self.cache, hardLink=True)
            encoder.assert_not_called()
        self.compare(cold_b, seeded)
        self.compare(cold_b, hot)
        revised = [dict(row, translation='新旅店') if row['translation'] == '旅店' else row for row in translations]
        with mock.patch.object(worker.native, 'encode_json_plan', wraps=worker.native.encode_json_plan) as encoder:
            changed_cold = self.build('cold-revised', revised, hardLink=True)
            self.assertEqual(encoder.call_count, 3)
            encoder.reset_mock()
            changed_hot = self.build('hot-revised', revised, cache=self.cache, hardLink=True)
            self.assertEqual([c.args[0] for c in encoder.call_args_list], ['data/Map001.json'])
        self.compare(changed_cold, changed_hot)
        self.assertEqual(len(snapshot(changed_hot[1])), 11)
        self.assertEqual({key for key, row in self.receipts(changed_hot).items() if row['hit']},
                         {'data/Actors.json', 'data/System.json'})
        self.assertEqual(snapshot(self.game), originals)
        for protected in ('data/CustomPlugin.json', 'img/title.png', 'js/rpg_core.js'):
            self.assertEqual((changed_hot[1] / protected).read_bytes(), originals[protected])
        self.assertIn('林', (changed_hot[1] / 'js/plugins/PinHaoLocalization.js').read_text(encoding='utf-8'))
        self.assertIn('Lin', (changed_hot[1] / 'js/plugins/PinHaoNameIdentity.js').read_text(encoding='utf-8'))
        self.independent(self.game, self.work / 'baseline', first[0], first[1], seeded[1], changed_hot[0], changed_hot[1],
                         Path(self.cache['root']))
        (changed_hot[1] / 'img/title.png').write_bytes(b'changed new product')
        self.assertEqual((first[1] / 'img/title.png').read_bytes(), originals['img/title.png'])
        self.assertEqual((self.game / 'img/title.png').read_bytes(), originals['img/title.png'])

    def test_mz_cold_on_corrupt_revoked_and_incomplete_cache(self):
        translations = self.mv_fixture('MZ')
        first = self.build('seed', translations, cache=self.cache)
        receipts = self.receipts(first)
        target = receipts['data/Actors.json']
        entry = Path(self.cache['root']) / (target['key'] + '.carrier')
        valid = entry.read_bytes()
        entry.write_bytes(valid[:-1] + bytes([valid[-1] ^ 1]))
        pending = entry.with_name('.pending-interrupted-writer')
        pending.write_bytes(valid[:38])
        revoked = receipts['data/System.json']['key']
        trusted = {row['key']: [row['sha256'], row['proofSha256']] for row in receipts.values() if row['key'] != revoked}
        with mock.patch.object(worker.native, 'encode_json_plan', wraps=worker.native.encode_json_plan) as encoder:
            recovered = self.build('recovered', translations, cache={**self.cache, 'trusted': trusted})
            self.assertEqual({c.args[0] for c in encoder.call_args_list}, {'data/Actors.json', 'data/System.json'})
        self.compare(first, recovered)
        self.assertEqual(entry.read_bytes(), valid)
        self.assertEqual(pending.read_bytes(), valid[:38])
        self.assertEqual({name: row['hit'] for name, row in self.receipts(recovered).items()},
                         {'data/Actors.json': False, 'data/System.json': False, 'data/Map001.json': True})
        alias = self.root / 'shared-cache-alias'
        os.link(entry, alias)
        with mock.patch.object(worker.native, 'encode_json_plan', wraps=worker.native.encode_json_plan) as encoder:
            recovered_link = self.build('recovered-link', translations, cache=self.cache)
            self.assertEqual([c.args[0] for c in encoder.call_args_list], ['data/Actors.json'])
        self.compare(first, recovered_link)
        self.assertEqual(alias.read_bytes(), valid)
        self.assertEqual(alias.stat().st_nlink, 1)

    def test_limit_eviction_preserves_other_workspace_and_product_files(self):
        translations = self.mv_fixture()
        cold = self.build('cold', translations)
        originals = snapshot(self.game)
        cache_root = Path(self.cache['root'])
        cache_root.mkdir(parents=True)
        unrelated = cache_root / 'unrelated.txt'
        unrelated.write_bytes(b'outside carrier inventory')
        with mock.patch('carrier_cache.MAX_ENTRIES', 2):
            seed = self.build('seed', translations, cache=self.cache)
            self.assertEqual(len(list(cache_root.glob('*.carrier'))), 2)
            with mock.patch.object(worker.native, 'encode_json_plan', wraps=worker.native.encode_json_plan) as encoder:
                hot = self.build('hot', translations, cache=self.cache)
                encoder.assert_called_once()
        self.compare(cold, seed)
        self.compare(cold, hot)
        self.assertEqual(unrelated.read_bytes(), b'outside carrier inventory')
        self.assertEqual(snapshot(self.game), originals)

    def test_unity_reencodes_only_dirty_physical_resource_and_checks_other_members(self):
        self.assertTrue(unity.available(), 'Prepare the pinned UnityPy codec')
        self.game = unity_game(self.root)
        data = self.game / 'Fixture_Data'
        extra = b'Unchanged UnityFS resource stream\x00\xff'
        for name in ('a', 'b'):
            (data / (name + '.bundle')).write_bytes(unity_archive([
                ('CAB-' + name, unity_serialized()), ('CAB-' + name + '.resS', extra)]))
        originals = snapshot(self.game)
        rows = [row for row in self.extract() if row['source'] == 'Start adventure']
        self.assertEqual(len(rows), 3)
        second_work = self.root / 'alternate-work'
        self.assertEqual([row['id'] for row in self.extract(second_work) if row['source'] == 'Start adventure'],
                         [row['id'] for row in rows])
        translations = [{'id': row['id'], 'translation': '出发'} for row in rows]
        cold_a = self.build('cold-a', translations)
        time.sleep(1.01)
        cold_b = self.build('cold-b', translations, work=second_work)
        self.compare(cold_a, cold_b)
        with mock.patch.object(unity, 'save_checked', wraps=unity.save_checked) as encoder:
            seed = self.build('seed', translations, cache=self.cache)
            self.assertEqual(encoder.call_count, 3)
            encoder.reset_mock()
            hot = self.build('hot', translations, cache=self.cache)
            encoder.assert_not_called()
        self.compare(cold_b, seed)
        self.compare(cold_b, hot)
        dirty = next(row for row in rows if row['context']['carrier'].endswith('/a.bundle'))
        revised = [dict(row, translation='准备出发') if row['id'] == dirty['id'] else row for row in translations]
        with mock.patch.object(unity, 'save_checked', wraps=unity.save_checked) as encoder:
            cold = self.build('cold-revised', revised)
            self.assertEqual(encoder.call_count, 3)
            encoder.reset_mock()
            hot = self.build('hot-revised', revised, cache=self.cache)
            self.assertEqual(encoder.call_count, 1)
        self.compare(cold, hot)
        altered = 'Fixture_Data/a.bundle'
        self.assertEqual({rel for rel, raw in snapshot(hot[1]).items()
                          if raw != snapshot(seed[1])[rel]}, {altered})
        _, original = unity.load_carrier_bytes(originals[altered])
        _, localized = unity.load_carrier_bytes((hot[1] / altered).read_bytes())
        self.assertEqual(set(original.files), set(localized.files))
        self.assertEqual(unity.opaque_members(localized), {'CAB-a.resS': extra})
        before, after = unity.objects(original), unity.objects(localized)
        self.assertEqual(set(before), set(after))
        self.assertEqual([key for key in before if before[key].get_raw_data() != after[key].get_raw_data()],
                         [next(key for key in before if before[key].path_id == 7)])
        self.assertEqual(snapshot(self.game), originals)
        self.independent(self.game, seed[1], hot[1], Path(self.cache['root']))

    def test_unity_streaming_and_managed_display_have_independent_keys(self):
        self.assertTrue(unity.available(), 'Prepare the pinned UnityPy codec')
        self.assertTrue(COMPILER.is_file(), 'Prepare the Windows managed compiler')
        self.game = unity_game(self.root)
        data = self.game / 'Fixture_Data'
        managed, tables = data / 'Managed', data / 'StreamingAssets' / 'Ferry'
        managed.mkdir()
        tables.mkdir(parents=True)

        def compile_fixture(name, source, *, arguments=()):
            if isinstance(source, str):
                path = self.root / (Path(name).stem + '.cs')
                path.write_text(source, encoding='utf-8')
                source = path
            output = managed / name
            subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/out:' + str(output),
                            *arguments, str(source)], check=True, capture_output=True)
            return output

        application = compile_fixture('UnityEngine.CoreModule.dll',
            'namespace UnityEngine { public class Application { public static string streamingAssetsPath { get { return "."; } } } }',
            arguments=('/target:library',))
        ui = compile_fixture('UnityEngine.UI.dll',
            'namespace UnityEngine.UI { public class Text { public string text {set {}} } }',
            arguments=('/target:library',))
        methods = []
        original_tables = {'morning': b'Morning ferry.', 'evening': b'Evening ferry.'}
        for name, caption in original_tables.items():
            (tables / (name + '.tsv')).write_bytes(b'id\ttext\tvoice\r\n1\t' + caption + b'\topaque.ogg\r\n')
            methods.append(f'''
                public void {name}() {{
                    var lines = File.ReadAllLines(Path.Combine(UnityEngine.Application.streamingAssetsPath, "Ferry", "{name}.tsv"));
                    for (int i = 1; i < lines.Length; i++) {{
                        var fields = lines[i].Split('\t');
                        ui.text = fields[1];
                    }}
                }}''')
        compile_fixture('Reader.dll', 'using System.IO; public class Ferry { public UnityEngine.UI.Text ui; '
                        + ''.join(methods) + '}',
                        arguments=('/target:library', '/reference:' + str(application), '/reference:' + str(ui)))
        assembly = compile_fixture('Assembly-CSharp.dll', DISPLAY_FIXTURE, arguments=('/target:exe',))
        before = snapshot(self.game)
        translated = {'Morning ferry.': '早班渡船。', 'Evening ferry.': '晚班渡船。', 'Level {0}': '等级 {{CTRL0001}}'}
        rows = [row for row in self.extract() if row.get('source_preview', row['source']) in translated]
        self.assertEqual(len(rows), 3)
        all_translations = [{'id': row['id'], 'translation': translated[row.get('source_preview', row['source'])]}
                            for row in rows]
        cold = self.build('mixed-cold', all_translations)
        time.sleep(1.01)
        seed = self.build('mixed-seed', all_translations, cache=self.cache)
        self.compare(cold, seed)
        revised = [dict(row, translation='新的早班渡船。') if row['translation'] == '早班渡船。' else row
                   for row in all_translations]
        with mock.patch.object(unity.unity_loose_chapters, 'write_table', wraps=unity.unity_loose_chapters.write_table) as encode, \
                mock.patch.object(unity.unity_semantics, 'run', wraps=unity.unity_semantics.run) as managed_tool:
            hot = self.build('mixed-revised', revised, cache=self.cache)
        encode.assert_called_once()
        self.assertFalse(any(call.args[0][0] == 'patch' for call in managed_tool.call_args_list))
        cold_revised = self.build('mixed-cold-revised', revised)
        self.compare(cold_revised, hot)
        self.assertEqual({label for label, row in self.receipts(hot).items() if row['hit']}, {
            'assembly:Fixture_Data/Managed/Assembly-CSharp.dll',
            'streaming:Fixture_Data/StreamingAssets/Ferry/evening.tsv',
        })
        relative = (tables / 'morning.tsv').relative_to(self.game).as_posix()
        self.assertEqual((hot[1] / relative).read_bytes(),
                         before[relative].replace(original_tables['morning'], '新的早班渡船。'.encode()))
        self.assertEqual(snapshot(self.game), before)
        self.assertTrue(worker.native.read(hot[0] / 'build-report.json')['displayValidation'][0]['originalBusinessIlUnchanged'])
        self.assertNotEqual((hot[1] / assembly.relative_to(self.game)).read_bytes(), assembly.read_bytes())

    def test_godot_main_avoids_unpack_and_pack_on_one_dirty_chapter(self):
        self.assertTrue(godot.executable(), 'Prepare the pinned GDRE codec')
        self.game.mkdir()
        (self.game / 'chapters').mkdir()
        (self.game / 'Neutral.exe').write_bytes(b'MZ neutral standalone fixture')
        main = 'Neutral.pck'
        archive = 'chapters/part2.pck'
        project = b'config_version=5\n[application]\nconfig/name="Carrier fixture"\nrun/main_scene="res://main.tscn"\n'
        menu = (b'[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n'
                b'[node name="Menu" type="Node"]\nscript = ExtResource("1")\n'
                b'[node name="Title" type="Label" parent="."]\ntext = "Station menu"\n')
        loader = ('extends Node\nfunc _ready():\n'
                  f'\tif ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("{archive}")):\n'
                  '\t\tvar label = load("res://episode/rail.tscn").instantiate()\n'
                  '\t\tadd_child(label)\n\t\tprint("PLAYER_LABEL ", label.text)\n\tget_tree().quit()\n').encode()
        simple_pack(self.game / main, {'project.godot': project, 'main.tscn': menu, 'main.gd': loader,
                                       'opaque.bin': b'Unchanged binary\x00\xff'})
        scene = b'[gd_scene format=3]\n[node name="Station" type="Label"]\ntext = "Wait for the last train."\n'
        simple_pack(self.game / archive, {'episode/rail.tscn': scene, 'episode/sound.ogg': b'Unchanged sample'})
        originals = snapshot(self.game)
        translations = [{'id': row['id'], 'translation': {'Wait for the last train.': '请等候末班车。',
                                                             'Station menu': '车站菜单'}[row['source']]}
                        for row in self.extract() if row['source'] in ('Wait for the last train.', 'Station menu')]
        self.assertEqual(len(translations), 2)
        second_work = self.root / 'alternate-work'
        self.assertEqual([row['id'] for row in self.extract(second_work)
                          if row['source'] in ('Wait for the last train.', 'Station menu')],
                         [row['id'] for row in translations])
        cold_a = self.build('cold-a', translations)
        time.sleep(1.01)
        cold_b = self.build('cold-b', translations, work=second_work)
        self.compare(cold_a, cold_b)
        seed = self.build('seed', translations, cache=self.cache)
        self.compare(cold_b, seed)
        revised = [dict(row, translation='请等第二班车。') if row['translation'] == '请等候末班车。' else row for row in translations]
        with mock.patch.object(godot, 'unpack', wraps=godot.unpack) as unpack, \
                mock.patch.object(godot, 'run', wraps=godot.run) as run, \
                mock.patch.object(worker.archive_tools, 'repack', wraps=worker.archive_tools.repack) as repack:
            hot = self.build('hot', revised, cache=self.cache)
        self.assertEqual([call for call in unpack.call_args_list if Path(call.args[0]).name == main], [])
        pack_stages = [Path(arg.split('=', 1)[1]).name for call in run.call_args_list for arg in call.args[1]
                       if arg.startswith('--pck-create=')]
        self.assertEqual(pack_stages, ['members'])
        self.assertEqual([Path(call.args[0]['originalArchive']).name for call in repack.call_args_list], ['part2.pck'])
        cold = self.build('cold-revised', revised)
        self.compare(cold, hot)
        all_hit = self.build('hot-unchanged', revised, cache=self.cache)
        self.compare(cold, all_hit)
        for name, protected in ((main, 'opaque.bin'), (archive, 'episode/sound.ogg')):
            with (self.game / name).open('rb') as before, (hot[1] / name).open('rb') as after:
                source = {row['file']: row for row in godot.pack_index(self.game / name)['entries']}
                final = {row['file']: row for row in godot.pack_index(hot[1] / name)['entries']}
                self.assertEqual(source.keys(), final.keys())
                self.assertEqual(godot.packed_sha256(before, source[protected]), godot.packed_sha256(after, final[protected]))
        changed_main = [dict(row, translation='车站入口') if row['translation'] == '车站菜单' else row for row in revised]
        with mock.patch.object(godot, 'unpack', wraps=godot.unpack) as unpack:
            self.build('changed-main', changed_main, cache=self.cache)
        self.assertEqual(Counter(Path(c.args[0]).name for c in unpack.call_args_list)[main], 1)
        font = self.root / 'carrier-font.ttf'
        font_fixture(font)
        font_args = {'fontPath': str(font)}
        with mock.patch.object(godot, 'unpack', wraps=godot.unpack) as unpack:
            font_cold = self.build('font-cold', revised, cache=self.cache, **font_args)
            self.assertEqual(Counter(Path(c.args[0]).name for c in unpack.call_args_list)[main], 1)
            unpack.reset_mock()
            font_hot = self.build('font-hot', revised, cache=self.cache, **font_args)
            self.assertEqual(Counter(Path(c.args[0]).name for c in unpack.call_args_list)[main], 0)
        self.compare(font_cold, font_hot)
        self.assertEqual(snapshot(self.game), originals)
        self.independent(self.game, seed[1], hot[1], all_hit[1], Path(self.cache['root']))


if __name__ == '__main__':
    unittest.main()
