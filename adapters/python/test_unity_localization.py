"""Smart String branch ownership, independent edits and preservation of the surrounding format."""
import copy
from pathlib import Path
import tempfile
import unittest

import worker
import native_review
import unity_localization as localization
import unity_native as unity
import text_formats


KEY = 9007199254741001
VALUE = 'Log: {count:p(en): The ferry is here | {} ferries are here }. Total: {balance:N2}.'


def table(value=VALUE):
    return {'m_LocaleId': {'m_Code': 'en'}, 'm_Metadata': {'m_Items': [{'rid': 7}]},
            'references': {'version': 2, 'RefIds': [
                {'rid': 7, 'type': localization.SMART_TAG, 'data': {'m_SharedEntries': [{'id': KEY}]}}]},
            'm_TableData': [{'m_Id': KEY, 'm_Localized': value},
                            {'m_Id': KEY+1, 'm_Localized': 'Keep this line.'}]}


class LocalizationTests(unittest.TestCase):
    @unittest.skipUnless(unity.available(), 'Prepare UnityPy before native review tests')
    def test_selecting_a_language_keeps_the_diagnostic_for_an_unrepresentable_row(self):
        from test_unity_native import unity_game
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = unity_game(root)
            carrier = game / 'Fixture_Data/resources.assets'
            _, top = unity.load_carrier(carrier)
            asset = top.objects[1]
            tree = asset.parse_as_dict()
            tree.update(m_Name='Localization.csv', m_Script='key,en,ja\nboard,Read {{coins}}.,Board JA\nlink,Read https{0}://harbor.invalid,Link JA\n')
            asset.save_typetree(tree)
            carrier.write_bytes(top.save())
            work, adapted = root / 'work', root / 'adapted'
            worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            groups = native_review.inspect({'workspaceDir': str(work)}, worker)['groups']
            group = next(g for g in groups if g.get('candidateType') == 'textasset-language')
            decision = {'groupId': group['groupId'], 'evidenceHash': group['evidenceHash'], 'disposition': 'display',
                        'fields': [{'path': ['language', 'en'], 'kind': 'localized_string'}], 'reason': 'The chapter reads English.'}
            result = native_review.adapt({'workspaceDir': str(work), 'outputDir': str(adapted), 'decisions': [decision]}, worker)
            self.assertEqual(result['addedUnits'], 1)
            self.assertTrue(worker.roundtrip({'workspaceDir': str(adapted)})['byteIdentical'])
            refreshed = native_review.inspect({'workspaceDir': str(adapted), 'acceptedOnly': True, 'coverageOnly': True}, worker)
            for items in (result['reviewItems'], refreshed['reviewItems']):
                self.assertFalse(any('language_selection_required' in i['kind'] for i in items))
                issue, = [i for i in items if i['kind'] == 'unity_display_controls_require_review']
                self.assertEqual((issue['object'], issue['key'], issue['language'], issue['category']), ('@:1', 'link', 'en', 'extraction-failure'))

    @unittest.skipUnless(unity.available(), 'Prepare UnityPy before native worker tests')
    def test_literal_braces_and_one_unrepresentable_row_in_a_native_table(self):
        from test_unity_native import unity_game
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = unity_game(root, extra=True)
            carrier = Path('Fixture_Data/resources.assets')
            _, top = unity.load_carrier(game / carrier)
            obj = top.objects[16]
            source = obj.parse_as_dict()
            messages = ['Read {{coins}}, {{{0}}}, {{CTRL0001}} and {{LINE0001}}.',
                        'Read left { or use a newline\nthen close }}.',
                        'Read https{0}://harbor.invalid', 'Read the next chapter.']
            source['m_TableData'] = [{'m_Id': KEY + i, 'm_Localized': value} for i, value in enumerate(messages)]
            obj.save_typetree(source)
            original = top.save()
            (game / carrier).write_bytes(original)
            work, built, output = (root / name for name in ('work', 'built', 'output'))
            result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            rows = [r for r in result['units'] if r['context']['object'] == '@:16']
            self.assertEqual([r['context']['field'][1] for r in rows], [0, 1, 3])
            self.assertEqual([(r['object'], r['field']) for r in result['reviewItems']
                              if r['kind'] == 'unity_display_controls_require_review'], [('@:16', ['m_TableData', 2, 'm_Localized'])])
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            edits = [{'id': r['id'], 'translation': r['source'].replace('Read', '查看')} for r in rows]
            worker.build({'workspaceDir': str(work), 'outputDir': str(built), 'translations': edits})
            worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(built), 'outputDir': str(output)})
            _, after = unity.load_carrier(output / carrier)
            for index in (0, 1, 3):
                source['m_TableData'][index]['m_Localized'] = messages[index].replace('Read', '查看')
            self.assertEqual(after.objects[16].parse_as_dict(), source)
            self.assertEqual((game / carrier).read_bytes(), original)

    def test_multiple_edits_share_a_template_without_changing_its_syntax(self):
        source = table()
        rows, issue = localization.entries(source, unity.visible_text)
        self.assertIsNone(issue)
        self.assertEqual([row['source'] for row in rows],
                         ['Log:', 'The ferry is here', '{} ferries are here', '. Total: {balance:N2}.', 'Keep this line.'])
        self.assertEqual([(r['language'], r['key'], r['branch']) for r in rows[1:3]],
                         [('en', str(KEY), 'count · 复数形式 1'), ('en', str(KEY), 'count · 复数形式 2')])
        changed = copy.deepcopy(source)
        localization.apply(changed, [(rows[2], '{} 艘船靠岸了'), (rows[0], '日志：'), (rows[1], '渡船靠岸了')])
        self.assertEqual(changed['m_TableData'][0]['m_Localized'],
                         '日志： {count:p(en): 渡船靠岸了 | {} 艘船靠岸了 }. Total: {balance:N2}.')
        self.assertEqual(changed['references'], source['references'])
        self.assertEqual(changed['m_TableData'][1], source['m_TableData'][1])
        with self.assertRaises(ValueError):
            localization.apply(changed, [(rows[1], '船')])
        for control in ('|', '{', '}', '\\', '{}'):
            with self.subTest(control=control), self.assertRaises(ValueError):
                text_formats.check_plain('ferry' + control, 'unity_smart')

    def test_unknown_nested_escaped_and_malformed_formats_leave_other_rows_available(self):
        for template in ('Wait for {0:custom:{n}}', 'Use {{double braces}}.', r'Use \{here\}.',
                         '{0:list:a|b}', '{n:plural:one|{other:plural:a|b}}', '{n:plural:one|many',
                         '{n:plural:one}', '{n:plural:one|many} and {n:custom:x}'):
            with self.subTest(template=template):
                rows, issue = localization.entries(table(template), unity.visible_text)
                self.assertEqual(issue, 'unity_smart_format_requires_review')
                self.assertEqual([row['source'] for row in rows], ['Keep this line.'])

    def test_tags_must_belong_to_the_entry_or_be_registered_in_the_first_matching_table_tag(self):
        source = table('{0:plural:Ferry|Ferries}')
        tag = source['references']['RefIds'][0]
        source['references']['RefIds'].append({**tag, 'rid': 11, 'data': {'m_Entries': []}})
        source['m_Metadata']['m_Items'].insert(0, {'rid': 11})
        rows, _ = localization.entries(source, unity.visible_text)
        self.assertEqual([r['source'] for r in rows], ['Keep this line.'])
        source['m_TableData'][0]['m_Metadata'] = {'m_Items': [{'rid': 7}]}
        rows, _ = localization.entries(source, unity.visible_text)
        self.assertEqual([r['source'] for r in rows], ['Ferry', 'Ferries', 'Keep this line.'])
        tag['type'] = {**tag['type'], 'asm': 'Custom.Game'}
        for field, bad in [('references', {'version': 2, 'RefIds': 1}), ('m_Metadata', {'m_Items': False})]:
            modified = {**source, field: bad}
            self.assertEqual([r['source'] for r in localization.entries(modified, unity.visible_text)[0]], ['Keep this line.'])
