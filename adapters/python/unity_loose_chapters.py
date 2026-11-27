"""Bind a loose Unity chapter to the local file and display column used by its reader."""
import codecs
from collections import defaultdict
import re

import rpgmaker as core
import text_formats as formats
from native_attempt import filesystem_path
from rgss_archive import destination
from unity_textasset_policy import valid_text, visible_text


def decode(raw):
    # StreamReader checks the four-byte BOMs before the overlapping UTF-16 markers.
    for marker, encoding in ((codecs.BOM_UTF32_LE, 'utf-32-le'), (codecs.BOM_UTF32_BE, 'utf-32-be')):
        if raw.startswith(marker):
            return raw[len(marker):].decode(encoding), encoding, marker.hex()
    return formats.decode_source(raw)


def display_cells(text, delimiter, column, first_row):
    # File.ReadAllLines + String.Split(char) treats quotes literally. A CSV reader does not.
    for number, line in enumerate(re.finditer(r'[^\r\n]*(?:\r\n|\r|\n|$)', text)):
        if number < first_row or not line[0]:
            continue
        body = line[0].rstrip('\r\n')
        cells = body.split(delimiter)
        if column < len(cells) and visible_text(cells[column]):
            start = line.start() + sum(len(cell) + 1 for cell in cells[:column])
            yield {'path': [number, column], 'span': [start, start + len(cells[column])],
                   'source': cells[column], 'kind': 'dialogue'}


def collect(game, collector, records, evidence, roots, assemblies, helpers, issues, add_entry):
    grouped = defaultdict(list)
    for contract in evidence:
        root, name = contract.get('dataRoot'), contract.get('relativePath')
        assembly = contract.get('assemblyFile', '')
        if (root not in roots or not assembly.startswith(root + '/Managed/') or assembly not in assemblies
                or contract.get('assemblySha256') != assemblies[assembly] or not isinstance(name, str)):
            continue
        try:
            if helpers.safe_member(name) != name:
                continue
            rel = root + '/StreamingAssets/' + name
            if helpers.excluded(rel):
                continue
            physical = helpers.clean_path(destination(game, rel))
            # Coalesce aliases by the path that actually exists on this filesystem.
            rel = physical.resolve().relative_to(game.resolve()).as_posix()
        except (ValueError, OSError):
            continue
        grouped[rel].append(contract)

    hashes = {}
    for rel, readers in sorted(grouped.items()):
        def pending(reason, reader):
            issues.append({'kind': 'unity_streaming_table_requires_review', 'category': 'extraction-failure',
                           'file': rel, 'method': reader['method'], 'assemblyFile': reader['assemblyFile'],
                           'detail': reason})
        reader = readers[0]
        unresolved = next((r for r in readers if r.get('displayQualified') is not True), None)
        if unresolved is not None:
            detail = unresolved.get('detail') or '显示列与剧情逻辑的用途仍需核对。'
            pending('已定位到章节路径。' + detail, unresolved)
            continue
        structures = {(r.get('delimiter'), r.get('column'), r.get('firstRow')) for r in readers}
        if len(structures) != 1:
            pending('多处游戏代码对同一文件使用了不同的起始行、分隔符或显示列。', reader)
            continue
        delimiter, column, first = structures.pop()
        if (not isinstance(delimiter, str) or len(delimiter) != 1 or delimiter in '\r\n\0'
                or type(column) is not int or column < 0 or type(first) is not int or first < 0):
            pending('章节读法尚不能确定文字的边界。', reader)
            continue
        try:
            raw = filesystem_path(destination(game, rel)).read_bytes()
            text, encoding, bom = decode(raw)
        except UnicodeError:
            pending('无法按游戏的默认文字编码读取章节。', reader)
            continue
        except OSError:
            pending('无法打开游戏读到的章节文件，请核对游戏目录中的这一路径。', reader)
            continue
        entries = list(display_cells(text, delimiter, column, first))
        if not entries:
            pending('已找到游戏读取的章节，但在指定列中未找到可提取的文字。', reader)
            continue
        snapshot = filesystem_path(destination(collector.root, rel))
        snapshot.parent.mkdir(parents=True, exist_ok=True)
        snapshot.write_bytes(raw)
        hashes[rel] = core.sha(raw)
        virtual = '__unity_text__/' + core.sha(('streaming\0' + rel).encode())[:24] + '.json'
        target = destination(collector.root, virtual)
        core.write(target, {'entries': entries})
        file, _ = collector.document(target)
        records[file] = {'carrier': rel, 'type': 'StreamingTable',
                         'binding': {'format': 'unity-streaming-column', 'delimiter': delimiter,
                                     'column': column, 'firstRow': first, 'encoding': encoding, 'bom': bom}}
        origin = {'engine': 'unity', 'carrier': rel, 'member': '@', 'objectKey': 'streaming-table'}
        reader_locators = [{key: r[key] for key in ('assemblyFile', 'assemblySha256', 'method', 'methodToken', 'offset')
                            if key in r} for r in readers]
        methods = {(r['assemblyFile'], r.get('methodToken'), r['method']) for r in readers}
        for index, entry in enumerate(entries):
            row, col = entry['path']
            locator = {'row': row, 'column': col, 'span': entry['span'], 'readers': reader_locators}
            source_context = {'origin': origin, 'blockKey': 'streaming-table', 'recordKey': str(row), 'ordinal': row}
            if len(methods) == 1:
                source_context['method'] = reader['method']
            source_context['facts'] = {key: {'basis': 'unity-verified-streaming-reader', 'locator': locator}
                                       for key in source_context}
            context = {'carrier': rel, 'line': row + 1, 'column': col + 1, 'method': reader['method'],
                       'native_source_context': source_context}
            add_entry(collector, file, index, entry, context, 'unity_display', issues)
    return hashes


def write_table(raw, record, updates):
    binding = record['binding']
    text, encoding, bom = decode(raw)
    delimiter = binding['delimiter']
    if (encoding, bom) != (binding['encoding'], binding['bom']):
        raise ValueError('章节表编码与导入时不同。')
    parts, cursor = [], 0
    for entry, translated in sorted(updates, key=lambda pair: pair[0]['span'][0]):
        start, end = entry['span']
        if not cursor <= start <= end <= len(text) or text[start:end] != entry['source']:
            raise ValueError('章节表中的文字与导入位置不符。')
        if not valid_text(translated) or any(c in translated for c in (delimiter, '\r', '\n')):
            raise ValueError('章节译文含有游戏用于分列或换行的字符：' + record['carrier'] + ' 第 ' + str(entry['path'][0] + 1) + ' 行。')
        parts.extend((text[cursor:start], translated))
        cursor = end
    return bytes.fromhex(bom) + (''.join(parts) + text[cursor:]).encode(encoding)
