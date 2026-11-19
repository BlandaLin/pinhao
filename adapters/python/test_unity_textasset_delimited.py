"""Normal native import and physical writeback using fresh managed reader proof."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

import worker
import unity_native as unity
import unity_textasset_delimited as delimited
from test_unity_native import fixture_nodes, serialized_file, unity_archive, unity_serialized, unity_bundle
from test_unity_textasset_consumers import COMPILER, fixture_assembly


def player_manager(refs, external='resources.assets'):
    from UnityPy.helpers.TypeTreeHelper import write_typetree
    from UnityPy.streams import EndianBinaryWriter

    tree = fixture_nodes(extra_types=(147,))[147]
    out = EndianBinaryWriter(endian='<')
    rows = [('neutral/dialog', {'m_FileID': 1, 'm_PathID': ident}) for ident in refs]
    write_typetree({'m_Container': rows, 'm_DependentAssets': []}, tree, out, None)
    return serialized_file({147: tree}, [(71, 147, out.bytes)], externals=[external])


@unittest.skipUnless(unity.available() and COMPILER.is_file(), 'UnityPy and the existing compiler are required')
class DelimiterNativeTests(unittest.TestCase):
    def reader_tools(self, root):
        tools = root / 'tools'
        tools.mkdir()
        cecil = worker.ROOT / 'local/dependencies/managed/Mono.Cecil.dll'
        self.assertTrue(cecil.is_file(), 'Prepare the existing managed tools')
        shutil.copyfile(cecil, tools / cecil.name)
        subprocess.run([str(COMPILER), '/nologo', '/target:exe', '/out:' + str(tools / 'Pinhao.UnityTextAsset.exe'),
                        '/r:' + str(tools / cecil.name), '/r:System.Web.Extensions.dll',
                        str(worker.ROOT / 'packages/runtime/managed/UnityTextAsset.cs')], check=True, capture_output=True)
        return tools

    def test_fresh_reader_proof_native_import_and_independent_physical_readback(self):
        with tempfile.TemporaryDirectory(prefix='unity-tail-native-') as temporary:
            root = Path(temporary)
            tools = self.reader_tools(root)
            game = root / 'game'
            managed = game / 'Fixture_Data/Managed'
            managed.mkdir(parents=True)
            assembly = fixture_assembly(managed)
            assembly.rename(managed / 'ReaderFixture.dll')
            _, top = unity.load_carrier_bytes(unity_bundle(unity_serialized(container=True)))
            indexed = unity.objects(top)
            key = next(key for key, obj in indexed.items() if obj.path_id == 1)
            tree = indexed[key].parse_as_dict()
            original_text = 'first,voice_1,A complete sentence, with comma\r\nfirst,voice_2,Another complete sentence\r\n'
            tree.update(m_Name='unrelated.csv', m_Script=original_text)
            indexed[key].save_typetree(tree)
            carrier = game / 'Fixture_Data/text.bundle'
            carrier.write_bytes(top.save(packer='original'))
            (game / 'Fixture.exe').write_bytes(b'MZ-neutral-nonexecutable')
            (game / 'UnityPlayer.dll').write_bytes(b'neutral-not-executable')
            original = carrier.read_bytes()
            work = root / 'work'
            with mock.patch.dict(os.environ, {'PINHAO_MANAGED_TOOLS': str(tools)}):
                result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            rows = [row for row in result['units'] if row['context'].get('object') == key]
            self.assertEqual([row['source'] for row in rows], ['A complete sentence, with comma', 'Another complete sentence'])
            metadata = worker.native.read(work / 'technical/product-source.json')
            contracts = metadata['textAssetReaderEvidence']['contracts']
            self.assertEqual(sum(contract['displayQualified'] for contract in contracts), 1)
            self.assertEqual(contracts[0]['skipFields'], 2)
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            output = root / 'built'
            worker.build({'workspaceDir': str(work), 'outputDir': str(output), 'translations': [
                {'id': rows[0]['id'], 'translation': 'Changed complete body, longer than before'}]})
            _, actual = unity.load_carrier(output / 'Fixture_Data/text.bundle')
            expected = original_text.replace('A complete sentence, with comma', 'Changed complete body, longer than before')
            tree = unity.objects(actual)[key].parse_as_dict()
            self.assertEqual(tree['m_Script'], expected)
            self.assertNotIn('"Changed', tree['m_Script'])
            _, before = unity.load_carrier(carrier)
            unity.verify_carrier(before, actual, {key: tree})
            self.assertEqual(carrier.read_bytes(), original)
            self.assertFalse(result.get('runtimeVerified', False))
            # A syntax candidate with no actual display proof must never enable the binder.
            pending = dict(contracts[0], displayQualified=False)
            with self.assertRaisesRegex(ValueError, 'not display authorization'):
                delimited.entries(original_text, pending, unity.readable)

    def test_local_bundle_load_without_a_base_carrier_selects_only_the_named_chapter(self):
        with tempfile.TemporaryDirectory(prefix='unity-chapter-load-') as temporary:
            root = Path(temporary)
            tools = self.reader_tools(root)
            game = root / 'game'
            managed = game / 'Fixture_Data/Managed'
            managed.mkdir(parents=True)
            (game / 'UnityPlayer.dll').touch()
            api = root / 'api.cs'
            api.write_text('namespace UnityEngine { public class MonoBehaviour {} '
                           'public static class Application {public static string dataPath {get {return null;}}} '
                           'public class AssetBundle {public static AssetBundle LoadFromFile(string path){return null;}} }')
            reader = root / 'reader.cs'
            reader.write_text('using System.IO; using UnityEngine; public class Chapter : MonoBehaviour { '
                              'void Start(){AssetBundle.LoadFromFile(Path.Combine(Application.dataPath,"../DLC/day.resource")); '
                              'AssetBundle.LoadFromFile(Path.Combine(Application.dataPath,"../DLC/sound.resource"));} '
                              'void DebugOnly(){AssetBundle.LoadFromFile(Path.Combine(Application.dataPath,"../DLC/old.bundle"));} }')
            runtime = managed / 'UnityEngine.dll'
            subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/target:library', '/out:' + str(runtime), str(api)], check=True)
            subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/target:library', '/r:' + str(runtime),
                            '/out:' + str(managed / 'Assembly-CSharp.dll'), str(reader)], check=True)
            (game / 'DLC').mkdir()
            _, serialized = unity.load_carrier_bytes(unity_serialized(container=True))
            chapter = serialized.objects[1]
            chapter.save_typetree({**chapter.parse_as_dict(), 'm_Name': 'Deck07',
                                   'm_Script': 'id,text,route\nstart,The tide has turned.,pier\n'})
            directory = serialized.objects[17]
            listing = directory.parse_as_dict()
            listing['m_Container'] = [('Assets/Chapters/Harbour.csv', listing['m_Container'][0][1])]
            directory.save_typetree(listing)
            raw = serialized.save()
            (game / 'DLC/day.resource').write_bytes(unity_bundle(raw))
            (game / 'DLC/old.bundle').write_bytes(unity_bundle(raw))
            (game / 'DLC/sound.resource').write_bytes(b'ordinary resource stream')
            work = root / 'work'
            with mock.patch.dict(os.environ, {'PINHAO_MANAGED_TOOLS': str(tools)}):
                result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            self.assertEqual({row['context']['carrier'] for row in result['units']}, {'DLC/day.resource'})
            self.assertIn('The tide has turned.', [row['source'] for row in result['units']])
            metadata = worker.native.read(work / 'technical/product-source.json')
            self.assertEqual(metadata['bundleDataRoots'], {'DLC/day.resource': ['Fixture_Data']})
            self.assertEqual(unity.unity_semantics.managed_root('DLC/day.resource', metadata), 'Fixture_Data')
            pending = [row for row in result['reviewItems'] if row['kind'] == 'unity_local_bundle_load']
            self.assertEqual(len(pending), 1)
            self.assertIn('DLC/sound.resource', pending[0]['detail'])
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            (game / 'Other_Data').mkdir()
            with mock.patch.dict(os.environ, {'PINHAO_MANAGED_TOOLS': str(tools)}):
                multi = worker.extract({'gameDir': str(game), 'workspaceDir': str(root / 'two-players')})
            self.assertIn('The tide has turned.', [row['source'] for row in multi['units']])
            loaded = {'DLC/day.resource': unity.load_carrier(game / 'DLC/day.resource')}
            roots = ['Fixture_Data', 'Other_Data']
            for ambiguous in ({}, {'DLC/day.resource': roots}):
                published = set()
                delimited.resource_bindings(loaded, {'contracts': []}, roots, game, published_tables=published,
                                            bundle_roots=ambiguous)
                self.assertEqual(published, set())
            (game / 'DLC/day.resource').write_bytes(b'unavailable chapter')
            with mock.patch.dict(os.environ, {'PINHAO_MANAGED_TOOLS': str(tools)}):
                handoff = worker.extract({'gameDir': str(game), 'workspaceDir': str(root / 'handoff'), 'allowEmpty': True})
            self.assertEqual(handoff['units'], [])
            self.assertTrue(any(i['kind'] == 'unity_local_bundle_load' and 'DLC/day.resource' in i['detail']
                                for i in handoff['reviewItems']))

    def test_resources_load_uses_player_table_before_bundle_or_other_data_folder(self):
        with tempfile.TemporaryDirectory(prefix='unity-player-table-') as temporary:
            root = Path(temporary)
            tools = self.reader_tools(root)
            game = root / 'game'
            data = game / 'Fixture_Data'
            managed = data / 'Managed'
            managed.mkdir(parents=True)
            fixture_assembly(managed).rename(managed / 'Reader.dll')
            (game / 'UnityPlayer.dll').touch()
            (game / 'Game.exe').touch()
            original = 'id,a,The morning boat has sailed.\nid,b,Listen to the bell.'
            draft = 'id,x,A sentence from the draft.'
            for file, text, bundle in [('resources.assets', original, False), ('draft.bundle', draft, True)]:
                raw = unity_serialized(container=bundle)
                _, top = unity.load_carrier_bytes(unity_bundle(raw) if bundle else raw)
                target = next(obj for obj in unity.objects(top).values() if obj.path_id == 1)
                tree = target.parse_as_dict()
                tree.update(m_Name='opaque.csv', m_Script=text)
                target.save_typetree(tree)
                (data / file).write_bytes(top.save(packer='original'))
            global_file = data / 'globalgamemanagers'
            global_file.write_bytes(player_manager([1]))
            peer = game / 'Peer_Data'
            peer.mkdir()
            for file in ('globalgamemanagers', 'resources.assets'):
                shutil.copyfile(data / file, peer / file)
            work = root / 'work'
            with mock.patch.dict(os.environ, {'PINHAO_MANAGED_TOOLS': str(tools)}):
                result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            rows = [u for u in result['units'] if u['context'].get('asset') == 'opaque.csv']
            self.assertEqual([u['source'] for u in rows], ['The morning boat has sailed.', 'Listen to the bell.'])
            self.assertEqual({u['context']['carrier'] for u in rows}, {'Fixture_Data/resources.assets'})
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            built = root / 'built'
            worker.build({'workspaceDir': str(work), 'outputDir': str(built),
                          'translations': [{'id': rows[0]['id'], 'translation': '早班船已开走。'}]})
            # Resolve from the packaged manager and its external table, independently of the binder.
            _, actual = unity.load_carrier(built / 'Fixture_Data/globalgamemanagers')
            path, ref = actual.objects[71].parse_as_dict()['m_Container'][0]
            self.assertEqual(path, 'neutral/dialog')
            _, target_file = unity.load_carrier(built / 'Fixture_Data' / actual.externals[ref['m_FileID'] - 1].path)
            self.assertEqual(target_file.objects[ref['m_PathID']].parse_as_dict()['m_Script'],
                             original.replace(rows[0]['source'], '早班船已开走。'))
            for rel in ('Fixture_Data/globalgamemanagers', 'Fixture_Data/draft.bundle', 'Peer_Data/resources.assets'):
                self.assertEqual((built / rel).read_bytes(), (game / rel).read_bytes())
            report = worker.native.read(work / 'technical/product-source.json')['textAssetReaderEvidence']
            info = unity.probe(game)
            loaded = {rel: unity.load_carrier(game / rel) for rel in info['carriers']}
            name = 'Fixture_Data/globalgamemanagers'
            # No directory/name guessing if keys collide, the PPtr is stale or its owner is missing.
            for raw in (player_manager([1, 2]), player_manager([10000]), player_manager([1], '../Peer_Data/resources.assets'),
                        player_manager([1], 'missing/resources.assets')):
                with self.subTest(manager=raw[-60:]):
                    loaded[name] = unity.load_carrier_bytes(raw)
                    self.assertEqual(delimited.resource_bindings(loaded, report, info['dataRoots'], game), {})
            _, damaged = unity.load_carrier_bytes(player_manager([1]))
            damaged.objects[71].set_raw_data(b'\x01')
            loaded[name] = unity.load_carrier_bytes(damaged.save())
            with self.assertRaises(Exception):
                loaded[name][1].objects[71].parse_as_dict()
            self.assertEqual(delimited.resource_bindings(loaded, report, info['dataRoots'], game), {})
            loaded[name] = unity.load_carrier_bytes(unity_serialized())
            self.assertEqual(delimited.resource_bindings(loaded, report, info['dataRoots'], game), {})
            del loaded[name]
            self.assertEqual(delimited.resource_bindings(loaded, report, info['dataRoots'], game), {})

    def test_packed_player_resolves_only_its_own_serialized_members(self):
        root = 'Fixture_Data'
        pack = root + '/data.unity3d'
        manager = ('globalgamemanagers', player_manager([1]))
        resource = ('resources.assets', unity_serialized())
        contract = {'displayQualified': True, 'assemblyFile': root + '/Managed/Reader.dll',
                    'resourceKey': 'neutral/dialog', 'proof': 'direct-resources-textasset-line-tail-to-ui',
                    'delimiter': ',', 'skipFields': 2}
        with tempfile.TemporaryDirectory() as game:
            data = Path(game) / root
            data.mkdir()
            loaded = {root + '/resources.assets': unity.load_carrier_bytes(resource[1]),
                      root + '/draft.bundle': unity.load_carrier_bytes(unity_bundle(unity_serialized(container=True)))}

            def bindings(*members):
                loaded[pack] = unity.load_carrier_bytes(unity_archive(members))
                return delimited.resource_bindings(loaded, {'contracts': [contract]}, [root], game)

            self.assertEqual(bindings(manager, resource), {(pack, 'resources.assets:1'): contract})
            # A loose copy, an adjacent bundle or a different member with the same object ID
            # cannot repair an incomplete or ambiguous reference inside the Player archive.
            self.assertEqual(bindings(manager, ('preview/resources.assets', resource[1])), {})
            self.assertEqual(bindings(manager, resource, ('RESOURCES.assets', resource[1])), {})
            self.assertEqual(bindings(('globalgamemanagers', player_manager([1, 2])), resource), {})
            self.assertEqual(bindings(('globalgamemanagers', player_manager([1], '../resources.assets')), resource), {})
            self.assertEqual(bindings(resource), {})
            (data / 'globalgamemanagers').write_bytes(manager[1])
            self.assertEqual(bindings(manager, resource), {})


if __name__ == '__main__':
    unittest.main()
