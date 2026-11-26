"""Round-trip marker-led TextAssets through the native worker and serialized files."""
from pathlib import Path
import tempfile
import unittest

import worker
import unity_native as unity
from test_unity_native import unity_game


class MarkupTests(unittest.TestCase):
    def test_tables_logic_and_invalid_markup_are_opaque(self):
        for name, text in (
                ('punctuation', '\ufeff)]｝〕〉》」』『ぁぃぅぇ、%,.:;。！？'),
                ('knobs', '[section]\nscale=2\nnext=Open the hatch.\nstate: active\nmode\n12.5'),
                ('program', '[section]\nreturn "Open the gate!";\nif (a == b) {\nnextStep();\n}'),
                ('shapes.shader', '[notice]A complete sentence.'),
                ('shapes', '[section]\nShader "My shader" {\nSubShader {\n}\n}'),
                ('table', '[section]\na,b,c\nx - y\nfoo && bar\nnext -> target\n42\t99'),
                ('refs', '[links]\nhttps://somewhere.invalid/a\nC:\\Art Files\\lever.png\nmedia/voices/start.ogg'),
                ('damaged', '[section\nThis should stay opaque.'),
                ('broken', '[section]\n[unfinished [cue] A broken attribute here.'),
                ('unrelated', '[block]...\nGO\n[flag]pendingState\n[flag]route_01')):
            with self.subTest(name=name):
                self.assertFalse(unity.text_asset_entries(name, text)[1])
        binding, (row,), _ = unity.text_asset_entries('chapter', '[{"text":"[bell]Here we go!"}]')
        self.assertEqual((binding['format'], row['path']), ('json', [0, 'text']))

    def test_prefixed_header_and_inline_controls(self):
        text = '@cue lane="zz 8"\r\n  Move along, ${guest}; wait for {{count}}!  \r\n'
        binding, (row,), _ = unity.text_asset_entries('part', text)
        self.assertEqual(row['source'], 'Move along, ${guest}; wait for {{count}}!')
        translation = '请往前走，${guest}；等到{{count}}！'
        self.assertEqual(unity.render_text_asset(text, binding, [(row, translation)]),
                         text.replace(row['source'], translation))
        for bad in ('等候！', translation + '[reset]', translation + '\nGO'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                unity.render_text_asset(text, binding, [(row, bad)])

        utf16 = b'\xff\xfe' + '<cue/>Go!'.encode('utf-16-le')
        script = utf16.decode('utf-8', 'surrogateescape')
        binding, (row,), _ = unity.text_asset_entries('part', script)
        result = unity.render_text_asset(script, binding, [(row, '前进')])
        self.assertEqual(result.encode('utf-8', 'surrogateescape'), b'\xff\xfe' + '<cue/>前进'.encode('utf-16-le'))
        self.assertEqual(unity.text_asset_entries('part', result)[1][0]['path'], row['path'])

    @unittest.skipUnless(unity.available(), 'UnityPy is required for serialized fixture readback')
    def test_worker_protects_both_styles_and_legacy_paragraph_targets(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            game = unity_game(root, bundle=True)
            relative = Path('Fixture_Data/text.bundle')
            _, bundle = unity.load_carrier(game / relative)
            xml = '<turn zone="a > b"/>  Who goes there…?  <pause/>\r\n<line>We sail at dusk!</line>'
            sources = [('CueSet', ' [ACTOR=Harbor Pilot][TONE=calm]  Who goes there…?  \r\n'
                        '[CUT]...\n[FLAG]pending_state\n[CUT]  Stay for {0} bells!\t'),
                       ('deck.xml', xml), ('deck.txt', xml)]
            for index, (name, text) in enumerate(sources, 1):
                obj = next(obj for obj in unity.objects(bundle).values() if obj.path_id == index)
                tree = obj.parse_as_dict()
                tree.update(m_Name=name, m_Script=text)
                obj.save_typetree(tree)
            (game / relative).write_bytes(bundle.save(packer='original'))
            original = (game / relative).read_bytes()
            work = root / 'work'
            rows = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})['units']
            selected = [row for row in rows if row['context'].get('asset') in dict(sources)]
            self.assertEqual([row['source'] for row in selected[:4]], [
                'Who goes there…?', 'Stay for {{CTRL0001}} bells!', 'Who goes there…?', 'We sail at dusk!'])
            legacy, = selected[4:]
            self.assertEqual(legacy['context']['field'], [0, len(xml)])
            self.assertTrue(legacy['id'].endswith(':00001'))
            self.assertEqual(legacy['source'], '{{CTRL0001}}Who goes there…?{{CTRL0002}}We sail at dusk!{{CTRL0003}}')
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            replacements = {'Who goes there…?': '远处走来的朋友，你是谁呀？',
                            'Stay for {{CTRL0001}} bells!': '请在这里等到第{{CTRL0001}}声钟响！',
                            'We sail at dusk!': '等太阳落山后我们就启航！'}
            replacements[legacy['source']] = ('{{CTRL0001}}' + replacements['Who goes there…?']
                                               + '{{CTRL0002}}' + replacements['We sail at dusk!'] + '{{CTRL0003}}')
            translations = [{'id': row['id'], 'translation': replacements[row['source']]} for row in selected]
            built = root / 'built'
            worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': translations})
            _, actual = unity.load_carrier(built / relative)
            for index, (_, text) in enumerate(sources, 1):
                obj = next(obj for obj in unity.objects(actual).values() if obj.path_id == index)
                expected = text.replace('Who goes there…?', replacements['Who goes there…?']).replace(
                    'Stay for {0} bells!', '请在这里等到第{0}声钟响！').replace('We sail at dusk!', replacements['We sail at dusk!'])
                self.assertEqual(obj.parse_as_dict()['m_Script'].encode(), expected.encode())
            self.assertEqual((game / relative).read_bytes(), original)
            output = root / 'output'
            worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built),
                             'outputDir': str(output), 'share': False})
            reread = worker.extract({'gameDir': str(output), 'workspaceDir': str(root / 'reread')})['units']
            self.assertEqual({r['id']: r['source'] for r in reread},
                             {r['id']: replacements.get(r['source'], r['source']) for r in rows})
