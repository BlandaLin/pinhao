"""Executable neutral proof that display localization preserves identities and save keys."""
import hashlib
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

import unity_semantics as semantic
from unity_managed_tool import run_json

COMPILER = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
SOURCE = Path(__file__).resolve().parents[2] / 'packages/runtime/managed/DisplayFixture.cs'


class CompositeFormatTests(unittest.TestCase):
    def test_reordering_reuse_and_escaped_braces_keep_the_same_bindings(self):
        semantic.check_fragment_boundaries('Rate {0,-8:D2} / {1} ({{0}})',
                                           '（{{0}}）{1} / {00, -08 :D2} / {1}',
                                           'site', site_kind='format-template')
        semantic.check_fragment_boundaries('Label {{', '标签 {{5}}', 'site', site_kind='format-template')
        semantic.check_fragment_boundaries('Badge {0}', '徽章 {3}', 'site', site_kind='concat-fragment')
        semantic.check_fragment_boundaries('Badge {0}', '徽章 {3}', 'legacy-site')

    def test_missing_added_changed_or_malformed_format_items_are_rejected(self):
        for candidate in ('等级', '等级 {{0}}', '等级 {0} {3}', '等级 {0:D2}', '等级 {0,4}', '等级 {0} {',
                          '等级 {0} }', '等级 {0} { 0}', '等级 {0} {0,+3}'):
            with self.subTest(candidate=candidate), self.assertRaisesRegex(ValueError, 'format template'):
                semantic.check_fragment_boundaries('Level {0}', candidate, 'site', site_kind='format-template')
        for source, candidate in (('Values {0} {0}', '数值 {0}'), ('Rate {0:D2}', '比率 {{{0:D2}}}')):
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, 'format template'):
                semantic.check_fragment_boundaries(source, candidate, 'site', site_kind='format-template')

    def test_manifest_transport_moves_only_template_controls(self):
        from worker import native
        from text_formats import protected
        source, controls, tokens = protected('<b>{0}</b> / {1}', 'unity_display')
        unit = {'id': 'text', 'syntax': 'unity_display', 'controls': controls, 'tokens': tokens,
                'contexts': [{'siteKind': 'format-template'}]}
        self.assertEqual(native.restore(source, unit), ['<b>{0}</b> / {1}'])
        self.assertEqual(native.restore('{{CTRL0001}}{{CTRL0004}}{{CTRL0003}} {0} {{0}}', unit), ['<b>{1}</b> {0} {{0}}'])
        for candidate in ('{0} {1}', '{{CTRL0003}}{1}{{CTRL0001}} {0}', source + ' {{CTRL9999}}'):
            with self.subTest(candidate=candidate), self.assertRaisesRegex(ValueError, 'placeholder count/order'):
                native.restore(candidate, unit)
        with self.assertRaisesRegex(ValueError, 'engine syntax'):
            native.restore(source + ' <i>', unit)
        unit['contexts'] = [{}]
        self.assertEqual(native.restore(source, unit), ['<b>{0}</b> / {1}'])
        with self.assertRaisesRegex(ValueError, 'placeholder count/order'):
            native.restore('{{CTRL0001}}{{CTRL0004}}{{CTRL0003}} {0} {{0}}', unit)


@unittest.skipUnless(COMPILER.is_file(), 'Windows .NET Framework compiler is required for executable Mono fixtures')
class UnitySemanticTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='pinhao-display-semantics-')
        self.root = Path(self.temp.name)
        self.assembly = self.root / 'Fixture.exe'
        subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/target:exe', '/out:' + str(self.assembly), str(SOURCE)], check=True, capture_output=True)

    def tearDown(self):
        self.temp.cleanup()

    def inspect(self, name='Neutral.Choice'):
        return semantic.run(['inspect', self.assembly, name])

    def test_deep_non_ascii_workspace_preserves_managed_display_evidence(self):
        directory = self.root / '中文工程'
        while len(str(directory)) < 270:
            directory /= 'episode-workbench-native-source'
        directory.mkdir(parents=True)
        assembly = directory / self.assembly.name
        assembly.write_bytes(self.assembly.read_bytes())
        expected = semantic.run(['inspect-code', self.assembly])
        self.assertTrue(expected['groups'])
        self.assertEqual(semantic.run(['inspect-code', assembly]), expected)

    def test_direct_and_indirect_display_consumers_keep_logic_and_saved_identity(self):
        original = self.assembly.read_bytes()
        report = self.inspect()
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        sites = [use for use in field['uses'] if use['displayOnly']]
        self.assertEqual(len(sites), 2)
        self.assertTrue(any('Message::Show' in ' '.join(use['calls']) for use in sites))
        self.assertTrue(any('Keys::Save' in ' '.join(use['calls']) and not use['displayOnly'] for use in field['uses']))
        plan = self.root / 'plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': use['siteId'], 'source': 'Neutral item', 'translation': '中性物品'} for use in sites]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'Localized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        self.assertEqual(result['bindings'], 2)
        actual = subprocess.run([str(output)], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['中性物品', '中性物品 accepted', 'Neutral item', 'Neutral item|Neutral item', 'True'])
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_display_readback_and_business_consumers_cannot_be_selected(self):
        report = self.inspect('Neutral.ReadbackChoice')
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        self.assertTrue(any(use['display'] for use in field['uses']))
        self.assertFalse(any(use['displayOnly'] for use in field['uses']))
        plan = self.root / 'unsafe.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': field['uses'][0]['siteId'], 'source': 'Neutral item', 'translation': 'Changed identity'}]}), encoding='utf-8')
        output = self.root / 'Unsafe.exe'
        with self.assertRaisesRegex(ValueError, 'isolated display consumer'):
            semantic.run(['patch', self.assembly, plan, output])
        self.assertFalse(output.exists())

    def test_tmp_getter_callsite_localizes_only_display_and_preserves_property_identity(self):
        original = self.assembly.read_bytes()
        report = self.inspect('Neutral.GetterChoice')
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        sites = [use for use in field['uses'] if use['displayOnly']]
        self.assertEqual(len(sites), 1)
        self.assertEqual(sites[0]['siteKind'], 'getter-result')
        self.assertTrue(any('Keys::Save' in ' '.join(use['calls']) and not use['displayOnly'] for use in field['uses']))
        plan = self.root / 'getter-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': sites[0]['siteId'], 'source': 'Neutral getter item', 'translation': '中性属性物品'}]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'GetterLocalized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        actual = subprocess.run([str(output), 'getter'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['中性属性物品', 'Neutral getter item', 'Neutral getter item'])
        self.assertEqual(self.assembly.read_bytes(), original)
        readback = self.inspect('Neutral.GetterReadback')
        self.assertFalse(any(use['displayOnly'] for row in readback['fields'] for use in row['uses']))

    def test_display_insertion_widens_short_branches_without_changing_control_flow(self):
        original = self.assembly.read_bytes()
        report = self.inspect('Neutral.ShortBranchChoice')
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        sites = [use for use in field['uses'] if use['displayOnly']]
        self.assertEqual(len(sites), 2)
        plan = self.root / 'branch-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': use['siteId'], 'source': 'Neutral item', 'translation': '中性物品'} for use in sites]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'BranchLocalized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        self.assertEqual(result['sites'], 2)
        actual = subprocess.run([str(output), 'branch'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['中性物品', '6', 'Neutral item'])
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_getter_forwarded_field_with_business_length_return_stays_pending(self):
        original = self.assembly.read_bytes()
        report = self.inspect('Neutral.GetterLengthBusiness')
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        site = next(use for use in field['uses'] if use['siteKind'] == 'getter-result'
                    and 'GetterLengthBusiness::Show' in use['method'])
        self.assertTrue(site['display'], 'the forwarded string genuinely reaches the UI')
        self.assertFalse(site['displayOnly'], 'a different consumer returns its length as a business value')
        self.assertTrue(site['unresolvedOrBusinessUse'])
        plan = self.root / 'business-length-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': site['siteId'], 'source': 'Neutral reward identity', 'translation': 'Changed reward'}]}), encoding='utf-8')
        output = self.root / 'BusinessLengthLocalized.exe'
        with self.assertRaisesRegex(ValueError, 'isolated display consumer'):
            semantic.run(['patch', self.assembly, plan, output])
        self.assertFalse(output.exists())
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_getter_forwarded_length_business_branch_is_not_proven_by_an_unrelated_substring(self):
        report = self.inspect('Neutral.GetterLengthBranchBusiness')
        field = next(field for field in report['fields'] if field['path'] == ['Identity'])
        site = next(use for use in field['uses'] if use['siteKind'] == 'getter-result'
                    and 'GetterLengthBranchBusiness::Show' in use['method'])
        self.assertTrue(site['display'])
        self.assertFalse(site['displayOnly'], 'a same-field Substring elsewhere does not make a reward branch presentation-only')
        self.assertTrue(site['unresolvedOrBusinessUse'])

    def test_source_hash_and_duplicate_site_identity_conflicts_fail_before_writing(self):
        report = self.inspect()
        use = next(use for field in report['fields'] for use in field['uses'] if use['displayOnly'])
        item = {'siteId': use['siteId'], 'source': 'Neutral item', 'translation': 'Neutral translation'}
        plan = self.root / 'conflict.json'
        for digest, bindings, message in [('0' * 64, [item], 'source assembly hash'),
                                          (report['assemblySha256'], [item, {**item, 'translation': 'Conflicting translation'}], 'Conflicting')]:
            plan.write_text(json.dumps({'assemblySha256': digest, 'bindings': bindings}), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, message):
                semantic.run(['patch', self.assembly, plan, self.root / 'Rejected.exe'])
            self.assertFalse((self.root / 'Rejected.exe').exists())

    def test_cross_type_ui_readback_and_overridable_dispatch_stay_pending(self):
        for name in ('Neutral.CrossChoice', 'Neutral.VirtualChoice', 'Neutral.AliasWriter'):
            with self.subTest(name=name):
                report = self.inspect(name)
                field = next(field for field in report['fields'] if field['path'] in (['Identity'], ['StorageKey']))
                self.assertTrue(field['uses'])
                self.assertFalse(any(use['displayOnly'] for use in field['uses']))

    def test_code_literals_are_complete_elements_and_dynamic_templates_stay_pending(self):
        report = semantic.run(['inspect-code', self.assembly])
        self.assertEqual(report['schema'], 'pinhao-unity-code-text-v1')
        group = next(group for group in report['groups'] if 'Neutral.DisplayTypewriter::Prepare' in group['method'])
        self.assertEqual([row['index'] for row in group['elements']], [0, 1, 2])
        self.assertEqual([row['source'] for row in group['elements']], ['Neutral first sentence.', 'Neutral second sentence.', None])
        self.assertEqual([row['supported'] for row in group['elements']], [True, True, False])
        self.assertEqual(group['elements'][2]['expressionKind'], 'unsupported-template')
        self.assertEqual(group['unsupportedTemplates'], 1)
        safe = [site for site in group['displaySites'] if site['displayOnly']]
        self.assertEqual({site['siteKind'] for site in safe}, {'presentation-store', 'array-element'})
        site = next(site for site in group['displaySites'] if site['displayOnly'])
        self.assertEqual(site['siteKind'], 'presentation-store')
        self.assertTrue(site['displayOnly'])
        self.assertTrue(any(use['role'] == 'length-metadata' for use in site['readUses']))
        self.assertTrue(any('UnityEngine.Debug::Log' in call for call in site['calls']))
        self.assertIn('not a whole-program numerical taint proof', report['scope'])

    def test_code_groups_scan_only_game_business_assemblies(self):
        managed = self.root / 'Game_Data/Managed'
        managed.mkdir(parents=True)
        business = managed / 'Assembly-CSharp.dll'
        framework = managed / 'UnityEngine.UI.dll'
        business.write_bytes(b'neutral business assembly')
        framework.write_bytes(b'neutral framework assembly')
        hashes = {'Game_Data/Managed/Assembly-CSharp.dll': hashlib.sha256(business.read_bytes()).hexdigest(),
                  'Game_Data/Managed/UnityEngine.UI.dll': hashlib.sha256(framework.read_bytes()).hexdigest()}
        metadata = {'assemblyFilesSha256': hashes, 'nativeReviewCatalog': [
            {'script': {'assembly': 'Assembly-CSharp.dll'}}, {'script': {'assembly': 'UnityEngine.UI.dll'}}]}
        helpers = SimpleNamespace(digest_file=lambda path: hashes['Game_Data/Managed/' + Path(path).name])
        semantic._CODE_REPORTS.clear()

        def inspect(arguments):
            self.assertEqual(Path(arguments[1]).name, 'Assembly-CSharp.dll')
            return {'schema': semantic.CODE_VERSION, 'assemblySha256': hashes['Game_Data/Managed/Assembly-CSharp.dll'],
                    'groups': []}

        with mock.patch.object(semantic, 'run', side_effect=inspect) as run:
            self.assertEqual(semantic.code_groups(self.root, metadata, helpers), [])
        self.assertEqual(run.call_count, 1)
        with mock.patch.object(semantic, 'run') as run:
            self.assertEqual(semantic.code_groups(self.root, metadata, helpers, 'Game_Data/Managed/UnityEngine.UI.dll'), [])
        run.assert_not_called()
        self.assertEqual(semantic.code_issues({'issues': [{'file': 'Game_Data/Managed/UnityEngine.UI.dll',
                                                           'kind': semantic.CODE_REVIEW_KIND, 'groupId': 'stale'}]}, []), [])
        self.assertEqual(len(semantic.code_issues({'issues': [{'file': 'Game_Data/Managed/Assembly-CSharp.dll',
                                                                 'kind': semantic.CODE_REVIEW_KIND, 'groupId': 'business'}]}, [])), 1)

    def test_presentation_store_translates_before_typewriter_length_and_substring(self):
        original = self.assembly.read_bytes()
        report = semantic.run(['inspect-code', self.assembly])
        group = next(group for group in report['groups'] if 'Neutral.DisplayTypewriter::Prepare' in group['method'])
        site = next(site for site in group['displaySites'] if site['displayOnly'])
        plan = self.root / 'typewriter-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': site['siteId'], 'source': group['elements'][0]['source'], 'translation': '中性句子'}]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'TypewriterLocalized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        actual = subprocess.run([str(output), 'display-typewriter'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['中性', 'Neutral first sentence.', '中性句子', 'Neu', 'Neutral second sentence.'])
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_presentation_store_business_reads_and_unknown_logger_are_rejected(self):
        report = semantic.run(['inspect-code', self.assembly])
        for typename in ('Typewriter', 'BusinessTypewriter', 'UnknownDiagnosticTypewriter'):
            with self.subTest(typename=typename):
                group = next(group for group in report['groups'] if 'Neutral.' + typename + '::Prepare' in group['method'])
                self.assertTrue(group['displaySites'])
                mutating = [site for site in group['displaySites'] if site['siteKind'] != 'presentation-slice']
                self.assertFalse(any(site['displayOnly'] for site in mutating))
                self.assertTrue(any(site['display'] and site['unresolvedOrBusinessUse'] for site in mutating))
                plan = self.root / 'unsafe-typewriter.json'
                plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
                    {'siteId': mutating[0]['siteId'], 'source': group['elements'][0]['source'], 'translation': 'Not allowed'}]}), encoding='utf-8')
                with self.assertRaisesRegex(ValueError, 'isolated display consumer'):
                    semantic.run(['patch', self.assembly, plan, self.root / 'UnsafeTypewriter.exe'])
                self.assertFalse((self.root / 'UnsafeTypewriter.exe').exists())

    def test_prefix_ui_slice_preserves_original_timing_reward_identity_and_surrogates(self):
        original = self.assembly.read_bytes()
        report = semantic.run(['inspect-code', self.assembly])
        group = next(group for group in report['groups'] if 'Neutral.PrefixTypewriter::Prepare' in group['method'])
        safe = [site for site in group['displaySites'] if site['displayOnly']]
        self.assertEqual(len(safe), 1)
        self.assertEqual(safe[0]['siteKind'], 'presentation-slice')
        self.assertTrue(any(site['siteKind'] == 'presentation-store' and site['unresolvedOrBusinessUse'] for site in group['displaySites']))
        plan = self.root / 'prefix-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': safe[0]['siteId'], 'source': 'abcdef', 'translation': '甲😀乙'}]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'PrefixLocalized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        actual = subprocess.run([str(output), 'prefix'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual[:8], ['甲😀乙', 'abcdef', 'abcdef', '0.6', '6', 'abcdef', 'abcdef', 'bc'])
        prefixes = [base64.b64decode(value).decode('utf-16-le', errors='strict') for value in actual[8:]]
        self.assertEqual(prefixes, ['', '', '甲', '甲', '甲', '甲😀', '甲😀乙'])
        before_errors = subprocess.run([str(self.assembly), 'prefix-errors'], check=True, capture_output=True).stdout
        after_errors = subprocess.run([str(output), 'prefix-errors'], check=True, capture_output=True).stdout
        self.assertEqual(after_errors, before_errors)
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_prefix_nonzero_offset_and_ui_readback_do_not_gain_slice_permission(self):
        report = semantic.run(['inspect-code', self.assembly])
        group = next(group for group in report['groups'] if 'Neutral.PrefixTypewriter::Prepare' in group['method'])
        self.assertFalse(any(site['siteKind'] == 'presentation-slice' and 'RenderMiddle' in site['method'] for site in group['displaySites']))
        readback = next(group for group in report['groups'] if 'Neutral.PrefixReadback::Prepare' in group['method'])
        self.assertFalse(any(site['displayOnly'] for site in readback['displaySites']))
        cross = next(group for group in report['groups'] if 'Neutral.PrefixCrossReadback::Prepare' in group['method'])
        self.assertFalse(any(site['displayOnly'] for site in cross['displaySites']))

    def test_concat_fragments_and_format_templates_reach_only_proven_ui_sinks(self):
        original = self.assembly.read_bytes()
        report = semantic.run(['inspect-code', self.assembly])
        fragments = {fragment['source']: fragment for fragment in report.get('fragments', [])}
        for source in ('Ingredients  ', 'Defeated  ', 'Score: ', 'Level {0}', 'Items: '):
            self.assertIn(source, fragments)
            self.assertTrue(fragments[source]['displayOnly'])
            self.assertTrue(fragments[source]['display'])
        for source in ('debug ', 'logic ', ': ', 'Assets/UI/icon.png', 'key '):
            self.assertNotIn(source, fragments)
        self.assertEqual({fragments[source]['siteKind'] for source in ('Ingredients  ', 'Defeated  ', 'Score: ')},
                         {'concat-fragment'})
        self.assertEqual(fragments['Level {0}']['siteKind'], 'format-template')
        self.assertEqual(fragments['Items: ']['siteKind'], 'concat-array-fragment')
        self.assertIn('Readback ', fragments)
        self.assertFalse(fragments['Readback ']['displayOnly'])
        self.assertTrue(fragments['Readback ']['unresolvedOrBusinessUse'])
        translations = {'Ingredients  ': '食材  ', 'Defeated  ': '击败  ', 'Score: ': '得分: ',
                        'Level {0}': '等级 {{0}} {0}/{0}', 'Items: ': '物品: '}
        updates = [({
            'source': source, 'codeOrigin': {'fragment': True, 'siteKind': fragments[source]['siteKind']},
            'displayBinding': {'format': 'unity-display-site', 'version': semantic.VERSION,
                               'assemblyFile': self.assembly.name, 'assemblySha256': report['assemblySha256'],
                               'sites': [fragments[source]['siteId']]}}, translation)
            for source, translation in translations.items()]
        output_dir = self.root / 'Localized'
        from worker import digest_file, json_write
        result, = semantic.build(self.root, output_dir, updates, SimpleNamespace(digest_file=digest_file, json_write=json_write))
        output = output_dir / self.assembly.name
        self.assertTrue(result['originalBusinessIlUnchanged'])
        self.assertEqual(result['bindings'], len(translations))
        actual = subprocess.run([str(output), 'dynamic'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['食材  42', '击败  7', '得分: 9', '等级 {0} 3/3', '物品: 5'])
        before = subprocess.run([str(self.assembly), 'dynamic-negatives'], check=True, capture_output=True).stdout
        after = subprocess.run([str(output), 'dynamic-negatives'], check=True, capture_output=True).stdout
        self.assertEqual(after, before)
        self.assertEqual(self.assembly.read_bytes(), original)

    def test_fragment_binding_must_match_the_controlled_literal_and_keep_boundaries(self):
        report = semantic.run(['inspect-code', self.assembly])
        fragment = next(item for item in report['fragments'] if item['source'] == 'Ingredients  ')
        plan = self.root / 'fragment-mismatch.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': fragment['siteId'], 'source': 'Ingredients ', 'translation': '食材  '}]}, ensure_ascii=False), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'controlled literal'):
            semantic.run(['patch', self.assembly, plan, self.root / 'Mismatch.exe'])
        self.assertFalse((self.root / 'Mismatch.exe').exists())
        with self.assertRaisesRegex(ValueError, 'trailing whitespace'):
            semantic.check_fragment_boundaries('Ingredients  ', '食材', fragment['siteId'])

    def test_build_rejects_bad_templates_before_patching_with_or_without_site_kind(self):
        report = semantic.run(['inspect-code', self.assembly])
        fragment = next(item for item in report['fragments'] if item['source'] == 'Level {0}')
        from worker import digest_file, json_write
        helpers = SimpleNamespace(digest_file=digest_file, json_write=json_write)
        output = self.root / 'Rejected'
        entry = {'source': fragment['source'], 'displayBinding': {
            'format': 'unity-display-site', 'version': semantic.VERSION, 'assemblyFile': self.assembly.name,
            'assemblySha256': report['assemblySha256'], 'sites': [fragment['siteId']]}}
        for origin in ({'fragment': True, 'siteKind': 'format-template'}, {'fragment': True}):
            entry['codeOrigin'] = origin
            for candidate in ('等级 {0} {3}', '等级 {{0}}'):
                with self.subTest(origin=origin, candidate=candidate), mock.patch.object(semantic, 'run', wraps=semantic.run) as tool:
                    with self.assertRaisesRegex(ValueError, 'preserve its placeholders'):
                        semantic.build(self.root, output, [(entry, candidate)], helpers)
                    self.assertFalse(any(call.args[0][0] == 'patch' for call in tool.call_args_list))
                    self.assertFalse(output.exists())
        result, = semantic.build(self.root, output, [(entry, '级别 {0}')], helpers)
        self.assertTrue(result['originalBusinessIlUnchanged'])

    def test_imported_template_keeps_its_proof_through_native_build(self):
        import worker
        import unity_native
        from test_unity_native import unity_game
        if not unity_native.available():
            self.skipTest('UnityPy and native Unity tools are required')
        game = unity_game(self.root)
        relative = Path('Fixture_Data/Managed/Assembly-CSharp.dll')
        assembly = game / relative
        assembly.parent.mkdir()
        original = self.assembly.read_bytes()
        assembly.write_bytes(original)
        work, output = self.root / 'work', self.root / 'built'
        result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        row = next(row for row in result['units'] if row.get('source_preview') == 'Level {0}')
        self.assertEqual(row['context']['siteKind'], 'format-template')
        self.assertEqual(row['source'], 'Level {{CTRL0001}}')
        report = worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                               'translations': [{'id': row['id'], 'translation': '等级 {{0}} {0}/{{CTRL0001}}'}]})
        self.assertTrue(report['displayValidation'][0]['originalBusinessIlUnchanged'])
        executable = self.root / 'Built.exe'
        executable.write_bytes((output / relative).read_bytes())
        actual = subprocess.run([str(executable), 'dynamic'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual[3], '等级 {0} 3/3')
        self.assertEqual(assembly.read_bytes(), original)

    def test_direct_array_display_maps_only_the_safe_consumer_and_keeps_identity_uses(self):
        report = semantic.run(['inspect-code', self.assembly])
        group = next(group for group in report['groups'] if 'Neutral.DirectArray::.ctor' in group['method'])
        sites = group['displaySites']
        safe = [site for site in sites if site['displayOnly']]
        unsafe = [site for site in sites if not site['displayOnly']]
        self.assertEqual(len(safe), 1)
        self.assertEqual(safe[0]['siteKind'], 'array-element')
        self.assertTrue(safe[0]['display'])
        business = [site for site in unsafe if 'Keys::Save' in ' '.join(site['calls'])]
        self.assertTrue(business)
        self.assertTrue(all(site['display'] is False for site in business))
        plan = self.root / 'array-plan.json'
        plan.write_text(json.dumps({'assemblySha256': report['assemblySha256'], 'bindings': [
            {'siteId': safe[0]['siteId'], 'source': group['elements'][0]['source'], 'translation': '中性数组对白'}]}, ensure_ascii=False), encoding='utf-8')
        output = self.root / 'ArrayLocalized.exe'
        result = semantic.run(['patch', self.assembly, plan, output])
        self.assertTrue(result['originalBusinessIlUnchanged'])
        actual = subprocess.run([str(output), 'array'], check=True, capture_output=True).stdout.decode('utf-8').splitlines()
        self.assertEqual(actual, ['中性数组对白', 'Neutral array sentence.', 'Neutral array sentence.'])


class ManagedToolDiagnosticTests(unittest.TestCase):
    def test_failed_tool_preserves_exit_status_with_non_utf8_or_absent_stderr(self):
        for stderr, message in ((b'missing assembly: \xff', 'missing assembly'), (None, 'no diagnostic output')):
            with self.subTest(stderr=stderr), mock.patch('unity_managed_tool.subprocess.run',
                    return_value=subprocess.CompletedProcess([], 2, stdout=b'', stderr=stderr)):
                with self.assertRaisesRegex(ValueError, 'test-tool exited with code 2: ' + message):
                    run_json('test-tool', [])

    def test_missing_or_invalid_report_cannot_be_accepted_as_success(self):
        for stdout, message in ((None, 'invalid UTF-8 JSON'), (b'\xff', 'invalid UTF-8 JSON'),
                                (b'null', 'an unexpected JSON report type')):
            with self.subTest(stdout=stdout), mock.patch('unity_managed_tool.subprocess.run',
                    return_value=subprocess.CompletedProcess([], 0, stdout=stdout, stderr=b'')):
                with self.assertRaisesRegex(ValueError, 'test-tool returned ' + message):
                    run_json('test-tool', [])


class UnityDisplayUsageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.executable = semantic.executable()
        except Exception as error:
            raise unittest.SkipTest('Prepare Pinhao.UnityDisplay.exe before its CLI usage tests') from error

    def run_tool(self, arguments):
        return subprocess.run([str(self.executable), *arguments], capture_output=True,
                              encoding='utf-8-sig', errors='replace')

    def test_missing_arguments_print_usage_without_index_exception(self):
        with tempfile.TemporaryDirectory(prefix='pinhao-unity-display-usage-') as temp:
            assembly = Path(temp) / 'neutral.dll'
            assembly.write_bytes(b'MZ-neutral')
            for arguments in (['inspect', str(assembly)], ['inspect-metadata', str(assembly)], ['inspect-code'],
                              ['patch', str(assembly)], ['inject-font-fallback', str(assembly)]):
                with self.subTest(arguments=arguments):
                    result = self.run_tool(arguments)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('Usage:', result.stderr)
                    self.assertIn('inspect <assemblyPath> <typeFullName>', result.stderr)
                    self.assertNotIn('IndexOutOfRangeException', result.stderr)

    def test_help_and_unknown_command_are_explicit(self):
        helped = self.run_tool(['--help'])
        self.assertEqual(helped.returncode, 0)
        self.assertIn('inspect-code <assemblyPath>', helped.stdout)
        self.assertIn('patch <assemblyPath> <planJsonPath> <outputAssemblyPath>', helped.stdout)
        unknown = self.run_tool(['does-not-exist'])
        self.assertNotEqual(unknown.returncode, 0)
        self.assertIn('Unknown managed tool command', unknown.stderr)
        self.assertIn('Usage:', unknown.stderr)


if __name__ == '__main__':
    unittest.main()
