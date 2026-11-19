import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import worker
import adapter_overlay
import godot_native
from test_godot_mo import fixture, HEADER


def row(key, value, context='', **fields):
    return dict(source=key, context=context, translation=value, **fields)


class FallbackLocaleTests(unittest.TestCase):
    def test_manual_and_verified_adapter_changes_use_separate_fields_and_preserve_the_catalog(self):
        before = [row('TITLE', 'Existing CSV text'), row('OPEN', 'OPEN', 'door'),
                  row('BOAT', 'BOAT', pluralSource='BOATS', plural='BOATS')]
        manual = [before[0], before[1], dict(before[2], plural='几艘船')]
        adapted = [manual[2], dict(before[1], translation='开门'), before[0]]
        name = '.pinhao/messages.json'
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for folder, rows in [('baseline', before), ('built', manual), ('stage', manual), ('adapter', adapted)]:
                file = root / folder / name
                file.parent.mkdir(parents=True)
                file.write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding='utf8')
            baseline, target = root / 'baseline' / name, root / 'stage' / name
            self.assertFalse(godot_native.stage_fallback_messages(baseline, baseline))
            args = {'adapterOverlayDir': str(root / 'adapter'),
                    'adapterOverlayFiles': [{'file': name, 'sha256': worker.digest_file(root / 'adapter' / name),
                                             'sourceHash': worker.digest_file(root / 'built' / name)}]}
            adapter_overlay.apply(root / 'stage', args, worker, {}, baseline_root=root / 'built')
            self.assertTrue(godot_native.stage_fallback_messages(baseline, target))
            self.assertEqual(worker.digest_file(target), args['adapterOverlayFiles'][0]['sha256'])
            self.assertEqual(json.loads(target.with_name('fallback-messages.json').read_bytes()),
                             [dict(source='BOAT', context='', pluralSource='BOATS', plural='几艘船'),
                              row('OPEN', '开门', 'door')])
        for major in (2, 3):
            self.assertEqual(godot_native.runtime_script(major, True, None),
                             godot_native.runtime_script(major, True, None, fallback_locales=['en']))

    def test_game_controls_locale_and_native_messages_keep_their_own_forms(self):
        runtime = Path(os.environ.get('PINHAO_TEST_GODOT', worker.ROOT / 'local/dependencies/godot/Godot_v4.4.1-stable_win64.exe'))
        if not runtime.is_file():
            self.skipTest('Godot 4 runtime unavailable')
        parent = worker.ROOT / 'local/native-tests'
        parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=parent) as temp:
            root = Path(temp)
            support = root / '.pinhao'
            support.mkdir()
            (support / 'startup.gd').write_text(godot_native.runtime_script(4, True, None, fallback_locales=['en']), encoding='utf8')
            rows = [row('OPEN', '开门', 'door'), row('WAIT', '等候'), dict(source='BOAT', context='',
                    pluralSource='BOATS', plural='几艘船')]
            (support / 'fallback-messages.json').write_text(json.dumps(rows, ensure_ascii=False), encoding='utf8')
            (root / 'drop.mo').write_bytes(fixture('<', messages={b'': HEADER, b'WAIT': b'Before removal'}))
            (root / 'keep.mo').write_bytes(fixture('<', messages={b'': HEADER, b'water\x04OPEN': b'Open sea',
                b'NET\0NETS': b'One net\0Many nets'}))
            (root / 'french.mo').write_bytes(fixture('<', messages={b'': HEADER.replace(b'en\n', b'fr\n'),
                b'WAIT': b'Attendre'}))
            (root / 'project.godot').write_text('''config_version=5
[application]
run/main_scene="res://main.tscn"
[autoload]
PinHaoLocalization="*res://.pinhao/startup.gd"
[internationalization]
locale/fallback="en"
locale/translations=PackedStringArray("res://drop.mo", "res://keep.mo", "res://french.mo")
[rendering]
renderer/rendering_method="gl_compatibility"
''', encoding='utf8')
            (root / 'main.tscn').write_text('''[gd_scene load_steps=2 format=3]
[ext_resource type="Script" path="res://main.gd" id="1"]
[node name="Main" type="Node"]
script = ExtResource("1")
''', encoding='utf8')
            (root / 'main.gd').write_text('''extends Node
func _ready():
    print("BOOT=", TranslationServer.get_locale())
    TranslationServer.remove_translation(load("res://drop.mo"))
    for lang in ["en", "fr", "de", "zh_CN"]:
        TranslationServer.set_locale(lang)
        print("RESULT=", JSON.stringify([lang, tr("WAIT"), tr("OPEN", "door"), tr("OPEN", "water"),
            tr_n("BOAT", "BOATS", 1), tr_n("BOAT", "BOATS", 0), tr_n("BOAT", "BOATS", 2),
            tr_n("NET", "NETS", 1), tr_n("NET", "NETS", 2), tr("PENDING")]))
    get_tree().quit()
''', encoding='utf8')
            run = subprocess.run([str(runtime.resolve()), '--headless', '--path', str(root), '--language', 'fr',
                                  '--log-file', str(root / 'runtime.log'), '--quit-after', '12'],
                                 capture_output=True, timeout=30, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            log = (root / 'runtime.log').read_text(encoding='utf8')
            self.assertEqual(run.returncode, 0, log)
            self.assertNotIn('SCRIPT ERROR', log)
            self.assertIn('BOOT=fr', log)
            results = [json.loads(line[7:]) for line in log.splitlines() if line.startswith('RESULT=')]
            for language, wait, door, boats in [('en', '等候', '开门', '几艘船'), ('fr', 'Attendre', 'OPEN', 'BOATS'),
                                                 ('de', 'WAIT', 'OPEN', 'BOATS'), ('zh_CN', '等候', '开门', '几艘船')]:
                self.assertIn([language, wait, door, 'Open sea', 'BOAT', boats, boats,
                               'One net', 'Many nets', 'PENDING'], results)


if __name__ == '__main__':
    unittest.main()
