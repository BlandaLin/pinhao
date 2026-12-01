"""Bind WolfTL's JSON display fields to native headers and check their code points."""
from pathlib import PurePosixPath

import rpgmaker as native

# This Windows build uses codecvt_utf8<wchar_t> with a 16-bit wchar_t in
# its JSON reader. It rejects supplementary scalars even in Unicode Data.
PINNED_BMP_CODEC = '9075f9d199800b9ea306196513b273a4925c17b471edb0e5e6db7883fb589b6f'
OFFICIAL_WOLFTL_062_CODEC = 'a66ffcdb8efa6340b6003cb0afe0cb2bcf3aba5c14499d0b67f8fb868bcfc276'
PINNED_BMP_CODECS = frozenset({PINNED_BMP_CODEC, OFFICIAL_WOLFTL_062_CODEC})

LEGACY_GAME_DAT = 'Data/BasicData/Game.dat'
GAME_DAT_MAGIC = b'\0W\0\0OL\0FM\0'
# The old XOR format has no integrity check, including on unused header bytes.
# Only the Game.dat member verified in the WOLF 2.00 reference sample can bind.
LEGACY_GAME_SOURCE_SHA = 'c03bc165aad6ad134ced78e2bc71a296c58f8afdfa45c5cc88fc408a68d23eb7'
LEGACY_GAME_HEADER = bytes.fromhex('564a4d000058c433e961')


def _legacy_game_xor(payload, header):
    result = bytearray(payload)
    for seed_index, step in ((0, 1), (8, 2), (6, 5)):
        state = header[seed_index]
        for index in range(0, len(result), step):
            state = (state * 214013 + 2531011) & 0xffffffff
            result[index] ^= ((state >> 16) & 0x7fff) >> 12
    return bytes(result)


def _legacy_game_layout(payload):
    # WolfTL 0.6.2 GameDat.hpp. All lengths are little-endian uint32.
    cursor = 0

    def take(size, field):
        nonlocal cursor
        end = cursor + size
        if end > len(payload):
            raise ValueError('WOLF legacy Game.dat has an invalid field length: ' + field)
        value, cursor = payload[cursor:end], end
        return value

    def integer(field):
        return int.from_bytes(take(4, field), 'little')

    def array(field):
        return take(integer(field), field)

    def string(field):
        raw = array(field)
        if not raw.endswith(b'\0') or b'\0' in raw[:-1]:
            raise ValueError('WOLF legacy Game.dat has an invalid NUL terminator: ' + field)
        try:
            encoded = raw[:-1]
            value = encoded.decode('cp932')
            if value.encode('cp932') == encoded:
                return value
        except UnicodeError:
            pass
        raise ValueError('WOLF legacy Game.dat string cannot round-trip in CP932: ' + field)

    settings = array('settings')
    count = integer('string count')
    if count not in (9, 13, 14):
        raise ValueError('WOLF legacy Game.dat has an invalid string count')
    title = string('Title')
    if string('internal marker') != '0000-0000':
        raise ValueError('WOLF legacy Game.dat has an invalid internal marker')
    key = array('key')
    font = string('MainFont')
    subfonts = [string('SubFonts') for _ in range(3)]
    graphic = string('default player graphic')
    projection = {'Title': title, 'TitlePlus': string('TitlePlus'), 'MainFont': font, 'SubFonts': subfonts}
    hidden = []
    if count >= 13:
        hidden.extend((string('road image'), string('gauge image')))
        projection.update(StartUpMsg=string('StartUpMsg'), TitleMsg=string('TitleMsg'))
    if count == 14:
        hidden.append(string('extra string'))

    file_size = integer('file size')
    unknown_size = integer('internal size')
    words = take(integer('word count') * 2, 'word data')
    offset1, offset2 = integer('first offset'), integer('second offset')
    tail_start = cursor + len(GAME_DAT_MAGIC)
    if file_size != len(payload) + len(GAME_DAT_MAGIC) - 1 or not tail_start <= offset1 <= offset2 <= file_size:
        raise ValueError('WOLF legacy Game.dat has inconsistent internal offsets')
    protected = (settings, count, title, key, subfonts, graphic, hidden, unknown_size, words,
                 offset1 - tail_start, offset2 - tail_start, payload[cursor:])
    return projection, protected


def _legacy_game_record(codec_sha=PINNED_BMP_CODEC):
    return {'headerHex': LEGACY_GAME_HEADER.hex(), 'markerOffset': 9, 'encoding': 'cp932',
            'sha256': LEGACY_GAME_SOURCE_SHA, 'codecSha256': codec_sha, 'legacyGameDat': True}


def _legacy_game_source(path):
    raw = path.read_bytes()
    header = raw[:len(GAME_DAT_MAGIC)]
    if (path.parts[-3:] != PurePosixPath(LEGACY_GAME_DAT).parts or header != LEGACY_GAME_HEADER
            or native.sha(raw) != LEGACY_GAME_SOURCE_SHA):
        raise ValueError('WOLF legacy Game.dat source does not match the verified original')
    return _legacy_game_layout(_legacy_game_xor(raw[len(header):], header))


def _verify_legacy_game_candidate(payload, record, game_document, source_path):
    codec_sha = record.get('codecSha256') if isinstance(record, dict) else None
    if codec_sha not in PINNED_BMP_CODECS or record != _legacy_game_record(codec_sha):
        raise ValueError('WOLF legacy Game.dat evidence does not match the verified original or WolfTL codec')
    _, original_protected = _legacy_game_source(source_path)
    projection, protected = _legacy_game_layout(payload)
    if protected != original_protected:
        raise ValueError('WOLF legacy Game.dat writer changed protected fields or offsets')
    if projection != game_document:
        raise ValueError('WOLF legacy Game.dat does not match the WolfTL projection')


def reseal_legacy_game_dat(path, record, game_document, source_path):
    raw = path.read_bytes()
    if not raw.startswith(GAME_DAT_MAGIC):
        raise ValueError('WOLF legacy Game.dat writer did not produce the expected plaintext header')
    payload = raw[len(GAME_DAT_MAGIC):]
    _verify_legacy_game_candidate(payload, record, game_document, source_path)
    path.write_bytes(LEGACY_GAME_HEADER + _legacy_game_xor(payload, LEGACY_GAME_HEADER))


def verify_legacy_game_dat(path, record, game_document, source_path):
    raw = path.read_bytes()
    if not raw.startswith(LEGACY_GAME_HEADER):
        raise ValueError('WOLF legacy Game.dat output does not match the verified original header')
    payload = _legacy_game_xor(raw[len(LEGACY_GAME_HEADER):], LEGACY_GAME_HEADER)
    _verify_legacy_game_candidate(payload, record, game_document, source_path)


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
        magic, marker = GAME_DAT_MAGIC, 9
    elif path.name.lower() == 'commonevent.dat':
        magic, marker = b'\0W\0\0OL\0FC\0', 6
    else:
        magic, marker = b'\0W\0\0OL\0FM\0', 6
    with path.open('rb') as stream:
        raw = stream.read(len(magic))
    unicode_magic = magic[:marker] + b'U' + magic[marker + 1:]
    encoding = 'cp932' if raw == magic else 'utf-8' if raw == unicode_magic else None
    return {'headerHex': raw.hex(), 'markerOffset': marker, 'encoding': encoding}


def registry(root, hashes, codec_sha, files, game_document=None):
    records = {rel: {**header_evidence(root / rel), 'sha256': sha, 'codecSha256': codec_sha}
               for rel, sha in hashes.items()}
    paths = {rel.casefold(): rel for rel in records}
    if len(paths) != len(records):
        raise ValueError('Ambiguous WOLF resource paths')
    game = records.get(LEGACY_GAME_DAT)
    if game and game['headerHex'] == LEGACY_GAME_HEADER.hex() and (
            game['sha256'] == LEGACY_GAME_SOURCE_SHA and codec_sha in PINNED_BMP_CODECS):
        projection, _ = _legacy_game_source(root / LEGACY_GAME_DAT)
        if 'Game.json' not in files or projection != game_document:
            raise ValueError('WOLF legacy Game.dat does not match the WolfTL projection')
        records[LEGACY_GAME_DAT] = _legacy_game_record(codec_sha)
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
    limited_unicode = encoding == 'utf-8' and codec_sha in PINNED_BMP_CODECS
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
