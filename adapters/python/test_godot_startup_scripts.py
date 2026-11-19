import unittest

from godot_scene_bindings import startup_scripts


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
