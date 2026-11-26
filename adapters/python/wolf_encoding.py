"""Bind WolfTL's JSON display fields to native headers and check their code points."""
from pathlib import PurePosixPath

import rpgmaker as native

# This Windows build uses codecvt_utf8<wchar_t> with a 16-bit wchar_t in
# its JSON reader. It rejects supplementary scalars even in Unicode Data.
PINNED_BMP_CODEC = '9075f9d199800b9ea306196513b273a4925c17b471edb0e5e6db7883fb589b6f'

def header_evidence(path):
    # Each non-map magic follows a one-byte plain-file indicator. A project
    # companion has no magic of its own; WolfTL reads it using its dat's codec.
    suffix = path.suffix.lower()
    if suffix == '.project':
        with path.open('rb') as stream:
            return {'headerHex': stream.read(4).hex(), 'markerOffset': None, 'encoding': None}
    if suffix == '.mps':
        magic, marker = bytes(10) + b'WOLFM\0\0\0\0\0', 16
    elif path.name.lower() == 'game.dat':
        magic, marker = b'\0W\0\0OL\0FM\0', 9
    elif path.name.lower() == 'commonevent.dat':
        magic, marker = b'\0W\0\0OL\0FC\0', 6
    else:
        magic, marker = b'\0W\0\0OL\0FM\0', 6
    with path.open('rb') as stream:
        raw = stream.read(len(magic))
    unicode_magic = magic[:marker] + b'U' + magic[marker + 1:]
    encoding = 'cp932' if raw == magic else 'utf-8' if raw == unicode_magic else None
    return {'headerHex': raw.hex(), 'markerOffset': marker, 'encoding': encoding}


def registry(root, hashes, codec_sha, files):
    records = {rel: {**header_evidence(root / rel), 'sha256': sha, 'codecSha256': codec_sha}
               for rel, sha in hashes.items()}
    paths = {rel.casefold(): rel for rel in records}
    if len(paths) != len(records):
        raise ValueError('Ambiguous WOLF resource paths')
    for rel, record in records.items():
        path = PurePosixPath(rel)
        if path.suffix.lower() != '.project':
            continue
        dat = paths.get(str(path.with_suffix('.dat')).casefold())
        if dat is None:
            continue
        if 'db/' + PurePosixPath(dat).stem + '.json' not in files:
            continue
        # WolfTL validates both type counts, all field definitions and both EOFs
        # when exporting this database. The .project header alone proves no codec.
        record.update(encoding=records[dat]['encoding'], pairedFile=dat, pairSha256=hashes[dat])
        records[dat].update(pairedFile=rel, pairSha256=hashes[rel])
    return records


def physical_file(file):
    path = PurePosixPath(file)
    if file == 'Game.json':
        return 'Data/BasicData/Game.dat'
    if path.parts[0] == 'common':
        return 'Data/BasicData/CommonEvent.dat'
    if path.parts[0] == 'db':
        return str(PurePosixPath('Data/BasicData') / path.with_suffix('.dat').name)
    if path.parts[0] == 'mps':
        return str(PurePosixPath('Data', *path.parts[1:]).with_suffix('.mps'))
    raise ValueError('Unbound WOLF native document: ' + file)


def capability(file, records):
    rel = physical_file(file)
    record = records.get(rel)
    if not record or not record['encoding'] or (file.startswith('db/') and 'pairedFile' not in record):
        raise ValueError('WOLF resource encoding evidence is insufficient: ' + rel)
    return rel, record


def binding(unit, records):
    rel, record = capability(unit['file'], records)
    return {'file': unit['file'], 'targets': unit['targets'], 'physicalFile': rel,
            'resourceSha256': record['sha256'],
            **({'pairSha256': record['pairSha256']} if 'pairSha256' in record else {}),
            'codecSha256': record['codecSha256'], 'encoding': record['encoding']}


def pointer(target):
    return ''.join('/' + str(key).replace('~', '~0').replace('/', '~1') for key in target)


def location(doc, target, unit):
    context = unit['contexts'][0]
    if 'type_index' in context:
        return f"类型 {context['type_index']} · 记录 {context['record']} · 字段 {context['field']} {context['field_label']}"
    if target[0] == 'events':
        event = doc['events'][target[1]]
        page = event['pages'][target[3]]
        cmd = page['list'][target[5]]
        return f"事件 {event['id']} · 页 {page['id']} · 命令 {cmd.get('index', target[5])}（{cmd['code']}）"
    if target[0] == 'commands':
        cmd = doc['commands'][target[1]]
        return f"公共事件 {doc['id']} · 命令 {cmd.get('index', target[1])}（{cmd['code']}）"
    return str(target[-1])


def losses(value, encoding, codec_sha):
    limited_unicode = encoding == 'utf-8' and codec_sha == PINNED_BMP_CODEC
    try:
        if value.encode(encoding).decode(encoding) == value and not (limited_unicode and any(ord(c) > 0xffff for c in value)):
            return []
    except UnicodeError:
        pass
    result = []
    for offset, character in enumerate(value):
        try:
            restored = character.encode(encoding).decode(encoding)
        except UnicodeError:
            restored = None
        if limited_unicode and ord(character) > 0xffff:
            restored = None
        if restored != character:
            result.append({'offset': offset, 'character': character, 'codePoint': f'U+{ord(character):04X}',
                           **({'roundtrip': restored} if restored is not None else {})})
    return result


def editor_positions(translation, controls):
    positions, cursor = [], 0
    for match in native.TOKEN.finditer(translation):
        positions.extend(range(cursor, match.start()))
        positions.extend([match.start()] * len(controls[match[0]]))
        cursor = match.end()
    positions.extend(range(cursor, len(translation)))
    return positions
