"""Use actual compiled consumer evidence during native import, not another paid approval."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import worker
import unity_native as unity
from test_native_review import review_game
from test_unity_native import unity_game
from test_unity_semantics import COMPILER, SOURCE


@unittest.skipUnless(unity.available() and COMPILER.is_file(), 'UnityPy and Windows managed compiler are required')
class AutomaticDisplayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='pinhao-automatic-display-')
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_pending_managed_code_group_queries_and_commits_through_native_review(self):
        game, _ = review_game(self.root)
        work = self.root / 'review-work'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        issue = next(item for item in extracted['reviewItems']
                     if item.get('kind') == unity.unity_semantics.CODE_REVIEW_KIND
                     and item.get('script', {}).get('className') == 'Neutral.BusinessOnlyLines')
        detail = worker.COMMANDS['native_review']({'workspaceDir': str(work), 'groupId': issue['groupId']})
        group = detail['groups'][0]
        self.assertEqual(group['candidateType'], 'managed-code')
        self.assertEqual(group['groupId'], issue['groupId'])
        self.assertFalse(group['verifiedDisplayInputs'])
        output = self.root / 'reviewed'
        result = worker.COMMANDS['native_adapt']({'workspaceDir': str(work), 'outputDir': str(output),
            'decisions': [{'groupId': group['groupId'], 'evidenceHash': group['evidenceHash'],
                           'disposition': 'non-display', 'fields': [],
                           'reason': 'The producer array is consumed only by a business save key.'}]})
        self.assertEqual(result['addedUnits'], 0)
        self.assertFalse(any(item.get('groupId') == group['groupId']
                             and item.get('kind') == unity.unity_semantics.CODE_REVIEW_KIND
                             for item in result['reviewItems']))

    def test_known_consumers_import_without_model_and_keep_logic_identity_on_writeback(self):
        game, carrier = review_game(self.root)
        work = self.root / 'work'
        result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        source = {row['source'] for row in result['units']}
        self.assertTrue({'A custom heading.', 'A complete first sentence.', 'A complete second sentence.',
                         'A traveler waves hello.'} <= source)
        self.assertNotIn('END_SCENE', source)
        self.assertNotIn('event_1', source)
        self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
        row = next(row for row in result['units'] if row['source'] == 'A complete first sentence.')
        built = self.root / 'built'
        report = worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                               'translations': [{'id': row['id'], 'translation': '一段完整中文。'}]})
        self.assertTrue(report['displayValidation'][0]['originalBusinessIlUnchanged'])
        self.assertTrue(report['displayValidation'][0]['sourceIdentifiersUnchanged'])
        _, asset = unity.load_carrier(built / carrier.relative_to(game))
        tree = unity.objects(asset)['@:9'].parse_as_dict()
        self.assertEqual(tree['chapters'][0]['lines'][0]['caption'], row['source'])
        self.assertEqual(tree['internalTarget'], 'END_SCENE')

    def test_static_scene_snapshot_and_live_concat_fragment_translate_independently(self):
        game = unity_game(self.root)
        carrier = game / 'Fixture_Data/resources.assets'
        _, top = unity.load_carrier(carrier)
        obj = unity.objects(top)['@:7']
        tree = obj.parse_as_dict()
        tree['m_Text'] = 'Ingredients  0'
        obj.save_typetree(tree)
        carrier.write_bytes(top.save(packer='original'))
        managed = game / 'Fixture_Data/Managed'
        managed.mkdir()
        assembly = managed / 'Assembly-CSharp.dll'
        subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/target:exe', '/out:' + str(assembly), str(SOURCE)],
                       check=True, capture_output=True)
        before = {rel: file.read_bytes() for rel, file in worker.files_in(game)}
        work = self.root / 'coexist'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        static_row = next(row for row in extracted['units'] if row['source'] == 'Ingredients  0')
        fragment_row = next(row for row in extracted['units'] if row['source'] == 'Ingredients  '
                            and row['context'].get('type') == 'ManagedMethod')
        built = self.root / 'coexist-built'
        report = worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                               'translations': [{'id': static_row['id'], 'translation': '食材  0'},
                                                {'id': fragment_row['id'], 'translation': '食材  '}]})
        self.assertTrue(report['displayValidation'][0]['originalBusinessIlUnchanged'])
        _, actual = unity.load_carrier(built / carrier.relative_to(game))
        static = unity.objects(actual)['@:7'].parse_as_dict()
        self.assertEqual(static['m_Text'], '食材  0')
        self.assertEqual(static['internalTarget'], 'INTERNAL_UI_TARGET')
        executable = self.root / 'CoexistFixture.exe'
        executable.write_bytes((built / 'Fixture_Data/Managed/Assembly-CSharp.dll').read_bytes())
        dynamic = subprocess.run([str(executable), 'dynamic'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(dynamic[0], '食材  42')
        self.assertEqual({rel: file.read_bytes() for rel, file in worker.files_in(game)}, before)

    def test_equal_site_and_source_share_existing_joint_write_contract(self):
        game, carrier = review_game(self.root)
        _, asset = unity.load_carrier(carrier)
        obj = unity.objects(asset)['@:9']
        tree = obj.parse_as_dict()
        tree['chapters'][0]['lines'][1]['caption'] = tree['chapters'][0]['lines'][0]['caption']
        obj.save_typetree(tree)
        carrier.write_bytes(asset.save(packer='original'))
        work = self.root / 'work'
        result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        rows = [row for row in result['units'] if row['source'] == 'A complete first sentence.']
        self.assertEqual(len(rows), 2)
        manifest, _ = worker.native.load_work(work)
        self.assertEqual(manifest['units'][rows[0]['id']]['sync_group'], manifest['units'][rows[1]['id']]['sync_group'])
        with self.assertRaisesRegex(ValueError, 'Shared display fields must match'):
            worker.build({'workspaceDir': str(work), 'outputDir': str(self.root / 'conflict'),
                          'translations': [{'id': rows[0]['id'], 'translation': '译法甲'},
                                           {'id': rows[1]['id'], 'translation': '译法乙'}]})


if __name__ == '__main__':
    unittest.main()
