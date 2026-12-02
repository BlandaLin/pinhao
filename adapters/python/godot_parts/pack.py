"""Read, verify, extract and embed Godot PCK payloads."""
from __future__ import annotations

import ast
import hashlib
import io
from pathlib import Path
import shutil
import struct

from rgss_archive import destination, safe_relative


MAGIC = b'GDPC'


def exact(stream, count):
    data = stream.read(count)
    if len(data) != count:
        raise ValueError('Truncated Godot PCK')
    return data


def integer(stream, size=4):
    return int.from_bytes(exact(stream, size), 'little')


def pack_start(stream):
    stream.seek(0, 2)
    size = stream.tell()
    stream.seek(0)
    if stream.read(4) == MAGIC:
        return 0
    if size >= 12:
        stream.seek(size - 12)
        length, magic = struct.unpack('<Q4s', stream.read(12))
        start = size - 12 - length
        if magic == MAGIC and start >= 0:
            stream.seek(start)
            if stream.read(4) == MAGIC:
                return start
    # Signed Windows exports keep their PCK in the PE section before the signature.
    stream.seek(0)
    if stream.read(2) == b'MZ' and size >= 64:
        stream.seek(60)
        pe = integer(stream)
        if pe <= size - 24:
            stream.seek(pe)
            if stream.read(4) == b'PE\0\0':
                stream.seek(pe + 6)
                count = integer(stream, 2)
                stream.seek(pe + 20)
                optional = integer(stream, 2)
                if count <= 96:
                    for index in range(count):
                        stream.seek(pe + 24 + optional + 40 * index)
                        section = exact(stream, 40)
                        if section[:8].rstrip(b'\0') == b'pck':
                            offset = struct.unpack_from('<I', section, 20)[0]
                            for shift in range(8):
                                stream.seek(offset + shift)
                                if stream.read(4) == MAGIC:
                                    return offset + shift
    return None


def pack_index(path, validate_path=safe_relative):
    """Read public PCK directory fields before invoking a recovery executable."""
    with Path(path).open('rb') as stream:
        size = Path(path).stat().st_size
        start = pack_start(stream)
        if start is None:
            raise ValueError('Godot PCK header was not found')
        stream.seek(start + 4)
        version, major, minor, patch = struct.unpack('<4I', exact(stream, 16))
        if version > 4 or major not in (2, 3, 4):
            raise ValueError('Unsupported Godot PCK format or engine version')
        flags, base = (integer(stream), integer(stream, 8)) if version >= 2 else (0, 0)
        if flags & 1:
            raise ValueError('Encrypted Godot directory requires its game-specific key recipe')
        if flags & 4:
            raise ValueError('Sparse Godot bundles require their base-pack recipe')
        if version >= 3 or version == 2 and flags & 2:
            base += start
        if version >= 3:
            directory = integer(stream, 8) + start
            if not start < directory < size:
                raise ValueError('Godot directory is outside its pack')
            stream.seek(directory)
        else:
            exact(stream, 64)
        count = integer(stream)
        if count > size // 36:
            raise ValueError('Invalid Godot PCK entry count')
        entries, removed, seen = [], [], set()
        for _ in range(count):
            length = integer(stream)
            if length == 0 or length > 65536:
                raise ValueError('Invalid Godot resource path')
            raw = exact(stream, length).rstrip(b'\0')
            name = raw.decode('utf-8')
            if name.startswith('res://'):
                name = name[6:]
            name = validate_path(name)
            if name.casefold() in seen:
                raise ValueError('Duplicate Godot resource path: ' + name)
            seen.add(name.casefold())
            offset_field = stream.tell() - start
            offset, length = struct.unpack('<QQ', exact(stream, 16))
            md5 = exact(stream, 16).hex()
            entry_flags = integer(stream) if version >= 2 else 0
            if entry_flags & ~2:
                raise ValueError('Encrypted or delta Godot resource requires a specific recipe: ' + name)
            if entry_flags & 2:
                removed.append(name)
                continue
            offset += base
            if offset < start or offset + length > size:
                raise ValueError('Godot resource is outside its pack: ' + name)
            entries.append({'file': name, 'offset': offset, 'bytes': length, 'md5': md5, 'offsetField': offset_field})
        files = {entry['file'].casefold() for entry in entries}
        if any(parent.as_posix().casefold() in files for entry in entries
               for parent in Path(entry['file']).parents if str(parent) != '.'):
            raise ValueError('Godot file/directory collision')
        return {'format': version, 'version': [major, minor, patch], 'offset': start, 'entries': entries,
                'removed': removed}


def embed_pack(runtime, pack, output):
    """Attach a standalone pack and update the executable's public PCK metadata."""
    index = pack_index(pack)
    if index['offset']:
        raise ValueError('Embedding requires a standalone PCK')
    with runtime.open('rb') as source:
        previous = pack_start(source)
        end = previous if previous is not None else runtime.stat().st_size
        source.seek(0)
        with output.open('xb') as target:
            remaining = end
            while remaining:
                data = exact(source, min(remaining, 1024 * 1024))
                target.write(data)
                remaining -= len(data)
            target.write(bytes(-end % 8))
            start = target.tell()
            with pack.open('rb') as resource:
                shutil.copyfileobj(resource, target, 1024 * 1024)
            size = target.tell() - start
            target.write(struct.pack('<Q4s', size, MAGIC))
    with output.open('r+b') as target:
        if index['format'] == 2:
            target.seek(start + 20)
            flags = integer(target)
            target.seek(start + 20)
            target.write(struct.pack('<I', flags | 2))
        elif index['format'] < 2:
            for entry in index['entries']:
                target.seek(start + entry['offsetField'])
                target.write(struct.pack('<Q', start + entry['offset']))
        target.seek(0)
        if target.read(2) != b'MZ':
            raise ValueError('Godot Windows output requires a PE runtime')
        target.seek(60)
        pe = integer(target)
        target.seek(pe)
        if exact(target, 4) != b'PE\0\0':
            raise ValueError('Invalid Godot Windows runtime')
        target.seek(pe + 6)
        sections = integer(target, 2)
        target.seek(pe + 20)
        optional_size = integer(target, 2)
        optional = pe + 24
        target.seek(optional)
        kind = integer(target, 2)
        # The original Authenticode signature no longer covers a modified resource pack.
        certificate = optional + (112 if kind == 0x20b else 96) + 8 * 4
        target.seek(certificate)
        target.write(bytes(8))
        for entry in range(sections):
            section = optional + optional_size + 40 * entry
            target.seek(section)
            if exact(target, 8).rstrip(b'\0') == b'pck':
                target.seek(section + 8)
                target.write(struct.pack('<I', 8))
                target.seek(section + 16)
                target.write(struct.pack('<II', size + 12, start))
                break
    return pack_index(output)


def unpack(path, output, helpers, *, names=None):
    index = pack_index(path, helpers.safe_member)
    requested = None if names is None else set(names)
    if requested is not None and requested - {entry['file'] for entry in index['entries']}:
        raise ValueError('Requested Godot member is missing')
    output.mkdir(parents=True)
    with path.open('rb') as stream:
        for entry in index['entries']:
            if requested is not None and entry['file'] not in requested:
                continue
            unpack_entry(stream, entry, destination(output, entry['file']))
    return index


def unpack_entry(stream, entry, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    stream.seek(entry['offset'])
    remaining, md5 = entry['bytes'], hashlib.md5()
    with target.open('xb') as dest:
        while remaining:
            data = exact(stream, min(remaining, 1024 * 1024))
            remaining -= len(data)
            md5.update(data)
            dest.write(data)
    if md5.hexdigest() != entry['md5']:
        raise ValueError('Godot resource checksum mismatch: ' + entry['file'])


def legacy_remaps(pack, index, source):
    """Godot 2 stores export aliases in StringArray project settings."""
    entry = next((entry for entry in index.get('entries', []) if entry['file'] == 'engine.cfb'), None)
    if pack and entry:
        with pack.open('rb') as stream:
            stream.seek(entry['offset'])
            raw = exact(stream, entry['bytes'])
        if hashlib.md5(raw).hexdigest() != entry['md5']:
            raise ValueError('Godot 2 configuration checksum mismatch')
    elif (source / 'engine.cfb').is_file():
        raw = (source / 'engine.cfb').read_bytes()
    else:
        text = (source / 'engine.cfg').read_text(encoding='utf-8-sig')
        section, values = '', {}
        for line in text.splitlines():
            if line.startswith('['):
                section = line.strip('[] ')
            if section == 'remap' and '=' in line:
                key, value = line.split('=', 1)
                parsed = ast.literal_eval(value.strip())
                if isinstance(parsed, list) and all(isinstance(item, str) for item in parsed):
                    values[key.strip()] = parsed
        return values
    stream = io.BytesIO(raw)
    if exact(stream, 4) != b'ECFG':
        raise ValueError('Invalid Godot 2 project settings')
    values = {}
    for _ in range(integer(stream)):
        key = exact(stream, integer(stream)).decode('utf-8')
        value = exact(stream, integer(stream))
        if not key.startswith('remap/'):
            continue
        array = io.BytesIO(value)
        if integer(array) != 25:
            raise ValueError('Godot 2 export remap requires a StringArray')
        items = []
        for _ in range(integer(array)):
            length = integer(array)
            items.append(exact(array, length).rstrip(b'\0').decode('utf-8'))
            exact(array, -length % 4)
        if len(items) % 2:
            raise ValueError('Godot 2 export remap has an unpaired path')
        values[key[6:]] = items
    return values


def is_managed(path):
    try:
        with path.open('rb') as stream:
            if exact(stream, 2) != b'MZ':
                return False
            stream.seek(60)
            pe = integer(stream)
            stream.seek(pe)
            if exact(stream, 4) != b'PE\0\0':
                return False
            stream.seek(pe + 24)
            kind = integer(stream, 2)
            if kind not in (0x10b, 0x20b):
                return False
            stream.seek(pe + 24 + (112 if kind == 0x20b else 96) + 14 * 8)
            return integer(stream) != 0 and integer(stream) != 0
    except (ValueError, OSError):
        return False


def packed_sha256(stream, entry, *, check_md5=False):
    stream.seek(entry['offset'])
    remaining, digest = entry['bytes'], hashlib.sha256()
    md5 = hashlib.md5() if check_md5 else None
    while remaining:
        data = exact(stream, min(remaining, 1024 * 1024))
        digest.update(data)
        if md5 is not None:
            md5.update(data)
        remaining -= len(data)
    if md5 is not None and md5.hexdigest() != entry['md5']:
        raise ValueError('Godot resource checksum mismatch: ' + entry['file'])
    return digest.hexdigest()


def verify_staged_pack(target, files, helpers):
    index = pack_index(target, helpers.safe_member)
    indexed = {row['file']: row for row in index['entries']}
    expected = {rel: helpers.digest_file(path) for rel, path in files}
    if index['removed'] or set(indexed) != set(expected):
        raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot packed file inventory differs')
    with target.open('rb') as stream:
        for rel, digest in expected.items():
            if packed_sha256(stream, indexed[rel], check_md5=True) != digest:
                raise helpers.WorkerError('GODOT_PACK_MISMATCH', 'Godot packed payload differs: ' + rel)
    return expected
