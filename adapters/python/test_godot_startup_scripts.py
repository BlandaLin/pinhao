import unittest
from pathlib import Path

import worker
import godot_native as godot
from godot_scene_bindings import startup_scripts, translation_scenes


MAIN = '''[gd_scene load_steps=4 format=3 uid="uid://main12"]
[ext_resource type="PackedScene" path="res://chapter/child.tscn" id="1"]
[ext_resource type="Script" path="res://main.gd" id="2"]
[ext_resource type="Script" path="res://draft.gd" id="3"]
[node name="Main" type="Node"]
script = ExtResource("2")
[node name="Pier" parent="." instance=ExtResource("1")]
'''
CHILD = '''[gd_scene load_steps=3 format=3 uid="uid://child34"]
[ext_resource type="Script" uid="uid://childscript" path="child.gd" id="1"]
[ext_resource type="Script" path="speaker.gd" id="2"]
[node name="Child" type="Node"]
script = ExtResource("1")
[node name="Speaker" type="Node" parent="."]
script = ExtResource("2")
'''


class GodotStartupScripts(unittest.TestCase):
    def setUp(self):
        self.docs = {'main.tscn': MAIN, 'chapter/child.tscn': CHILD,
                     'main.gd': '', 'draft.gd': '', 'boot.gd': '', 'boot.gd.uid': 'uid://boot56\n',
                     'chapter/child.gd': '', 'chapter/child.gd.uid': 'uid://childscript\n',
                     'chapter/speaker.gd': ''}

    def config(self, main, autoload=''):
        return f'[application]\nrun/main_scene="{main}"\n[autoload]\n{autoload}\n'

    def test_only_bound_scripts_in_startup_scenes_and_autoloads(self):
        expected = {'main.gd', 'chapter/child.gd', 'chapter/speaker.gd', 'boot.gd'}
        for main in ('res://main.tscn', 'uid://main12'):
            for boot in ('*res://boot.gd', '*uid://boot56'):
                self.assertEqual(startup_scripts(self.config(main, f'Boot="{boot}"'), self.docs), expected)
        self.assertEqual(startup_scripts(self.config('uid://missing', 'Pier="*res://chapter/child.tscn"'), self.docs),
                         {'chapter/child.gd', 'chapter/speaker.gd'})

    def test_effective_scripts_after_overrides_on_instanced_and_inherited_scenes(self):
        self.docs['main.tscn'] += 'script = null\n[node name="Speaker" parent="Pier"]\nscript = ExtResource("3")\n'
        self.assertEqual(startup_scripts(self.config('res://main.tscn'), self.docs), {'main.gd', 'draft.gd'})
        self.docs['main.tscn'] += '[node name="UneditedPier" parent="." instance=ExtResource("1")]\n'
        self.assertEqual(startup_scripts(self.config('res://main.tscn'), self.docs),
                         {'main.gd', 'draft.gd', 'chapter/child.gd', 'chapter/speaker.gd'})
        self.docs['inherited.tscn'] = '''[gd_scene format=3]
[ext_resource type="PackedScene" path="res://chapter/child.tscn" id="1"]
[ext_resource type="Script" path="res://main.gd" id="2"]
[node name="Child" instance=ExtResource("1")]
script = ExtResource("2")
[node name="Speaker" parent="."]
script = null
'''
        self.assertEqual(startup_scripts(self.config('res://inherited.tscn'), self.docs), {'main.gd'})

    def test_ambiguous_uid_drafts_and_configuration_text_are_not_roots(self):
        self.docs['backup.tscn'] = MAIN
        self.docs['bad.gd.uid'] = 'uid://childscript'
        self.docs['bad.gd'] = ''
        config = self.config('uid://main12', 'Boot="*res://boot.gd"')
        self.assertEqual(startup_scripts(config, self.docs), {'boot.gd'})
        self.assertEqual(startup_scripts(self.config('res://chapter/child.tscn'), self.docs), {'chapter/speaker.gd'})
        config = ('[application]\nconfig/description="A multiline string\n[autoload]\nGhost=\\"*res://draft.gd\\""\n'
                  'run/main_scene="res://main.tscn"\nrun/main_scene.windows="res://backup.tscn"\n[autoload]\n'
                  '; Example="*res://draft.gd"\nBoot="*res://boot.gd"\n[custom editor data]\nDraft="res://draft.gd"\n')
        self.assertEqual(startup_scripts(config, self.docs), {'boot.gd'})

    def test_cycle_or_commented_uid_does_not_prove_any_scene_script(self):
        self.docs['chapter/child.tscn'] = CHILD.replace(
            '[node name="Child"', '[ext_resource type="PackedScene" path="res://main.tscn" id="3"]\n[node name="Child"')
        self.docs['chapter/child.tscn'] += '[node name="Cycle" parent="." instance=ExtResource("3")]\n'
        config = self.config('res://main.tscn', 'Boot="*res://boot.gd"')
        self.assertEqual(startup_scripts(config, self.docs), {'boot.gd'})
        self.docs['draft.tscn'] = MAIN.replace(' uid="uid://main12"]', '] ; uid="uid://unused86"')
        self.assertEqual(startup_scripts(self.config('uid://unused86'), self.docs), set())

    def test_reachable_button_selects_chapter_and_its_own_next_scene(self):
        chapter = 'chapter/child.tscn'
        self.docs['main.tscn'] = MAIN.split('[node name="Pier"')[0] + (
            '[node name="Depart" type="Button" parent="."]\n'
            '[connection signal="pressed" from="Depart" to="." method="go"]\n')
        self.docs['main.gd'] = ('extends Node\nfunc go() -> void:\n'
                                '\tget_tree().change_scene_to_file("uid://child34")\n'
                                'func unused():\n\tget_tree().change_scene_to_file("res://draft.tscn")\n')
        self.docs[chapter] = CHILD + (
            '[node name="Back" type="TextureButton" parent="."]\n'
            '[connection signal="pressed" from="Back" to="." method="back"]\n')
        self.docs['chapter/child.gd'] = ('extends Node\nfunc back():\n'
                                         '\tget_tree().change_scene_to_packed(preload("res://main.tscn"))\n')
        self.docs['draft.tscn'] = '[gd_scene format=3]\n[node name="Draft" type="Node"]\n'
        def inspect(docs):
            inputs = [(Path(name), name, val) for name, val in docs.items() if not name.endswith('.uid')]
            trace = godot.godot_source_trace.analyze(inputs, godot.script_literals, godot.value_at,
                                                     godot.DISPLAY, godot.DISPLAY_CALLS)
            issues = []
            result = translation_scenes(self.config('res://main.tscn', 'Boot="*res://boot.gd"'), docs, trace, issues)
            return result, issues
        (startup, main, scenes, edges), issues = inspect(self.docs)
        self.assertEqual(startup, {'boot.gd', 'main.gd'})
        self.assertEqual(main, 'main.tscn')
        self.assertEqual(scenes, {main: {'main.gd'}, chapter: {'chapter/child.gd', 'chapter/speaker.gd'}})
        self.assertEqual(edges, {main: {chapter}, chapter: {main}})
        self.assertEqual(issues, [])
        for prop in ('disabled = true', 'visible = false'):
            docs = {**self.docs, main: self.docs[main].replace('[connection', prop + '\n[connection')}
            self.assertEqual(inspect(docs)[0][-1], {main: set()})
        docs = {**self.docs, 'main.gd': self.docs['main.gd'].replace('"uid://child34"', 'save_slot.chapter')}
        result, issues = inspect(docs)
        self.assertEqual(result[-1], {main: set()})
        self.assertEqual([(i['file'], i['line'], i['method']) for i in issues], [('main.gd', 3, 'go')])

    def test_pressed_button_claims_a_pack_but_follows_only_its_verified_destination(self):
        main, chapter, pack = 'main.tscn', 'chapter/child.tscn', 'chapters/part2.pck'
        self.docs[main] = MAIN.split('[node name="Pier"')[0] + (
            '[node name="Go" type="Button" parent="."]\n'
            '[connection signal="pressed" from="Go" to="." method="go"]\n')
        guard = f'if ProjectSettings.load_resource_pack(OS.get_executable_path().get_base_dir().path_join("{pack}")):'
        scene_change = f'get_tree().change_scene_to_file("res://{chapter}")'
        script = f'extends Node\nfunc go():\n\t{guard}\n\t\t{scene_change}\n'

        def inspect(source, owners):
            docs = {**self.docs, 'main.gd': source}
            inputs = [(Path(name), name, val) for name, val in docs.items() if name.endswith('.gd')]
            trace = godot.godot_source_trace.analyze(inputs, godot.script_literals, godot.value_at,
                                                     godot.DISPLAY, godot.DISPLAY_CALLS)
            requests, issues = {}, []
            _, _, _, edges = translation_scenes(self.config('res://main.tscn'), docs, trace, issues,
                                                pack_requests=requests, chapter_owners=owners)
            return requests, edges[main], issues
        for owners in ({}, {chapter: 'draft/part2.pck'}):
            requests, edges, issues = inspect(script, owners)
            self.assertEqual(requests, {pack: {chapter}})
            self.assertEqual(edges, set())
            self.assertEqual(issues[0]['archive'], pack)
        self.assertEqual(inspect(script, {chapter: pack}), ({pack: {chapter}}, {chapter}, []))
        for invalid in (script.replace('func go()', 'func unused()'), script.replace('if Project', 'if not Project'),
                        script.replace('if Project', 'if should_travel and Project'),
                        script.replace(f'"{pack}"', 'settings.path'), script.replace(pack, '../part2.pck'),
                        script.replace('extends Node', 'extends Node\nvar ProjectSettings = Other'),
                        script.replace(scene_change, 'log_travel()\n\t\t' + scene_change),
                        script.replace('\t\t' + scene_change, '\t' + scene_change)):
            requests, edges, _ = inspect(invalid, {chapter: pack})
            self.assertEqual((requests, edges), ({}, set()), invalid)
