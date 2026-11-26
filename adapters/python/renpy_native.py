"""Recover standard compiled Ren'Py scripts without executing their pickle globals."""
from __future__ import annotations

import ast
import collections
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import pickle
import pickletools
import re
import shutil
import struct
import sys
import tempfile
import textwrap
import zlib

from native_attempt import filesystem_path, recovered_script, script_digest

HEADER = b'RENPY RPC2'
MAX_SCRIPT = 128 * 1024 * 1024
UPSTREAM_COMMIT = '3ae8334ed71a05535927dcc559663d3aca51215b'
_DECOMPILER = None

TRIPLE = re.compile(r'''r?("{3}|'{3}|\x60{3})''')
_LINE_TOKEN = re.compile(r'''["'\x60#()\[\]{}\n]|\\\r?\n''')
_PHYSICAL_LINE = re.compile(r'[^\n]*\n|[^\n]+$')
_PARAGRAPH_BREAK = {'single': re.compile(r'\r?\n'), 'double': re.compile(r'\r?\n(?: *\r?\n)+')}
_DISPLAY_MARKER = re.compile(r'(?<![\w.])(?P<call>_|_p|__|Character|DynamicCharacter)\s*\(\s*(?:_\s*\(\s*)?')
_SAY_CLAUSE = re.compile(r'(?:nointeract|interact|id[ \t]+[A-Za-z_]\w*|(?P<transition>with)[ \t]+[A-Za-z_][\w.]*)\b')
_CALL_OPEN = re.compile(r'[ \t]*\(')


def string_end(text, start):
    quote = text[start]
    delimiter = quote * 3 if text.startswith(quote * 3, start) else quote
    pos = start + len(delimiter)
    while pos < len(text):
        if text[pos] == '\\':
            pos += 2
        elif text.startswith(delimiter, pos):
            return pos + len(delimiter)
        else:
            pos += 1
    return None


def statement_lines(text):
    """Yield the first physical line of each Ren'Py logical statement."""
    pos, number = 0, 1
    while pos < len(text):
        first = _PHYSICAL_LINE.match(text, pos)
        yield number, first
        cursor, depth = pos, 0
        while match := _LINE_TOKEN.search(text, cursor):
            token = match[0]
            cursor = match.end()
            if token in ('"', "'", chr(96)):
                cursor = string_end(text, match.start())
                if cursor is None:
                    return
            elif token == '#':
                cursor = text.find('\n', cursor)
                if cursor < 0:
                    return
            elif token in '([{':
                depth += 1
            elif token in ')]}' and depth:
                depth -= 1
            elif token == '\n' and not depth:
                break
        else:
            return
        number += text.count('\n', pos, cursor)
        pos = cursor


def say_end(text, pos):
    """Read the syntax after the dialogue without evaluating or editing its presentation arguments."""
    arguments = False
    while pos < len(text):
        char = text[pos]
        if char in '#\r\n':
            break
        if char in ' \t':
            pos += 1
            continue
        clause = _SAY_CLAUSE.match(text, pos)
        if clause:
            pos = clause.end()
            # A call in the transition expression belongs to 'with', even if
            # this Say already supplied separate presentation arguments.
            transition_call = _CALL_OPEN.match(text, pos) if clause['transition'] else None
            if not transition_call:
                continue
            pos = transition_call.end() - 1
        elif char != '(' or arguments:
            return None
        else:
            arguments = True
        start, depth = pos, 1
        pos += 1
        while depth and pos < len(text):
            char = text[pos]
            if char in ('"', "'"):
                pos = string_end(text, pos)
                if pos is None:
                    return None
            elif char == '#':
                pos = text.find('\n', pos)
                if pos < 0:
                    return None
            else:
                depth += (char == '(') - (char == ')')
                pos += 1
        try:
            ast.parse('say' + text[start:pos], mode='eval')
        except (ValueError, SyntaxError, RecursionError):
            return None
    return pos


def add_monologue(text, start, end, mode, collector, file, context):
    """Bind each Ren'Py say interaction to just its physical paragraph in the source."""
    import text_formats as formats
    literal = TRIPLE.match(text, start)
    body_start, body_end = literal.end(), end - 3
    if text[start] == 'r':
        # Raw triple strings produce one ordinary Say with literal whitespace and backslashes.
        collector.add(file, formats.span(start, end, 'renpy_raw_say'), text[body_start:body_end].replace('\r', ''),
                      'dialogue', context, 'renpy')
        return

    def unescape(match):
        value = match[1]
        if match[2]:
            return chr(int(match[2], 16))
        return {'{': '{{', '[': '[[', '%': '%%', 'n': '\n', 'u': ''}.get(value, value)

    first = body_start
    separator = _PARAGRAPH_BREAK.get(mode)
    breaks = separator.finditer(text, first, body_end) if separator else ()
    spans = []
    for match in breaks:
        spans.append((first, match.start()))
        first = match.end()
    spans.append((first, body_end))
    line, cursor = context['line'] + text.count('\n', start, body_start), body_start
    for first, last in spans:
        raw = text[first:last]
        if not raw.strip():
            continue
        first += len(raw) - len(raw.lstrip())
        last -= len(raw) - len(raw.rstrip())
        line += text.count('\n', cursor, first)
        cursor = first
        value = re.sub(r' *\n *', '\n', text[first:last].replace('\r', ''))
        value = re.sub(' +' if mode == 'none' else '[ \n]+', ' ', value)
        value = re.sub(r'\\(u([0-9a-fA-F]{1,4})|.)', unescape, value)
        if value != '{clear}':
            collector.add(file, formats.span(first, last, 'renpy_paragraph', quote=literal[1][0]), value,
                          'dialogue', dict(context, line=line), 'renpy')


def _decompiler():
    global _DECOMPILER
    if _DECOMPILER is None:
        package = Path(__file__).parent / 'vendor' / 'unrpyc' / 'decompiler'
        spec = importlib.util.spec_from_file_location('_pinhao_unrpyc', package / '__init__.py',
                                                     submodule_search_locations=[str(package)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        _DECOMPILER = module
    return _DECOMPILER


def _inflate(raw):
    decoder = zlib.decompressobj()
    result = decoder.decompress(raw, MAX_SCRIPT + 1)
    if len(result) > MAX_SCRIPT or decoder.unconsumed_tail or not decoder.eof or decoder.unused_data:
        raise ValueError('Oversized or incomplete compiled RenPy script')
    return result


def _slots(raw):
    if not raw.startswith(HEADER):
        return {1: raw}
    cursor, entries = len(HEADER), {}
    while cursor + 12 <= len(raw):
        slot, offset, length = struct.unpack_from('<III', raw, cursor)
        cursor += 12
        if slot == 0:
            break
        if slot in entries or slot > 1024 or length <= 0 or offset + length > len(raw):
            raise ValueError('Invalid compiled RenPy slot table')
        entries[slot] = (offset, length)
    else:
        raise ValueError('Unterminated compiled RenPy slot table')
    ranges = sorted(entries.values())
    if any(offset < cursor for offset, _ in ranges) or any(a + size > b for (a, size), (b, _) in zip(ranges, ranges[1:])):
        raise ValueError('Overlapping compiled RenPy slots')
    if 1 not in entries:
        raise ValueError('Compiled RenPy script has no source AST slot')
    return {slot: raw[offset:offset + length] for slot, (offset, length) in entries.items()}


class ScriptDecodeError(ValueError):
    """Only failures inside the compiled-script decoder may quarantine a winner."""


class NoRecoverableScripts(ValueError):
    code = 'NATIVE_TEXT_UNAVAILABLE'

    def __init__(self, failures):
        first = failures[0]
        super().__init__(f"No recoverable RenPy scripts ({len(failures)} failed). "
                         f"{first['origin']}:{first['file']}: {first['error']['message']}")


@contextlib.contextmanager
def _decode_errors():
    try:
        yield
    except (ValueError, TypeError, LookupError, AttributeError, AssertionError, EOFError, OverflowError, RecursionError,
            struct.error, zlib.error, pickle.UnpicklingError, NotImplementedError) as error:
        raise ScriptDecodeError(str(error) or type(error).__name__) from error
    except Exception as error:
        # unrpyc raises plain Exception for unsupported AST variants such as SL1 screens.
        if type(error) is not Exception:
            raise
        raise ScriptDecodeError(str(error) or type(error).__name__) from error


def _read_compiled(path):
    path = filesystem_path(path)
    if not 0 < path.stat().st_size <= MAX_SCRIPT:
        raise ScriptDecodeError('Compiled RenPy script size is unsupported')
    return path.read_bytes()


def inspect_rpyc(path):
    raw = _read_compiled(path)
    with _decode_errors():
        slots = _slots(raw)
        payload = _inflate(slots[1])
        python2 = any(op.name in ('BINSTRING', 'SHORT_BINSTRING', 'STRING') for op, _, _ in pickletools.genops(payload))
    return {'format': 'rpyc2' if raw.startswith(HEADER) else 'rpyc1', 'slots': sorted(slots),
            'python2': python2, 'sha256': hashlib.sha256(raw).hexdigest()}


def _load_ast(payload):
    decompiler = _decompiler()
    magic, compat = decompiler.renpycompat.magic, decompiler.renpycompat

    class ScriptUnpickler(magic.SafeUnpickler):
        def find_class(self, module, name):
            if (module, name) in (('collections', 'OrderedDict'), ('collections', 'defaultdict')):
                return getattr(collections, name)
            if (module, name) == ('_codecs', 'encode'):
                def literal_bytes(value, encoding, errors='strict'):
                    if not isinstance(value, str) or encoding not in ('latin1', 'latin-1') or errors != 'strict':
                        raise ValueError('Unsupported pickle byte conversion')
                    return value.encode('latin-1')
                return literal_bytes
            containers = {'set': set, 'frozenset': frozenset, 'list': list, 'tuple': tuple,
                          'dict': dict, 'str': str, 'unicode': str, 'bytes': bytes}
            if module in ('builtins', '__builtin__') and name in containers:
                return containers[name]
            if module.startswith('renpy.') and re.fullmatch(r'[A-Za-z_]\w*', name):
                return compat.CLASS_FACTORY(name, module)
            raise ValueError('Executable compiled-script pickle global rejected: ' + module + '.' + name)

        def persistent_load(self, value):
            raise ValueError('Persistent compiled-script pickle reference rejected')

        def get_extension(self, code):
            raise ValueError('Compiled-script pickle extension rejected')

    # Reject these even when the process already has a pickle extension cached.
    for opcode, _, _ in pickletools.genops(payload):
        if opcode.name in ('EXT1', 'EXT2', 'EXT4', 'PERSID', 'BINPERSID'):
            raise ValueError('Compiled-script pickle extension/reference rejected')
    document = ScriptUnpickler(io.BytesIO(payload), compat.CLASS_FACTORY, encoding='ASCII', errors='strict').load()
    if not isinstance(document, tuple) or len(document) != 2 or not isinstance(document[0], dict) or not isinstance(document[1], list):
        raise ValueError('Compiled RenPy script must contain metadata and an AST list')
    return document


def decompile(path):
    raw, decoder = _read_compiled(path), _decompiler()
    with _decode_errors():
        payload = _inflate(_slots(raw)[1])
        metadata, statements = _load_ast(payload)
        stream, messages = io.StringIO(), []
        decoder.pprint(stream, statements, decoder.Options(log=messages, init_offset=False))
        text = stream.getvalue()
        text.encode('utf-8')  # Reject invalid Unicode inside this script before caching or writing an RPY.
        # The version and decoder messages travel with the script in cache and recovery evidence.
        json.dumps([metadata.get('version'), *map(str, messages)], ensure_ascii=False, allow_nan=False).encode('utf-8')
        if not text.strip() or '<<<COULD NOT DECOMPILE:' in text or any('could not decompile' in str(item).lower() for item in messages):
            raise ValueError('Compiled RenPy statements require an additional decompiler recipe')
    return text, metadata, messages


def _script_identity(path, name, origin):
    return {'file': name, 'origin': origin, 'inputSha256': script_digest(path)}


def _script_failure(identity, error):
    return {**identity, 'phase': 'decompile', 'error': {'code': 'RENPY_DECOMPILE_FAILED', 'message': str(error)}}


def script_path(name):
    # loader.scandirfiles ignores these top-level folders even inside RPAs.
    return not name.startswith(('game/cache/', 'game/saves/')) and name.lower().endswith(('.rpy', '.rpyc'))


def source_name(name):
    path = Path(name)
    return path.with_suffix('.rpy').as_posix() if path.suffix.lower() == '.rpyc' else name


def recover_script(path, identity, attempt=None, cache_dir=None):
    codec = 'unrpyc:' + UPSTREAM_COMMIT
    name, origin = identity['file'], identity['origin']
    try:
        if cache_dir is None:
            text, metadata, warnings = decompile(path)
            reused = False
        else:
            text, metadata, warnings, reused, digest = recovered_script(path, cache_dir, decompile, codec)
            if digest != identity['inputSha256']:
                raise ValueError('RenPy script changed during recovery: ' + name)
    except ScriptDecodeError as error:
        if attempt:
            attempt.resource(origin + ':' + name, **_script_failure(identity, error), status='failed')
        raise
    if attempt:
        material = attempt.material(origin + '\0' + name, text)
        attempt.resource(origin + ':' + name, **identity, phase='decompile', status='extracted_unverified',
                         codec=codec, material=material, reused=reused)
    return text, metadata, warnings


def recover_sources(root, attempt=None, cache_dir=None, layout=None):
    """Recover missing RPY files in an already copied/unpacked game directory."""
    root = Path(root)
    failures = list(layout['failures']) if layout else []
    failed = {row['file'] for row in failures}
    if layout:
        winners = layout['scriptWinners']
    else:
        winners = [_script_identity(path, path.relative_to(root).as_posix(), 'loose')
                   for path in sorted((root / 'game').rglob('*'))
                   if script_path(path.relative_to(root).as_posix()) and path.is_file()
                   and (path.suffix.lower() == '.rpy' or not path.with_suffix('.rpy').is_file())]
    pending, messages = [], []
    for identity in winners:
        rel = identity['file']
        path = root / rel
        if layout and script_digest(path) != identity['inputSha256']:
            raise ValueError('Staged RenPy script differs from selected winner: ' + rel)
        if path.suffix.lower() == '.rpy' or rel in failed:
            continue
        try:
            text, metadata, warnings = recover_script(path, identity, None if layout else attempt, cache_dir)
            details = inspect_rpyc(path)
        except ScriptDecodeError as error:
            if layout:
                # Preparation decoded these exact bytes. An inconsistent second result invalidates its load order.
                raise
            failures.append(_script_failure(identity, error))
            continue
        pending.append((root / source_name(rel), text, {**details, **identity,
                        'sourceSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
                        'scriptVersion': metadata.get('version')}))
        messages.extend({'file': rel, 'message': str(message)} for message in warnings)
    if failures and len(failures) == len(winners):
        raise NoRecoverableScripts(failures)
    for path, text, _ in pending:
        path.write_text(text, encoding='utf-8', newline='\n')
    return {'decompiled': [details for _, _, details in pending], 'warnings': messages, 'failures': failures,
            'tool': {'name': 'unrpyc', 'commit': UPSTREAM_COMMIT}}


def mixed_script_edits(manifest, build_report, args, helpers):
    """Use the final display bytes to decide which archived scripts need a loose override."""
    import adapter_overlay

    built_hashes = build_report['files_sha256']
    edits = {name for name, row in manifest['files'].items() if built_hashes[name] != row['sha256']}
    rows = args.get('adapterOverlayFiles') or []
    overlays = []
    for row, (name, _) in zip(rows, adapter_overlay.entries(args, helpers)):
        if name not in manifest['files']:
            if name.lower().endswith('.rpy'):
                raise ValueError('RenPy script overlay has no recovered winning source: ' + name)
            overlays.append(row)
            continue
        adapter_overlay.check_baseline(args, name, built_hashes[name], helpers)
        if row['sha256'] == manifest['files'][name]['sha256']:
            edits.discard(name)
            continue
        edits.add(name)
        if row['sha256'] != built_hashes[name]:
            overlays.append(row)
    return edits, {**args, 'adapterOverlayFiles': overlays}


def mixed_delivery_files(game, built, metadata, changed, args, helpers):
    """Keep the RPAs intact. Shadow only edited scripts, using Ren'Py's full filenames."""
    import rpa_archive
    from rgss_archive import destination

    layout = metadata['archiveLayouts']
    winners = {source_name(row['file']): row for row in layout['scriptWinners']}
    sources = {name: destination(built, name) for name in changed}
    companions = {}
    for name in changed:
        if destination(game, name[:-4] + '_ren.py').is_file():
            raise ValueError('RenPy Python source conflicts with an edited RPY: ' + name)
        winner = winners[name]
        compiled = winner if winner['file'].lower().endswith('.rpyc') else winner.get('companion')
        if compiled:
            rel = compiled['file']
            path = destination(Path(metadata['nativeSource']), rel)
            if helpers.digest_file(path) != compiled['inputSha256']:
                raise ValueError('Recovered RenPy compiled bytes changed: ' + rel)
            sources[rel] = path
            companions[name] = rel

    # An added patch or loose script can change which AST runs, even when all
    # previously fingerprinted originals still match.
    # Never let optional workbench scripts or fonts replace an original game member.
    reserved = {'game/' + stem + ext: feature
                for stem, feature in [('zz_pinhao_assist', 'assist'), ('zzpinhao_font', 'font')]
                for ext in ('.rpy', '.rpyc', '_ren.py')}
    if args.get('fontPath'):
        reserved['game/pinhao-localization/font' + Path(args['fontPath']).suffix.lower()] = 'font'
    current, conflicts = set(), {}
    for name, path in helpers.files_in(game):
        if name.startswith('game/') and (path.suffix.lower() in ('.rpy', '.rpyc') or
                                         path.suffix.lower() == '.rpa' and name.count('/') == 1):
            current.add(name)
        if feature := reserved.get(name.casefold()):
            conflicts[feature] = name
    if current != set(metadata['sourceFiles']):
        raise helpers.WorkerError('SOURCE_CHANGED', 'RenPy archive or script list changed since extraction')
    changed_compiled = {(name + 'c').casefold(): name + 'c' for name in changed}
    for archive in layout['initialOrder']:
        for member, _ in rpa_archive.read_index(destination(game, archive)):
            rel = 'game/' + member
            if helpers.excluded(rel):
                raise ValueError('Cannot preserve RenPy archive containing an excluded member: ' + archive + '/' + member)
            if feature := reserved.get(rel.casefold()):
                conflicts[feature] = archive + '/' + member
            expected = changed_compiled.get(rel.casefold())
            if expected and (rel != expected or rel not in sources):
                raise ValueError('Cannot shadow the archived RenPy compiled filename exactly: ' + rel)
    return sources, companions, conflicts


def verify_mixed_delivery(output, companions, helpers):
    """SDK listdirfiles deduplicates exact names; Script then groups by (stem, directory)."""
    from rgss_archive import destination

    actual_files = {name for name, _ in helpers.files_in(output)}
    for source, compiled in companions.items():
        if source not in actual_files or compiled != source + 'c' or compiled not in actual_files:
            raise ValueError('Cannot pair RenPy script filenames in the output directory: ' + source)
        # load_appropriate_file reparses the RPY when the RPYC source digest
        # differs. The runtime can then replace this independent copy of the AST.
        binary = filesystem_path(destination(output, compiled))
        with binary.open('rb') as stream:
            stream.seek(max(0, binary.stat().st_size - 16))
            stored = stream.read()
        if hashlib.md5(filesystem_path(destination(output, source)).read_bytes()).digest() == stored:
            raise ValueError('Edited RenPy script still matches the compiled source digest: ' + source)


def _literal(text, offset):
    match = re.match(r'''(?:[uU])?("""|''' + "'''" + r'''|"|')''', text[offset:])
    if not match:
        return None
    quote = match[1]
    cursor = offset + match.end()
    while cursor < len(text):
        if text[cursor] == '\\':
            cursor += 2
        elif text.startswith(quote, cursor):
            end = cursor + len(quote)
            try:
                value = ast.literal_eval(text[offset:end])
            except (SyntaxError, ValueError):
                value = None
            return (value, end) if isinstance(value, str) else None
        else:
            cursor += 1
    return None


def collect_extra_entries(text, collector, file):
    """Collect explicit translation markers and static Python Character names."""
    import text_formats as formats
    cursor = 0
    while cursor < len(text):
        if text[cursor] == '#':
            newline = text.find('\n', cursor)
            cursor = len(text) if newline < 0 else newline + 1
            continue
        if text[cursor] in ('"', "'", chr(96)):
            cursor = string_end(text, cursor) or len(text)
            continue
        marker = _DISPLAY_MARKER.match(text, cursor)
        if marker:
            begin = marker.end()
            value = _literal(text, begin)
            if value:
                source, end = value
                key = (file, (begin, end))
                if key not in collector.targets:
                    kind = 'speaker_name' if marker['call'].endswith('Character') else 'ui_text'
                    collector.add(file, formats.span(begin, end, 'quoted'), source, kind,
                                  {'line': text.count('\n', 0, begin) + 1, 'displayCall': marker['call']}, 'renpy')
                cursor = end
                continue
        cursor += 1


def _archive_reference(node):
    return isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == 'config' and node.attr == 'archives'


def _archive_statements(text):
    """Read archive configuration from init Python and literal RenPy defines."""
    statements, lines, index = [], text.splitlines(), 0
    while index < len(lines):
        line = lines[index]
        header = re.fullmatch(r'\s*init(?:\s+(-?\d+))?\s+python(?:\s+in\s+\w+)?\s*:\s*(?:#.*)?', line)
        if header:
            begin, index = index + 1, index + 1
            indentation = len(line) - len(line.lstrip())
            while index < len(lines) and (not lines[index].strip() or len(lines[index]) - len(lines[index].lstrip()) > indentation):
                index += 1
            body = '\n'.join(lines[begin:index])
            try:
                nodes = ast.parse(textwrap.dedent(body)).body
            except SyntaxError:
                if re.search(r'\bconfig\s*\.\s*archives\b', body):
                    raise ValueError('Archive configuration requires a Python-version-specific recipe') from None
                continue
            for node in nodes:
                if any(_archive_reference(value) for value in ast.walk(node)):
                    statements.append((int(header[1] or 0), begin + node.lineno, node))
            continue
        define = re.match(r'\s*define\s+config\.archives\s*=\s*(.+)', line)
        if define:
            try:
                node = ast.parse('config.archives = ' + define[1]).body[0]
            except SyntaxError:
                raise ValueError('Archive configuration requires a multiline define recipe') from None
            statements.append((0, index + 1, node))
        elif re.match(r'\s*(?:\$\s*)?config\s*\.\s*archives\b', line):
            raise ValueError('Runtime archive reordering requires an explicit engine recipe')
        index += 1
    return statements


def _configured_archives(scripts, default):
    operations = []
    for file, text in sorted(scripts.items()):
        operations.extend((priority, file, line, node) for priority, line, node in _archive_statements(text))
    result = list(default)
    for _, _, _, node in sorted(operations, key=lambda item: item[:3]):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and _archive_reference(node.targets[0]):
            result = ast.literal_eval(node.value)
        elif isinstance(node, ast.AugAssign) and isinstance(node.op, ast.Add) and _archive_reference(node.target):
            result += ast.literal_eval(node.value)
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute) and _archive_reference(node.value.func.value):
            call = node.value
            arguments = [ast.literal_eval(arg) for arg in call.args]
            if call.keywords or call.func.attr not in ('append', 'extend', 'insert', 'remove', 'reverse', 'sort'):
                raise ValueError('Dynamic archive configuration requires an explicit engine recipe')
            getattr(result, call.func.attr)(*arguments)
        else:
            raise ValueError('Conditional/dynamic archive configuration requires an explicit engine recipe')
        if not isinstance(result, list) or any(not isinstance(name, str) or '/' in name or '\\' in name or name in ('.', '..') for name in result):
            raise ValueError('Archive configuration must be a list of archive basenames')
    return result


def merge_archives(game, source, info, helpers, attempt=None, cache_dir=None):
    """Flatten standard RPA resources using RenPy's script and asset priorities."""
    import rpa_archive
    from rgss_archive import destination

    game, source = Path(game), Path(source)
    source.mkdir(parents=True)
    initial = sorted(info.get('archives', []), reverse=True)
    if attempt:
        attempt.document.update(loadingOrderStatus='unproven', initialOrder=initial, resourceOrder=None)
        attempt.save()
    archive_names = {Path(file).stem: file for file in initial}
    loose = {'game/' + name[5:]: path for name, path in helpers.files_in(game)
             if name.startswith('game/') and not helpers.excluded(name) and path.suffix.lower() != '.rpa'}
    with contextlib.ExitStack() as stack:
        folders = {}
        for file in initial:
            if attempt:
                attempt.resource(file, file=file, phase='unpack', status='unexamined', inputSha256=helpers.digest_file(game / file))
            temp = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='pinhao-rpa-', dir=source.parent)))
            folder = temp / 'unpacked'
            for name, _ in rpa_archive.read_index(game / file):
                helpers.safe_member(name)
            rpa_archive.unpack(game / file, folder, all_resources=True)
            folders[file] = {'game/' + name: path for name, path in helpers.files_in(folder)
                             if not helpers.excluded('game/' + name)}
            if attempt:
                attempt.resource(file, phase='unpack', status='inspected', members=len(folders[file]))

        def select(order):
            selected = {}
            for file in order:
                for name, path in folders[file].items():
                    selected.setdefault(name.casefold(), (name, path, file))
            for name, path in loose.items():
                selected[name.casefold()] = (name, path, 'loose')
            return selected

        selected = select(initial)
        candidates = {key: item for key, item in selected.items() if script_path(item[0])}
        script_files = {key: item for key, item in candidates.items()
                        if key.endswith('.rpyc') or item[2] == 'loose' or key + 'c' not in candidates}
        scripts, winners, failures = {}, [], []
        for folded, (name, path, origin) in script_files.items():
            if folded.endswith('.rpyc') and folded[:-1] in script_files:
                continue  # The loose RPY wins. Keep its companion's bytes for independent delivery.
            identity = _script_identity(path, name, origin)
            winners.append(identity)
            if folded.endswith('.rpy'):
                scripts[name] = path.read_text(encoding='utf-8-sig')
                if folded + 'c' in script_files:
                    companion, compiled, archive = script_files[folded + 'c']
                    identity['companion'] = _script_identity(compiled, companion, archive)
            else:
                try:
                    scripts[source_name(name)], _, _ = recover_script(path, identity, attempt, cache_dir)
                except ScriptDecodeError as error:
                    failures.append(_script_failure(identity, error))
        if failures and not scripts:
            raise NoRecoverableScripts(failures)
        resource_order = None
        if not failures:
            order = _configured_archives(scripts, [Path(file).stem for file in initial])
            resource_order = [archive_names[name] for name in order if name in archive_names]
        status = 'unproven' if failures else 'proven-static'
        if attempt:
            attempt.document.update(loadingOrderStatus=status, initialOrder=initial, resourceOrder=resource_order)
            attempt.save()
        # A missing init script could reorder every archive. Stage only loose assets until order is proven.
        resources = {key: item for key, item in select(resource_order or []).items() if not script_path(item[0])}
        resources.update(script_files)
        for name, path, _ in resources.values():
            target = destination(source, name)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
        return {'format': 'rpa', 'initialOrder': initial, 'resourceOrder': resource_order,
                'files': len(resources), 'looseFiles': len(loose), 'scriptWinners': winners,
                'loadingOrderStatus': status, 'failures': failures}
