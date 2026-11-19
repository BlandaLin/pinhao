"""TextAsset naming is discovery, not authority to translate arbitrary values."""
import json
from pathlib import Path
import tempfile
import unittest

import worker
import native_review
import unity_native as unity


class TextAssetPolicyTests(unittest.TestCase):
    def test_indexed_extensionless_table_only_edits_the_selected_encoded_cell(self):
        import csv
        import io
        for delimiter in (',', '\t'):
            with self.subTest(delimiter=delimiter):
                rows = [['id', 'text', 'target'], ['start', 'The bell, "twice".\nStay here.', 'dock'],
                        ['dock', 'The last ferry.', 'end']]
                stream = io.StringIO(newline='')
                csv.writer(stream, delimiter=delimiter, quoting=csv.QUOTE_ALL, lineterminator='\r\n').writerows(rows)
                original = stream.getvalue()
                text = (b'\xfe\xff' + original.encode('utf-16-be')).decode('utf-8', 'surrogateescape')
                self.assertFalse(unity.text_asset_entries('Harbour02', text)[1])
                binding, found, issue = unity.text_asset_entries('Harbour02', text, indexed=True)
                self.assertIsNone(issue)
                self.assertEqual([r['source'] for r in found], [rows[1][1], rows[2][1]])
                translation = '船长说"出发"。\n听到铃声。'
                rebuilt = unity.render_text_asset(text, binding, [(found[0], translation)]).encode('utf-8', 'surrogateescape')
                expected = original.replace('The bell, ""twice"".\nStay here.', '船长说""出发""。\n听到铃声。')
                self.assertEqual(rebuilt, b'\xfe\xff' + expected.encode('utf-16-be'))
                self.assertEqual(list(csv.reader(io.StringIO(expected, newline=''), delimiter=delimiter)),
                                 [rows[0], ['start', translation, 'dock'], rows[2]])
        for bad in ('id,target\nenter,DOCK_STATE\n', 'id,name\nenter,InternalName\n',
                    'text,secret\nTitle,key\n', 'id,text,text\nenter,Draft,Draft\n'):
            self.assertFalse(unity.decoded_text_entries('RouteSeals', bad, indexed=True)[1])

    def test_filename_does_not_authorize_logic_strings_or_arrays(self):
        text = json.dumps({'mode': 'BATTLE_MODE_A', 'saveSlot': 'slot_01', 'states': ['state_pending']})
        for name in ('Localization.json', 'settings.json'):
            binding, entries, issue = unity.decoded_text_entries(name, text)
            self.assertEqual(entries, [])
            self.assertEqual(issue, 'json_display_schema_required')

    def test_explicit_display_fields_survive_and_nested_identity_is_not_inherited(self):
        text = json.dumps({'id': 'scene_1', 'text': 'A complete sentence.',
                           'data': {'caption': 'A quiet morning.', 'mode': 'DO_NOT_CHANGE'},
                           'states': ['state_pending'], 'name': 'Guide'})
        _, entries, issue = unity.decoded_text_entries('Localization.json', text)
        self.assertEqual({tuple(x['path']) for x in entries}, {('text',), ('data', 'caption'), ('name',)})
        self.assertIsNone(issue)

    def test_display_array_remains_complete_and_names_alone_do_not_qualify(self):
        _, entries, _ = unity.decoded_text_entries('story.json', '{"text":["One morning.","One evening."],"name":"SCENE_A"}')
        self.assertEqual([x['source'] for x in entries], ['One morning.', 'One evening.', 'SCENE_A'])
        self.assertEqual(unity.decoded_text_entries('Localization.json', '{"name":"SCENE_A"}')[1], [])

    def test_multi_locale_csv_requires_source_selection_and_never_translates_key(self):
        text = 'Key,ja,en\r\nwelcome,Japanese source,English reference\r\n'
        _, entries, issue = unity.decoded_text_entries('Localization.csv', text)
        self.assertEqual(entries, [])
        self.assertEqual(issue, 'csv_language_selection_required')
        binding, entries, issue = unity.decoded_text_entries('Localization.csv', text, source_language='ja')
        self.assertIsNone(issue)
        self.assertEqual([x['path'] for x in entries], [[1, 1]])
        self.assertEqual(entries[0]['language'], 'ja')
        rewritten = unity.render_decoded_text(text, binding, [(entries[0], 'Changed source, longer')])
        self.assertEqual(rewritten, 'Key,ja,en\r\nwelcome,"Changed source, longer",English reference\r\n')

    def test_one_locale_table_has_explicit_identity_and_duplicate_keys_are_not_collapsed(self):
        binding, entries, issue = unity.decoded_text_entries('Localization.csv', 'Key,en\nx,First sentence\nx,Second sentence\n')
        self.assertIsNone(issue)
        self.assertEqual([x['path'] for x in entries], [[1, 1], [2, 1]])
        self.assertEqual([x['key'] for x in entries], ['x', 'x'])
        self.assertEqual(binding['duplicateKeys'], ['x'])

    def test_language_selection_is_exact_and_missing_is_not_a_fallback(self):
        text = 'key,ja,en\nx,Japanese source,English reference\n'
        for language in ('fr', 'key'):
            _, entries, issue = unity.decoded_text_entries('Localization.csv', text, source_language=language)
            self.assertEqual(entries, [])
            self.assertEqual(issue, 'csv_source_language_missing')

    def test_selected_locale_can_hold_a_slash_label_while_its_neighbor_remains_a_reference(self):
        for name, text in [('Menu.csv', 'id,en,ja\nsave,Save/Load,保存／読込\n'),
                           ('Menu.json', '{"id":"save","en":"Save/Load","ja":"保存／読込"}')]:
            with self.subTest(name=name):
                binding, entries, issue = unity.decoded_text_entries(name, text, source_language='en')
                self.assertIsNone(issue)
                selected, = entries
                self.assertEqual((selected['source'], selected['language'], selected['key']), ('Save/Load', 'en', 'save'))
                localized = unity.render_decoded_text(text, binding, [(selected, '存档／读档')])
                self.assertIn('存档／读档', localized)
                self.assertIn('保存／読込', localized)

    def test_existing_name_with_display_description_is_retained_without_filename_authority(self):
        _, entries, issue = unity.decoded_text_entries('items.csv', 'id,name,description\nx,Quiet stone,A warm stone.\n')
        self.assertIsNone(issue)
        self.assertEqual([entry['path'] for entry in entries], [[1, 1], [1, 2]])
        self.assertEqual(unity.decoded_text_entries('Localization.csv', 'id,name\nx,STATE_PENDING\n')[1], [])

    def test_json_locale_row_requires_selection_preserving_identity_and_reference(self):
        text = '{"rows":[{"key":"greeting","ja":"Japanese source","en":"English reference"}]}'
        _, entries, issue = unity.decoded_text_entries('Localization.json', text)
        self.assertEqual(entries, [])
        self.assertEqual(issue, 'json_language_selection_required')
        binding, entries, issue = unity.decoded_text_entries('Localization.json', text, source_language='en')
        self.assertEqual([x['path'] for x in entries], [['rows', 0, 'en']])
        self.assertEqual(entries[0]['language'], 'en')
        actual = json.loads(unity.render_decoded_text(text, binding, [(entries[0], 'Changed reference')]))
        self.assertEqual(actual['rows'][0]['key'], 'greeting')
        self.assertEqual(actual['rows'][0]['ja'], 'Japanese source')

    def test_unrecognized_language_and_translation_words_do_not_authorize_arbitrary_data(self):
        _, entries, _ = unity.decoded_text_entries('Localization.json', '{"mode":{"translation":"state_pending"},"value":"slot_01","en":"state_active"}')
        self.assertEqual(entries, [])


@unittest.skipUnless(unity.available(), 'UnityPy is required')
class TextAssetNativePolicyTests(unittest.TestCase):
    def test_bundle_source_table_path_is_bound_to_its_published_object(self):
        from test_unity_native import unity_bundle, unity_game, unity_serialized
        from test_unity_textasset_delimited import player_manager
        with tempfile.TemporaryDirectory(prefix='unity-published-sheet-') as temporary:
            root = Path(temporary)
            game = unity_game(root, bundle=True)
            carrier = game / 'Fixture_Data/text.bundle'
            _, top = unity.load_carrier_bytes(unity_bundle(unity_serialized(container=True)))
            indexed = {obj.path_id: obj for obj in unity.objects(top).values()}
            texts = {1: 'A published chapter.', 2: 'An unlisted draft.', 3: 'A second published notice.',
                     4: 'Uncertain first version.', 5: 'Uncertain other version.'}
            for path_id, words in texts.items():
                obj = indexed[path_id]
                tree = obj.parse_as_dict()
                separator = '\t' if path_id == 3 else ','
                tree.update(m_Name='Ferry02', m_Script=f'key{separator}text\nx{separator}{words}\n')
                obj.save_typetree(tree)
            directory = indexed[17]
            tree = directory.parse_as_dict()
            exports = [('Ferry02.csv', 1), ('Station.TSV', 3), ('Sign.csv', 4), ('SIGN.CSV', 5),
                       ('Missing.csv', 4), ('Missing.csv', 999)]
            tree['m_Container'] = [('Assets/Chapters/' + name, {'preloadIndex': 0, 'preloadSize': 0,
                                    'asset': {'m_FileID': 0, 'm_PathID': ident}}) for name, ident in exports]
            directory.save_typetree(tree)
            carrier.write_bytes(top.save(packer='original'))
            for layout in ('bundle-only', 'player-with-chapter'):
                with self.subTest(layout=layout):
                    if layout == 'player-with-chapter':
                        # Player resource keys refer only to its loose files. The chapter
                        # is loaded through the standalone bundle's own export directory.
                        (game / 'Fixture_Data/globalgamemanagers').write_bytes(player_manager([1]))
                        (game / 'Fixture_Data/resources.assets').write_bytes(unity_serialized())
                        chapter = game / 'AssetBundles/StandaloneWindows/chapter02'
                        chapter.parent.mkdir(parents=True)
                        carrier.rename(chapter)
                        carrier = chapter
                    result = worker.extract({'gameDir': str(game), 'workspaceDir': str(root / layout)})
                    chapter_file = carrier.relative_to(game).as_posix()
                    published = [row['source'] for row in result['units'] if row['source'] in texts.values()
                                 and row['context']['carrier'] == chapter_file]
                    self.assertCountEqual(published, [texts[1], texts[3]])
                    failures = {item['name']: item['detail'] for item in result['reviewItems']
                                if item.get('kind') == 'bundle_table_reference_requires_review' and item['file'] == chapter_file}
                    self.assertEqual(set(failures), {'Assets/Chapters/Sign.csv', 'Assets/Chapters/Missing.csv'})
                    self.assertIn('CAB-fixture:5', failures['Assets/Chapters/Sign.csv'])
                    self.assertIn('pathID=999', failures['Assets/Chapters/Missing.csv'])

    def test_language_choice_uses_native_review_and_keeps_reference_column(self):
        from test_unity_native import unity_game
        from test_unity_textasset_delimited import player_manager
        for name, text, language, source_value in (
                ('Localization.csv', 'key,ja,en\r\nx,Japanese source,English reference\r\n', 'ja', 'Japanese source'),
                ('Harbour02', 'key\tja\ten\r\nx\t"Japanese source"\tEnglish reference\r\n', 'ja', 'Japanese source'),
                ('Localization.json', '{"rows":[{"key":"x","ja":"Japanese source","en":"English reference"}]}', 'en', 'English reference')):
            with self.subTest(name=name), tempfile.TemporaryDirectory(prefix='unity-language-review-') as temporary:
                root = Path(temporary)
                game = unity_game(root)
                path = game / 'Fixture_Data/resources.assets'
                if name == 'Harbour02':
                    (path.parent / 'globalgamemanagers').write_bytes(player_manager([1]))
                _, before = unity.load_carrier(path)
                obj = unity.objects(before)['@:1']
                tree = obj.parse_as_dict()
                tree.update(m_Name=name, m_Script=text)
                obj.save_typetree(tree)
                path.write_bytes(before.save(packer='original'))
                original = path.read_bytes()
                work = root / 'work'
                extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
                self.assertNotIn(source_value, [row['source'] for row in extracted['units']])
                diagnostic, = [item for item in extracted['reviewItems'] if item.get('name') == name]
                self.assertEqual(diagnostic['category'], 'native-schema')
                self.assertIn('native_review', diagnostic['detail'])
                self.assertIn('语言设置', diagnostic['detail'])
                inspected = native_review.inspect({'workspaceDir': str(work)}, worker)
                group = next(group for group in inspected['groups'] if group.get('candidateType') == 'textasset-language')
                self.assertEqual({tuple(field['path']) for field in group['fields']}, {('language', 'ja'), ('language', 'en')})
                decision = {'groupId': group['groupId'], 'evidenceHash': group['evidenceHash'], 'disposition': 'display',
                            'fields': [{'path': ['language', language], 'kind': 'localized_string'}],
                            'reason': 'Select the actual source language; preserve key and reference language.'}
                stale = dict(decision, evidenceHash='0' * 64)
                with self.assertRaisesRegex(worker.WorkerError, 'evidence changed'):
                    native_review.adapt({'workspaceDir': str(work), 'outputDir': str(root / 'stale'), 'decisions': [stale]}, worker)
                adapted = root / 'adapted'
                result = native_review.adapt({'workspaceDir': str(work), 'outputDir': str(adapted), 'decisions': [decision]}, worker)
                self.assertEqual(result['addedUnits'], 1)
                self.assertTrue(worker.roundtrip({'workspaceDir': str(adapted)})['byteIdentical'])
                row = next(row for row in result['units'] if row['source'] == source_value)
                output = root / 'built'
                worker.build({'workspaceDir': str(adapted), 'outputDir': str(output),
                              'translations': [{'id': row['id'], 'translation': 'Changed complete sentence'}]})
                _, actual = unity.load_carrier(output / 'Fixture_Data/resources.assets')
                self.assertEqual(unity.objects(actual)['@:1'].parse_as_dict()['m_Script'], text.replace(source_value, 'Changed complete sentence') if not name.endswith('.json') else
                                 json.dumps({'rows': [{'key': 'x', 'ja': 'Japanese source', 'en': 'Changed complete sentence'}]}, ensure_ascii=False, indent=2))
                repeated = native_review.adapt({'workspaceDir': str(adapted), 'outputDir': str(root / 'repeated'), 'decisions': [decision]}, worker)
                self.assertEqual(repeated['addedUnits'], 0)
                conflicting = dict(decision, fields=[{'path': ['language', 'en' if language == 'ja' else 'ja'], 'kind': 'localized_string'}])
                with self.assertRaisesRegex(ValueError, 'conflicts'):
                    native_review.adapt({'workspaceDir': str(adapted), 'outputDir': str(root / 'conflicting'), 'decisions': [conflicting]}, worker)
                self.assertEqual(path.read_bytes(), original)

    def test_empty_locale_columns_do_not_dispatch_an_unavailable_native_review(self):
        from test_unity_native import unity_game
        with tempfile.TemporaryDirectory(prefix='unity-empty-language-review-') as temporary:
            root = Path(temporary)
            path = unity_game(root) / 'Fixture_Data/resources.assets'
            _, before = unity.load_carrier(path)
            obj = unity.objects(before)['@:1']
            tree = obj.parse_as_dict()
            tree.update(m_Name='Empty.csv', m_Script='key,ja,en\r\nx,,\r\n')
            obj.save_typetree(tree)
            path.write_bytes(before.save(packer='original'))
            work = root / 'work'
            extracted = worker.extract({'gameDir': str(path.parent.parent), 'workspaceDir': str(work)})
            diagnostic, = [item for item in extracted['reviewItems'] if item.get('name') == 'Empty.csv']
            self.assertEqual((diagnostic['kind'], diagnostic['category']),
                             ('unity_language_table_values_unresolved', 'extraction-failure'))
            inspected = native_review.inspect({'workspaceDir': str(work)}, worker)
            self.assertFalse(any(group.get('candidateType') == 'textasset-language' for group in inspected['groups']))

    def test_normal_worker_extract_and_native_csv_write_preserve_other_objects(self):
        from test_unity_native import unity_game
        with tempfile.TemporaryDirectory(prefix='unity-language-policy-') as temporary:
            root = Path(temporary)
            game = unity_game(root, bundle=True)
            carrier = game / 'Fixture_Data/text.bundle'
            _, before = unity.load_carrier(carrier)
            indexed = unity.objects(before)
            first_key = next(key for key, obj in indexed.items() if obj.path_id == 1)
            second_key = next(key for key, obj in indexed.items() if obj.path_id == 2)
            obj = indexed[first_key]
            tree = obj.parse_as_dict()
            tree.update(m_Name='Localization.json', m_Script='{"mode":"BATTLE_MODE_A","states":["state_pending"]}')
            obj.save_typetree(tree)
            obj = indexed[second_key]
            tree = obj.parse_as_dict()
            original_text = 'Key,ja,en\r\nwelcome,"Source, sentence",English reference\r\nwelcome,Second source,Second reference\r\n'
            tree.update(m_Name='Localization.csv', m_Script=original_text)
            obj.save_typetree(tree)
            carrier.write_bytes(before.save(packer='original'))
            source_bytes = carrier.read_bytes()
            work = root / 'work'
            extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work), 'sourceLanguage': 'ja'})
            self.assertFalse(any(row['source'] in ('BATTLE_MODE_A', 'state_pending', 'English reference') for row in extracted['units']))
            rows = [row for row in extracted['units'] if row['context'].get('object') == second_key]
            self.assertEqual([row['source'] for row in rows], ['Source, sentence', 'Second source'])
            self.assertTrue(all(row['context']['language'] == 'ja' and row['context']['key'] == 'welcome' for row in rows))
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            output = root / 'built'
            worker.build({'workspaceDir': str(work), 'outputDir': str(output), 'translations': [
                {'id': rows[0]['id'], 'translation': 'Changed, complete sentence'}]})
            _, built = unity.load_carrier(output / 'Fixture_Data/text.bundle')
            self.assertEqual(unity.objects(built)[second_key].parse_as_dict()['m_Script'],
                             original_text.replace('"Source, sentence"', '"Changed, complete sentence"'))
            _, source = unity.load_carrier(carrier)
            self.assertEqual(carrier.read_bytes(), source_bytes)
            unity.verify_carrier(source, built, {second_key: unity.objects(built)[second_key].parse_as_dict()})


if __name__ == '__main__':
    unittest.main()
