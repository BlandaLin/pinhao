"""Bind a CanvasItem caller to the UTF-8 chapter its getter reads one line at a time."""
from collections import defaultdict
import hashlib
import re

from godot_canvas_text import _script_class
from rgss_archive import destination, safe_relative


CALL = re.compile(r'(?:self\s*\.\s*)?(\w+)\s*\(\s*(?:\w+)\s*\)')
READ = re.compile(r'(?:return\s+|var\s+(?P<local>\w+)\s*(?::\s*(?:String\s*)?)?=\s*)'
                  r'FileAccess\s*\.\s*get_file_as_string\s*\(\s*(?P<path>\x00)\s*\)\s*'
                  r'\.\s*split\s*\(\s*(?P<separator>\x00)\s*\)\s*\[\s*(?P<index>\w+)\s*\]')
PRINT = re.compile(r'print(?:_debug)?\s*\(\s*(?:\x00|\w+)(?:\s*,\s*(?:\x00|\w+))*\s*\)')


def _reader(methods, method, at):
    if method not in methods:
        return
    header, body = methods[method]
    parameter = re.fullmatch(r'func\s+\w+\s*\(\s*(\w+)\s*(?::\s*int\s*)?\)\s*(?:->\s*String\s*)?:', header)
    if not parameter or not body:
        return
    indent, offset, line = body[0]
    read = READ.fullmatch(line)
    if not read or parameter[1] != read['index'] or at.get(offset + read.start('separator')) != '\n':
        return
    local = read['local']
    if local:
        if (len(body) < 2 or any(level != indent for level, _, _ in body[1:])
                or any(not PRINT.fullmatch(statement) for _, _, statement in body[1:-1])
                or not re.fullmatch(r'return\s+' + re.escape(local), body[-1][2])):
            return
    elif len(body) != 1:
        return
    url = at.get(offset + read.start('path'), '')
    if url.startswith('res://'):
        rel = url[6:]
        try:
            if rel == safe_relative(rel):
                return rel, offset
        except ValueError:
            pass


def record(candidates, trace, mounted, collector, read_table):
    calls = defaultdict(list)
    for item in candidates:
        if item['kind'] != 'godot_canvas_display_expression':
            continue
        context = item['context']
        attached = mounted.get(context['scene'], {}).get(context['node'])
        call = CALL.fullmatch(item['source'])
        if call and attached and attached.script == item['file']:
            calls[item['file'], call[1]].append((item, item['target']['start'] + call.start(1)))
    if not calls:
        return
    paths = defaultdict(list)
    for file, (literals, _) in trace.lexed.items():
        for offset, _, value in literals:
            if value.startswith('res://'):
                paths[value[6:]].append((file, offset))
    classes = {}
    for (file, method), uses in calls.items():
        # All calls to this getter must be accounted for by the proven draw sites.
        known = {(file, start) for _, start in uses}
        named = re.compile(r'\b' + re.escape(method) + r'\b')
        if (any(value == method for literals, _ in trace.lexed.values() for _, _, value in literals)
                or any((other, m.start()) not in known and not re.search(r'\bfunc[ \t]+$', code[max(0, m.start()-48):m.start()])
                       for other, (_, code) in trace.lexed.items() for m in named.finditer(code))):
            continue
        literals, code = trace.lexed[file]
        if re.search(r'\b(?:var|const|class_name|class|func)\s+(?:FileAccess|print|print_debug)\b', code):
            continue
        if file not in classes:
            classes[file] = _script_class(trace.lexed[file])[1]
        reader = _reader(classes[file], method, {start: value for start, _, value in literals})
        if not reader:
            continue
        rel, offset = reader
        if len(paths[rel]) != 1 or rel in collector.files:
            continue
        try:
            raw = read_table(rel)
            text = raw.decode('utf-8-sig')
            if not text.strip() or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)', text):
                continue
        except (ValueError, OSError):
            continue
        collector.files[rel] = raw
        collector.meta[rel] = {'encoding': 'utf-8', 'bom': 'efbbbf' if raw.startswith(b'\xef\xbb\xbf') else ''}
        for item, _ in uses:
            scene = item['context']['scene']
            proof = {'file': rel, 'sha256': hashlib.sha256(raw).hexdigest(),
                     'scene': scene, 'sceneHash': hashlib.sha256(collector.files[scene]).hexdigest(),
                     'scriptHash': item['sourceHash'], 'reader': method,
                     'line': trace.documents[file].count('\n', 0, offset) + 1,
                     'displaySite': item['context']['displaySite'],
                     'expression': {k: item['target'][k] for k in ('start', 'end')}}
            collector.meta[file].setdefault('godotCanvasLineSources', []).append(proof)
            item['context']['lineSource'] = proof


def verified_sources(work, manifest, helpers, requested):
    # Only an unchanged scene, script and original chapter can authorize a line overlay.
    found = {}
    for script, source in manifest['files'].items():
        for proof in source.get('godotCanvasLineSources', ()):
            name, scene = proof['file'], proof['scene']
            if name not in requested or name in found:
                continue
            digests = ((script, proof['scriptHash']), (scene, proof['sceneHash']), (name, proof['sha256']))
            if all(manifest['files'].get(file, {}).get('sha256') == digest and
                   helpers.digest_file(destination(work / 'baseline', file)) == digest for file, digest in digests):
                found[name] = destination(work / 'baseline', name), proof['sha256']
    return found
