"""UI Toolkit binding tests on self-authored serialized scene and resource files."""
import hashlib
from pathlib import Path
import tempfile
import unittest

import worker
import unity_native as unity
import unity_uitoolkit as uitk
from test_unity_localization import table
from test_unity_native import fixture_nodes, node_default, serialized_file, unity_archive


def element(i, parent, kind, attrs=(), **fields):
    return {'m_Id': i, 'm_ParentId': parent, 'm_FullTypeName': uitk.CLASS_PREFIX + kind,
            'm_Properties': list(attrs), 'm_SkipClone': False, 'm_Text': '', **fields}


def make_files():
    unity.unitypy()
    from UnityPy.helpers.TypeTreeNode import TypeTreeNode
    from UnityPy.helpers.TypeTreeHelper import write_typetree
    from UnityPy.streams import EndianBinaryWriter
    def node(level, kind, name, children=(), size=-1):
        return TypeTreeNode(level, kind, name, size, 1, list(children), m_TypeFlags=0, m_Index=0, m_MetaFlag=0)
    def array(level, name, child):
        return node(level, 'vector', name, [node(level + 1, 'Array', 'Array',
                    [node(level + 2, 'int', 'size', size=4), child])])
    def file(nodes, records, externals=()):
        encoded = []
        for ident, kind, fields in records:
            value = node_default(nodes[kind])
            value.update(fields)
            writer = EndianBinaryWriter(endian='<')
            write_typetree(value, nodes[kind], writer, None)
            encoded.append((ident, kind, writer.bytes))
        return serialized_file(nodes, encoded, externals=externals)
    def ptr(oid, external=0):
        return dict(m_PathID=oid, m_FileID=external)
    def script(cls):
        return dict(m_Name=cls, m_Namespace=uitk.NAMESPACE, m_ClassName=cls, m_AssemblyName='UnityEngine.UIElementsModule.dll')
    base = fixture_nodes()
    doc = base[114]
    doc.m_Children.append(node(1, 'PPtr<Object>', 'sourceAsset',
                               [node(2, 'int', 'm_FileID', size=4), node(2, 'SInt64', 'm_PathID', size=8)]))
    level = file({115: base[115], 114: doc}, [(1, 115, script('UIDocument')),
                  (2, 114, dict(m_Name='Menu', m_Script=ptr(1), sourceAsset=ptr(10, 1)))], ['sharedassets0.assets'])
    tree = fixture_nodes()[114]
    tree.m_Children.append(array(1, 'm_VisualElementAssets', node(3, 'VisualElementAsset', 'data', [
        node(4, 'int', 'm_Id', size=4), node(4, 'int', 'm_ParentId', size=4), node(4, 'string', 'm_FullTypeName'),
        array(4, 'm_Properties', node(6, 'string', 'data')), node(4, 'string', 'm_Text'), node(4, 'bool', 'm_SkipClone', size=1)])))
    def panel(title):
        return dict(m_Name='Harbour', m_Script=ptr(5), m_VisualElementAssets=[
            element(1, 0, 'UXML'), element(2, 1, 'VisualElement', ['name', 'primary']),
            element(9, 3, 'Button', ['name', 'key', 'text', 'Open slot {0}']),
            element(8, 2, 'Button', ['name', 'key', 'text', title]),
            element(3, 1, 'VisualElement', ['name', 'secondary'])])
    main = file({115: base[115], 114: tree}, [(5, 115, script('VisualTreeAsset')),
                (10, 114, panel('Save/Load')), (11, 114, panel('Draft note.'))])
    return level, main


class UIToolkitTests(unittest.TestCase):
    def test_cloned_hierarchy_and_serialized_attribute_take_precedence(self):
        scene = [element(42, 0, 'UXML'), element(3, 42, 'VisualElement'),
                 element(5, 3, 'Button', ['name','next','text','Save/Load','binding-path','menu.save'], m_Text='Stale'),
                 element(8, 3, 'Label', m_Text='Old format.'), element(9, 42, 'VisualElement', m_SkipClone=True),
                 element(10, 9, 'Label', ['text','Skipped']), element(11, 25, 'Label', ['text','Orphan'])]
        entries, issue = uitk.text_entries({'m_VisualElementAssets': scene}, unity.visible_text)
        self.assertIsNone(issue)
        self.assertEqual([(e['source'],e['path']) for e in entries], [
            ('Save/Load', ['m_VisualElementAssets',2,'m_Properties',3]),
            ('Old format.', ['m_VisualElementAssets',3,'m_Text'])])

    def test_custom_bound_and_malformed_widgets_stay_outside_automatic_edits(self):
        data = [element(1,0,'UXML'), element(2,1,'Button',['text','A','text','B']),
                element(3,1,'Label',['name','text'],m_Text='Inactive old caption'),
                element(4,1,'VisualElement',['text','unused']),
                element(5,1,'Label',['text','serialized override'],m_SerializedData={'rid': 3}),
                element(6,1,'Label',['text','custom'],m_FullTypeName='Game.Logic.Label')]
        result = uitk.text_entries({'m_VisualElementAssets':data}, unity.visible_text)
        self.assertEqual(result, ([], uitk.REVIEW))
        self.assertFalse(uitk.builtin({'m_AssemblyName':'Fixture.dll','m_Namespace':uitk.NAMESPACE,
                                      'm_ClassName':'UIDocument'}, 'UIDocument'))

    def test_localization_plural_spans_have_format_facts_without_story_semantics(self):
        rows, issue = unity.unity_localization.entries(table(), unity.visible_text)
        self.assertIsNone(issue)
        context = {'carrier': 'tables.bundle', 'object': 'shared.assets:10', 'type': 'MonoBehaviour'}
        facts = [unity.source_context(row, context, 'unity-string-table') for row in rows]
        self.assertEqual([fact['ordinal'] for fact in facts], [0, 0, 0, 0, 1])
        self.assertEqual(len({fact['recordKey'] for fact in facts}), 2)
        self.assertEqual([fact['formatBranch']['type'] for fact in facts if 'formatBranch' in fact], ['plural'] * 4)
        self.assertEqual(sum(any(key in fact for key in ('branchPath', 'choice', 'edges', 'speaker', 'addressee')) for fact in facts), 0)
        self.assertEqual(facts[1]['facts']['formatBranch']['locator']['span'], rows[1]['span'])

    def test_managed_array_positions_keep_allocations_and_element_order_distinct(self):
        template = {'carrier': 'Dock_Data/Managed/Assembly-CSharp.dll', 'type': 'ManagedMethod',
                    'arrayField': 'System.String[] Chapter::Lines'}
        def fact(allocation, index):
            return unity.source_context({'path': ['sentences', index], 'codeOrigin': {
                'method': 'System.Void Chapter::Initialize()', 'methodToken': 100663301,
                'allocationOffset': allocation, 'elementIndex': index, 'sourceOffsets': [allocation + index + 1]}},
                {**template, 'object': f'method:100663301:array:{allocation}'})
        first, second, other = fact(15, 3), fact(15, 7), fact(30, 3)
        self.assertEqual([first['ordinal'], second['ordinal'], other['ordinal']], [3, 7, 3])
        self.assertEqual(first['method'], 'System.Void Chapter::Initialize()')
        self.assertEqual(first['blockKey'], second['blockKey'])
        self.assertNotEqual(first['blockKey'], other['blockKey'])
        self.assertNotEqual(first['recordKey'], second['recordKey'])
        self.assertEqual(first['facts']['blockKey']['locator']['arrayField'], template['arrayField'])

    @unittest.skipUnless(unity.available(), 'UnityPy enables native resource integration')
    def test_unreadable_main_pack_does_not_bind_a_loose_spare_tree(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'Dock_Data').mkdir()
            level, main = make_files()
            loaded = {'Dock_Data/level0': unity.load_carrier_bytes(level),
                      'Dock_Data/sharedassets0.assets': unity.load_carrier_bytes(main)}
            context = {'dataRoots': ['Dock_Data'], 'playerSourceRoot': root}
            staged = root / 'native-copy'
            sources = uitk.document_sources(loaded, staged, context)
            self.assertEqual(len(sources), 1)
            (root / 'Dock_Data/data.unity3d').write_bytes(b'incomplete')
            self.assertEqual(uitk.document_sources(loaded, staged, context), set())

    @unittest.skipUnless(unity.available(), 'UnityPy enables native resource integration')
    def test_only_scene_source_asset_is_translatable_in_loose_and_packed_players(self):
        level, main = make_files()
        for packed in (False, True):
            with self.subTest(packed=packed), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                data = root/'game'/'Dock_Data'
                data.mkdir(parents=True)
                (data.parent/'Dock.exe').write_bytes(b'MZ-fixture')
                (data.parent/'UnityPlayer.dll').write_bytes(b'fixture')
                paths = [('level0',level), ('sharedassets0.assets',main), ('unused.assets',main)]
                if packed:
                    (data/'data.unity3d').write_bytes(unity_archive(paths))
                else:
                    for name,raw in paths:
                        (data/name).write_bytes(raw)
                work, build = root / 'work', root / 'built'
                result = worker.extract({'gameDir': str(data.parent), 'workspaceDir': str(work)})
                carrier = 'Dock_Data/data.unity3d' if packed else 'Dock_Data/sharedassets0.assets'
                member = 'sharedassets0.assets' if packed else '@'
                object_key = member + ':10'
                virtual = '__unity_text__/' + hashlib.sha256((carrier + '\0' + object_key).encode()).hexdigest()[:24] + '.json'
                manifest, _ = worker.native.load_work(work)
                self.assertEqual([(row['id'], row['source'], row['tokens'], manifest['units'][row['id']]['targets'],
                                   manifest['units'][row['id']]['controls']) for row in result['units']], [
                    (virtual + ':00001', 'Save/Load', [], [['entries', 0, 'source']], {}),
                    (virtual + ':00002', 'Open slot {{CTRL0001}}', ['{{CTRL0001}}'], [['entries', 1, 'source']], {'{{CTRL0001}}': '{0}'})])
                self.assertEqual([row['context']['field'] for row in result['units']], [
                    ['m_VisualElementAssets', 3, 'm_Properties', 3], ['m_VisualElementAssets', 2, 'm_Properties', 3]])
                facts = [row['context']['native_source_context'] for row in result['units']]
                self.assertEqual([fact['nodePath'] for fact in facts], ['/1/2/8', '/1/3/9'])
                self.assertEqual([fact['facts']['nodePath']['locator']['elementIds'] for fact in facts], [[1, 2, 8], [1, 3, 9]])
                self.assertEqual([fact['controlType'] for fact in facts], [uitk.CLASS_PREFIX + 'Button'] * 2)
                self.assertEqual([fact['ordinal'] for fact in facts], [3, 2])
                self.assertEqual(len({fact['blockKey'] for fact in facts}), 2)
                for fact in facts:
                    self.assertEqual(fact['origin'], {'engine': 'unity', 'carrier': carrier, 'member': member, 'objectKey': '10'})
                    self.assertTrue({'speaker', 'addressee', 'edges', 'choice', 'branchPath'}.isdisjoint(fact))
                self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])

                original_path = data.parent / carrier
                original = original_path.read_bytes()
                _, before = unity.load_carrier_bytes(original)
                first = result['units'][0]
                worker.build({'workspaceDir': str(work), 'outputDir': str(build), 'translations': [
                    {'id': first['id'], 'translation': '存档／读档'}]})
                _, after = unity.load_carrier(build / carrier)
                expected = {key: obj.parse_as_dict() for key, obj in unity.objects(before).items()}
                expected[object_key]['m_VisualElementAssets'][3]['m_Properties'][3] = '存档／读档'
                self.assertEqual({key: obj.parse_as_dict() for key, obj in unity.objects(after).items()}, expected)
                self.assertEqual(original_path.read_bytes(), original)
