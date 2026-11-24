"""Verified text overlays enter native assembly after its immutable build stage."""
import hashlib
import json
from pathlib import Path
import re
import shutil
import unicodedata

from rgss_archive import destination


TEXT_EXTENSIONS = {'.json', '.gd', '.tscn', '.tres', '.csv', '.txt', '.ks', '.tjs',
                   '.rpy', '.js', '.mjs', '.cjs', '.html', '.htm', '.css', '.po',
                   '.cfg', '.ini', '.xml', '.yaml', '.yml', '.twee', '.tw', '.rb',
                   '.gdshader', '.shader'}
HASH = re.compile(r'[0-9a-f]{64}')


def text_bytes(data, name, helpers):
    codecs = ['utf-16'] if data.startswith((b'\xff\xfe', b'\xfe\xff')) else ['utf-8-sig', 'cp932']
    text = None
    for codec in codecs:
        try:
            text = data.decode(codec)
            break
        except UnicodeError:
            continue
    if text is None or any(ord(char) < 32 and char not in '\t\r\n' for char in text):
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay requires a text resource: ' + name)
    if Path(name).suffix.lower() == '.json':
        try:
            json.loads(text)
        except (ValueError, RecursionError) as error:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay JSON is invalid: ' + name) from error


def json_chapter(path, name, helpers):
    raw = path.read_bytes()
    try:
        if raw.startswith((b'\xff\xfe', b'\xfe\xff')):
            raw = raw.decode('utf-16').encode('utf-8')
        doc = helpers.native.parse_json(raw)
        if not isinstance(doc, (dict, list)):
            raise ValueError('Expected a structured chapter')
        return doc
    except (ValueError, RecursionError) as error:
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Recorded chapter requires a JSON document: ' + name) from error


def same_json_layout(before, after):
    if type(before) != type(after): return False
    if isinstance(before, dict):
        return before.keys() == after.keys() and all(same_json_layout(v, after[k]) for k, v in before.items())
    if isinstance(before, list):
        return len(before) == len(after) and all(same_json_layout(a, b) for a, b in zip(before, after))
    return isinstance(before, str) or before == after


def check_line_overlay(original, translated, spans, name, helpers):
    def lines(raw):
        bom = raw.startswith(b'\xef\xbb\xbf')
        text = raw[3:] if bom else raw
        try:
            text.decode('utf-8')
        except UnicodeError:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Line chapter must retain UTF-8: ' + name) from None
        if re.search(rb'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)', text):
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Line chapter contains unsupported controls: ' + name)
        return bom, re.split(rb'(\r?\n)', text)

    bom, before = lines(original)
    next_bom, after = lines(translated)
    if bom != next_bom or before[1::2] != after[1::2]:
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Line chapter separators changed: ' + name)
    if (not isinstance(spans, list) or not spans or any(not isinstance(pair, list) or len(pair) != 2
            or any(type(n) is not int for n in pair) for pair in spans)):
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Expected verified line byte ranges: ' + name)
    allowed = {tuple(pair) for pair in spans}
    if len(allowed) != len(spans):
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Repeated line range: ' + name)
    offset = 3 if bom else 0
    for i, chunk in enumerate(before):
        end = offset + len(chunk)
        if i % 2 == 0 and chunk and (offset, end) in allowed:
            allowed.remove((offset, end))
        elif chunk != after[i]:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Changed an unselected chapter line: ' + name)
        offset = end
    if allowed:
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Selected range is not a complete chapter line: ' + name)


def checked_utf8_limits(args, helpers):
    work = helpers.clean_path(helpers.path_arg(args, 'workspaceDir', 'workDir'))
    metadata = helpers.native.read(work / 'technical/product-source.json')
    if metadata.get('godot', {}).get('version', [])[:1] != [4]:
        raise helpers.WorkerError('FORMAT_ENGINE_MISMATCH', 'product-source.godot.version requires Godot 4 for checked UTF-8')
    ref = args.get('compositeManifestRef')
    digest = ref.get('sha256') if isinstance(ref, dict) else None
    if (not isinstance(digest, str) or not HASH.fullmatch(digest) or ref.get('format') != 'pinhao-composite-manifest-ref-1'
            or ref.get('file') != 'composite-manifests/' + digest + '.json'):
        raise helpers.WorkerError('FORMAT_CHECKED_UTF8_SCOPE', 'compositeManifestRef must identify the verified resource plan')
    snapshot = helpers.clean_path(work / ref['file'])
    raw = snapshot.read_bytes() if snapshot.is_file() else None
    if raw is None or hashlib.sha256(raw).hexdigest() != digest:
        raise helpers.WorkerError('FORMAT_SOURCE_STALE', 'compositeManifestRef.sha256 differs from the verified resource plan')
    limits = {}
    for adapter in json.loads(raw)['adapters']:
        plan = adapter.get('verificationPlan') or {}
        for capability in plan.get('capabilityRefs', []):
            if capability['capabilityId'] == 'builtin-checked-utf8-span':
                for name in plan.get('checkedUtf8Files', []):
                    if name in adapter['files']:
                        limits[name] = capability['limits']['minimumPrintableRatio']
    return limits


def checked_utf8_bytes(data, name, field, minimum_ratio, helpers):
    where = name + ' (' + field + ')'
    detail = {'field': field, 'file': name}
    if b'\0' in data:
        raise helpers.WorkerError('FORMAT_TEXT_NUL', where + ' contains a NUL byte', diagnostic=detail)
    try:
        text = data.decode('utf-8-sig').replace('\r\n', '\n')
    except UnicodeError:
        raise helpers.WorkerError('FORMAT_UTF8_INVALID', where + ' must decode as strict UTF-8', diagnostic=detail) from None
    printable = 0
    for char in text:
        if char in '\t\r\n':
            continue
        category = unicodedata.category(char)
        if category == 'Cc':
            raise helpers.WorkerError('FORMAT_TEXT_CONTROL', where + ' contains a forbidden control character', diagnostic=detail)
        if category[0] in 'LMNPS' or category == 'Zs':
            printable += 1
    if not text or printable < len(text) * minimum_ratio:
        raise helpers.WorkerError('FORMAT_TEXT_PRINTABLE_RATIO', where + ' has too few printable characters', diagnostic=detail)


def entries(args, helpers, *, json_sources=None, line_sources=None, utf8_limits=None):
    rows = args.get('adapterOverlayFiles', [])
    if not isinstance(rows, list):
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlays require resource records')
    if not rows:
        return []
    root = helpers.clean_path(helpers.path_arg(args, 'adapterOverlayDir'))
    planned, seen = [], set()
    for row in rows:
        keys = {'file', 'sha256', 'sourceHash'}
        if (not isinstance(row, dict) or set(row) not in (keys, keys | {'allowedLineSpans'}, keys | {'checkedUtf8'})
                or not isinstance(row['file'], str)
                or any(not isinstance(row[key], str) or not HASH.fullmatch(row[key]) for key in ('sha256', 'sourceHash'))):
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay needs file, sha256 and sourceHash')
        name = helpers.safe_member(row['file'])
        json_source = (json_sources or {}).get(name)
        line_source = (line_sources or {}).get(name)
        if ('allowedLineSpans' in row) != bool(line_source):
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Missing verified line source: ' + name)
        if 'checkedUtf8' in row and (name not in (utf8_limits or {}) or row['checkedUtf8'] is not True):
            raise helpers.WorkerError('FORMAT_CHECKED_UTF8_SCOPE', 'adapterOverlayFiles.checkedUtf8 requires a verified Godot 4 resource: ' + name)
        if not (line_source or json_source or row.get('checkedUtf8') or Path(name).suffix.lower() in TEXT_EXTENSIONS) or name.casefold() in seen:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay needs unique supported text resources')
        seen.add(name.casefold())
        path = helpers.clean_path(destination(root, name))
        if not path.is_file() or helpers.digest_file(path) != row['sha256']:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay changed: ' + name)
        if line_source:
            original_path, original_hash = line_source
            if original_hash != row['sourceHash'] or helpers.digest_file(original_path) != original_hash:
                raise helpers.WorkerError('ADAPTER_OVERLAY', 'Recorded line chapter baseline changed: ' + name)
            check_line_overlay(original_path.read_bytes(), path.read_bytes(), row['allowedLineSpans'], name, helpers)
        elif json_source:
            original_path, original_hash = json_source
            if original_hash != row['sourceHash'] or helpers.digest_file(original_path) != original_hash:
                raise helpers.WorkerError('ADAPTER_OVERLAY', 'Recorded JSON chapter baseline changed: ' + name)
            if not same_json_layout(json_chapter(original_path, name, helpers), json_chapter(path, name, helpers)):
                raise helpers.WorkerError('ADAPTER_OVERLAY', 'Recorded chapter structure changed: ' + name)
        elif row.get('checkedUtf8'):
            checked_utf8_bytes(path.read_bytes(), name, 'after', utf8_limits[name], helpers)
        else:
            text_bytes(path.read_bytes(), name, helpers)
        planned.append((name, path))
    return planned


def check_baseline(args, name, digest, helpers):
    expected = next((row['sourceHash'] for row in args.get('adapterOverlayFiles', [])
                     if helpers.safe_member(row['file']) == name), None)
    if expected is None or digest != expected:
        raise helpers.WorkerError('ADAPTER_OVERLAY', 'Current native resource differs from the adapter baseline: ' + name)


def apply(root, args, helpers, inventory, baseline_root=None, allow_recovered_source=False, json_sources=None,
          line_sources=None):
    """sourceHash describes native-built logical bytes, then the current staged resource."""
    utf8_limits = {}
    rows = args.get('adapterOverlayFiles')
    if inventory.get('engine') == 'Godot' and isinstance(rows, list) and any(
            isinstance(row, dict) and 'checkedUtf8' in row for row in rows):
        utf8_limits = checked_utf8_limits(args, helpers)
    planned = entries(args, helpers, json_sources=json_sources, line_sources=line_sources, utf8_limits=utf8_limits)
    targets = []
    for name, source in planned:
        target = helpers.clean_path(destination(root, name))
        native = helpers.clean_path(destination(baseline_root, name)) if baseline_root else None
        baseline = native if native and native.is_file() else target
        if not baseline.is_file() or not target.is_file() and not allow_recovered_source:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Current native text resource is missing: ' + name)
        if native and native.is_file() and target == native:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay requires an independent native assembly')
        digest = helpers.digest_file(baseline)
        check_baseline(args, name, digest, helpers)
        if name in utf8_limits:
            checked_utf8_bytes(baseline.read_bytes(), name, 'before', utf8_limits[name], helpers)
        if target.is_file() and helpers.digest_file(target) != digest:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Native assembly resource changed before adapter overlay: ' + name)
        targets.append((source, target))
    for source, target in targets:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        name = target.relative_to(root).as_posix()
        expected = next(row['sha256'] for row in args['adapterOverlayFiles']
                        if helpers.safe_member(row['file']) == name)
        if helpers.digest_file(target) != expected:
            raise helpers.WorkerError('ADAPTER_OVERLAY', 'Adapter overlay changed during assembly: ' + name)
    if planned:
        inventory['adapterFiles'] = len(planned)
    return [name for name, _ in planned]
