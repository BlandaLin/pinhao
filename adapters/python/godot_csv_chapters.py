"""Collect cells read by Godot FileAccess, preserving the original table between edits."""
from collections import defaultdict
import csv
import re

import text_formats as formats


def collect(collector, readers, read_table):
    by_file = defaultdict(list)
    for reader in readers:
        by_file[reader['relativePath']].append(reader)
    accepted = set()
    for rel, uses in sorted(by_file.items()):
        reader = uses[0]
        def pending(detail, site):
            collector.review.append({'file': rel, 'kind': 'godot_csv_chapter_requires_review',
                                     'category': 'extraction-failure', 'script': site['file'],
                                     'line': site['line'], 'method': site['method'], 'detail': detail})
        unresolved = next((use for use in uses if not use['displayQualified']), None)
        if unresolved:
            pending(unresolved['detail'], unresolved)
            continue
        layouts = {(use['delimiter'], use['firstRow'], use['column'], use.get('rowWidth')) for use in uses}
        if len(layouts) != 1:
            pending('多处脚本读取同一章节表时使用了不同的行列。', reader)
            continue
        if rel in collector.files:
            pending('这个文件还承担其他原生资源的用途，需要核对两种读法。', reader)
            continue
        delimiter, first, column, width = layouts.pop()
        try:
            raw = read_table(rel)
            text = raw.decode('utf-8-sig')
            entries = list(display_cells(text, delimiter, first, column, width))
        except (ValueError, OSError, csv.Error) as error:
            pending(str(error), reader)
            continue
        if not entries:
            pending('按脚本的行列读法，未找到可提取的章节文字。', reader)
            continue
        collector.files[rel] = raw
        collector.meta[rel] = {'encoding': 'utf-8', 'bom': 'efbbbf' if raw.startswith(b'\xef\xbb\xbf') else ''}
        syntax = 'renpy' if any(use.get('control') == 'RichTextLabel' for use in uses) else 'godot_plain'
        unit_ids = []
        for row, value, start, end in entries:
            context = {'row': row + 1, 'column': column + 1, 'script': reader['file'], 'line': reader['line'],
                       'method': reader['method'], **{k: reader[k] for k in ('scene', 'node', 'control') if k in reader}}
            try:
                ident = collector.add(rel, formats.span(start, end, 'csv'), value, 'dialogue', context, syntax)
            except formats.SourceControlError as error:
                pending(f'章节表第 {row + 1} 行的控制符需要核对。{error}', reader)
                continue
            if ident:
                unit_ids.append(ident)
        if unit_ids:
            accepted.add(rel)
        if len(unit_ids) == len(entries):
            for use in uses:
                if use.get('mountCount') == 1 and use.get('scene') in collector.files and use.get('displayExpression'):
                    sites = collector.meta[use['file']].setdefault('godotCsvDisplaySites', [])
                    sites.append({'table': rel, 'scene': use['scene'], 'line': use['displayLine'],
                                  'expression': use['displayExpression'], 'delimiter': delimiter,
                                  'column': column, 'unitIds': unit_ids})
    return accepted


def display_cells(text, delimiter, first, column, width):
    # get_line discards CR and splits on NUL. Ambiguous input needs its own reader.
    if '\0' in text or re.search(r'\r(?!\n)', text):
        raise ValueError('章节表含有会改变 Godot 分行结果的字符。')
    for row, cells in enumerate(formats.csv_cells(text, delimiter=delimiter)):
        # Godot toggles quoting even mid-field. Only ordinary quoted CSV agrees with csv.reader.
        if any(text.find('"', start, end) >= 0 and text[start] != '"' for _, start, end in cells):
            raise ValueError(f'章节表第 {row + 1} 行的引号需要按游戏读法核对。')
        if row < first or column >= len(cells) or width is not None and len(cells) != width:
            continue
        value, start, end = cells[column]
        if value.strip():
            yield row, value.replace('\r\n', '\n'), start, end
