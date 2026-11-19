import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from unity_streaming_tables import streaming_contracts, streaming_table_paths


ROOT = Path(__file__).resolve().parents[2]
COMPILER = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
TOOL = Path(os.environ.get('PINHAO_MANAGED_TOOLS', ROOT / 'local/dependencies/managed')) / 'Pinhao.UnityTextAsset.exe'


@unittest.skipUnless(COMPILER.is_file() and TOOL.is_file(), 'Prepared Cecil reader and C# compiler required')
class StreamingTableTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            methods = []
            path = 'Path.Combine(UnityEngine.Application.streamingAssetsPath, "Ferry", "lines.tsv")'
            for name, first, separator, consume in (
                ('Header', 1, r'\t', 'ui.text = fields[1];'),
                ('NoHeader', 0, ',', 'var visible = fields[2]; ui.text = visible;'),
                ('Shared', 1, r'\t', 'ui.text = fields[1]; if (fields[1] == "transfer") break;'),
                ('Dynamic', 0, ',', 'ui.text = fields[2]; System.Console.WriteLine(fields[i]);'),
                ('Whole', 0, ',', 'ui.text = fields[2]; System.Console.WriteLine(string.Join(",", fields));'),
                ('Replaced', 1, ',', 'if (i > 2) fields = new string[] {"", "other"}; ui.text = fields[1];'),
                ('TwoColumns', 0, ',', 'ui.text = fields[1]; ui.text = fields[2];'),
            ):
                methods.append(f"""
                    public void {name}() {{
                        var lines = File.ReadAllLines({path});
                        for (int i = {first}; i < lines.Length; i++) {{
                            var fields = lines[i].Split('{separator}');
                            {consume}
                        }}
                    }}""")
            methods.append('public void ReadElsewhere() { File.ReadAllText(Path.Combine('
                           'Path.Combine(UnityEngine.Application.streamingAssetsPath, "Ferry"), "lines.tsv")); }')
            methods.append('public void ReadInCachedDirectory() { var dir = UnityEngine.Application.streamingAssetsPath; '
                           'var folder = Path.Combine(dir, "Ferry"); File.ReadAllText(Path.Combine(folder, "lines.tsv")); }')
            methods.append('public void CheckAlias() { File.ReadAllText(Path.Combine('
                           'UnityEngine.Application.streamingAssetsPath, "Ferry/../Ferry/./lines.tsv")); }')
            methods.append('public void LazyLines() { foreach (var row in File.ReadLines('
                           + path + ')) System.Console.WriteLine(row); }')
            methods.append('public bool Movie() { return File.Exists(Path.Combine('
                           'UnityEngine.Application.streamingAssetsPath, "Ferry/opening.mp4")); }')
            methods.append('public bool CheckShared() { return File.Exists(' + path + '); }')
            methods.append('public string UserPreference() { return File.ReadAllText("options.ini"); }')
            def compile_dll(name, source, references=()):
                cs = root / (name + '.cs')
                out = root / (name + '.dll')
                cs.write_text(source, encoding='utf-8')
                subprocess.run([str(COMPILER), '/nologo', '/optimize+', '/target:library',
                                '/out:' + str(out), *('/r:' + str(ref) for ref in references), str(cs)],
                               check=True, capture_output=True)
                return out

            def inspect(assembly):
                return json.loads(subprocess.check_output([str(TOOL), str(assembly)]))

            def contracts(report):
                return {r['method'].split('::')[-1]: r for r in streaming_contracts(report)}

            core = ('namespace UnityEngine { public class Application { public static string '
                    'streamingAssetsPath { get { return "."; } } } }')
            ui = 'namespace UnityEngine.UI { public class Text { public string text {set {}} } }'
            refs = (compile_dll('UnityEngine.CoreModule', core), compile_dll('UnityEngine.UI', ui))
            game = 'public class Ferry { public UnityEngine.UI.Text ui; ' + ''.join(methods) + '}'
            assembly = compile_dll('Ferry', 'using System.IO;' + game, refs)
            report = inspect(assembly)
            cls.inspected_methods = {m['method'].split('::')[-1] for m in report['methods']}
            cls.contracts = contracts(report)
            cls.digest = hashlib.sha256(assembly.read_bytes()).hexdigest()
            cls.lookalikes = [contracts(inspect(compile_dll('Shadow' + str(index), 'using System.IO;' + lookalike + game, [other])))
                              for index, (lookalike, other) in enumerate(((core, refs[1]), (ui, refs[0])))]

    def test_report_omits_unrelated_disk_reads_and_keeps_competing_chapter_readers(self):
        self.assertNotIn('UserPreference()', self.inspected_methods)
        self.assertIn('ReadElsewhere()', self.inspected_methods)

    def test_direct_fixed_columns_with_and_without_header(self):
        for name, first, delimiter, column in [('Header()', 1, '\t', 1), ('NoHeader()', 0, ',', 2)]:
            row = self.contracts[name]
            self.assertTrue(row['displayQualified'])
            self.assertEqual((row['relativePath'], row['firstRow'], row['delimiter'], row['column'],
                              row['assemblySha256']), ('Ferry/lines.tsv', first, delimiter, column, self.digest))

    def test_shared_reassigned_or_unclassified_consumers_need_review(self):
        for name in ('Shared()', 'Dynamic()', 'Whole()', 'Replaced()', 'TwoColumns()',
                     'ReadElsewhere()', 'ReadInCachedDirectory()', 'CheckAlias()'):
            with self.subTest(name=name):
                row = self.contracts[name]
                self.assertFalse(row['displayQualified'])
                self.assertEqual(row['relativePath'], 'Ferry/lines.tsv')
                self.assertTrue(row['detail'])

    def test_lookalike_application_and_text_in_game_assembly_are_not_qualified(self):
        for records in self.lookalikes:
            self.assertFalse(records['Header()']['displayQualified'])
            self.assertEqual(records['Header()']['relativePath'], 'Ferry/lines.tsv')

    def test_non_text_paths_only_block_a_file_that_is_actually_read_as_text(self):
        movie = self.contracts['Movie()']
        shared = self.contracts['CheckShared()']
        chapter = self.contracts['Header()']
        self.assertFalse(movie['textRead'])
        self.assertFalse(shared['textRead'])
        self.assertTrue(chapter['textRead'])
        for name in ('ReadElsewhere()', 'LazyLines()', 'Shared()'):
            unresolved = self.contracts[name]
            self.assertTrue(unresolved['textRead'])
            self.assertFalse(unresolved['displayQualified'])
            self.assertEqual(streaming_table_paths([unresolved]), [unresolved])
        self.assertEqual(streaming_table_paths([movie, shared]), [])
        # The same virtual path in a second Player cannot cause that Player's files to enter review.
        other_game = dict(shared, dataRoot='Other_Data')
        self.assertEqual(streaming_table_paths([movie, shared, other_game, chapter]), [shared, chapter])
