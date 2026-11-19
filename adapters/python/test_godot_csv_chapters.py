import codecs
from pathlib import Path
import tempfile
import unittest

import worker
import godot_csv_chapters as chapters
import text_formats as formats


class CsvChapterTests(unittest.TestCase):
    def test_godot_csv_records_keep_routes_and_the_untouched_cells_verbatim(self):
        file = 'chapters/ferry.tsv'
        reader = {'relativePath': file, 'file': 'pages.gd', 'line': 8, 'method': 'board',
                  'column': 1, 'rowWidth': 3, 'firstRow': 1, 'delimiter': '\t', 'displayQualified': True}
        original = 'key\ttext\tnext\r\nferry\t"Wait\tfor ""daybreak""."\tmoon\r\nmoon\t"Go to\r\nthe pier."\tend'
        raw = codecs.BOM_UTF8 + original.encode()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            collector = formats.Collector(root / 'snapshot', 'Godot', 'spans', 20)
            self.assertFalse(chapters.collect(collector, [reader, {**reader, 'displayQualified': False,
                                                 'detail': 'Also used for a route', 'method': 'route'}],
                                              lambda _: self.fail('Conflicting table should not be opened')))
            self.assertEqual(collector.review[-1]['method'], 'route')
            found = chapters.collect(collector, [reader, {**reader, 'method': 'replay'}], lambda _: raw)
            self.assertEqual(found, {file})
            self.assertEqual([unit['source_preview'] for unit in collector.rows],
                             ['Wait\tfor "daybreak".', 'Go to\nthe pier.'])
            work = root / 'work'
            collector.finish(work)
            manifest, _ = worker.native.load_work(work)
            values = {ident: worker.native.restore(unit['source'], unit) for ident, unit in manifest['units'].items()}
            chosen = next(iter(values))
            values[chosen] = ['守灯人说,\t"等到天亮。"']
            updated = formats.build_spans(work, manifest, values)[file]
            self.assertEqual(updated, raw.replace(b'Wait\tfor ""daybreak"".', '守灯人说,\t""等到天亮。""'.encode()))

    def test_nonstandard_quoting_or_row_separators_need_the_game_reader(self):
        for data in ['key,tex"t",next', 'key,text\rnext,value', 'key,text\0tail', 'key,"unclosed']:
            with self.subTest(data=data), self.assertRaises(ValueError):
                list(chapters.display_cells(data, ',', 0, 1, None))
