"""Read RGSS v1/v3 members and rebuild a v3 archive from its original layout."""
from dataclasses import dataclass
import hashlib
import os
import re
import struct
from pathlib import Path, PurePosixPath


UINT32_MAX = 0xffffffff
BLOCK_SIZE = 65536  # Payload cipher keys advance once per four bytes.
DEVICE = re.compile(r'^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$', re.I)


def safe_relative(name):
    name = name.replace('\\', '/')
    parts = name.split('/')
    if not name or name.startswith('/') or any(p in ('', '.', '..') or ':' in p for p in parts):
        raise ValueError('Unsafe resource path: ' + name)
    if any(p.rstrip(' .') != p for p in parts):
        raise ValueError('Ambiguous resource path: ' + name)
    return PurePosixPath(name).as_posix()


def destination(root, name):
    path = root.joinpath(*safe_relative(name).split('/'))
    if not path.resolve().is_relative_to(root.resolve()):
        raise ValueError('Resource path escapes output')
    return path


def take(stream, count):
    if count < 0: raise ValueError('Negative archive size')
    data = stream.read(count)
    if len(data) != count: raise ValueError('Truncated archive')
    return data


def integer(stream):
    return struct.unpack('<I', take(stream, 4))[0]


def advance(key):
    return (key * 7 + 3) & 0xffffffff


@dataclass(frozen=True)
class V3Entry:
    slot: int
    name: str
    raw_name: bytes
    offset: int
    size: int
    key: int


def physical_order(entries):
    # Empty members at a shared boundary precede the nonempty payload.
    return sorted(entries, key=lambda entry: (entry.offset, bool(entry.size), entry.slot))


def read_v3(stream):
    length = os.fstat(stream.fileno()).st_size
    if length > UINT32_MAX:
        raise ValueError('RGSS3A exceeds 32-bit archive bounds')
    stream.seek(0)
    if take(stream, 8) != b'RGSSAD\0\x03':
        raise ValueError('Expected an original RGSS version 3 archive')
    seed = integer(stream)
    mask = (seed * 9 + 3) & UINT32_MAX
    mask_bytes = mask.to_bytes(4, 'little')
    entries, directories, names = [], {}, set()
    first_payload = length
    while True:
        slot = stream.tell()
        if slot + 4 > first_payload:
            raise ValueError('Missing RGSS3A table terminator or table overlaps payload')
        offset = integer(stream) ^ mask
        if offset == 0:
            break
        if slot + 16 > first_payload:
            raise ValueError('Truncated RGSS3A table record')
        size, key, count = (integer(stream) ^ mask for _ in range(3))
        first_payload = min(first_payload, offset)
        if count > 4 * 32767 or stream.tell() + count + 4 > first_payload:
            raise ValueError('Invalid RGSS3A name length or payload overlaps table')
        raw_name = bytes(c ^ mask_bytes[i % 4] for i, c in enumerate(take(stream, count)))
        name = safe_relative(raw_name.decode('utf-8'))
        if len(name.encode('utf-16-le')) > 65532:
            raise ValueError('RGSS3A member exceeds Windows path length')
        parts = name.split('/')
        parent = ''
        for part in parts:
            if (DEVICE.fullmatch(part.split('.')[0].rstrip(' ')) or len(part.encode('utf-16-le')) > 510
                    or any(ord(c) < 32 or c in '<>"|?*' for c in part)):
                raise ValueError('Unsafe Windows archive path: ' + name)
            path = parent + part
            folded = path.casefold()
            if folded in names or (folded in directories and directories[folded] != path):
                raise ValueError('Colliding archive path: ' + name)
            if path != name:
                directories[folded] = path
            parent = path + '/'
        if folded in directories:
            raise ValueError('File and directory collide: ' + name)
        names.add(folded)
        if offset + size > length:
            raise ValueError('Truncated or overflowing RGSS3A payload')
        entries.append(V3Entry(slot, name, raw_name, offset, size, key))
    table_end = stream.tell()
    end = table_end
    for entry in physical_order(entries):
        if entry.offset < end:
            raise ValueError('Overlapping RGSS3A payloads')
        end = entry.offset + entry.size
    return seed, entries, table_end, length


def blocks(stream, count):
    while count:
        block = take(stream, min(BLOCK_SIZE, count))
        yield block
        count -= len(block)


def crypt_blocks(stream, count, key):
    for block in blocks(stream, count):
        words = bytearray()
        for _ in range(0, len(block), 4):
            words.extend(key.to_bytes(4, 'little'))
            key = advance(key)
        value = int.from_bytes(block, 'little') ^ int.from_bytes(words[:len(block)], 'little')
        yield value.to_bytes(len(block), 'little')


def member_hash(stream, entry):
    stream.seek(entry.offset)
    digest = hashlib.sha256()
    for block in crypt_blocks(stream, entry.size, entry.key):
        digest.update(block)
    return digest.hexdigest()


def copy_span(reader, writer, offset, count):
    reader.seek(offset)
    for block in blocks(reader, count):
        writer.write(block)


def equal_span(reader, checked, offset, new_offset, count):
    reader.seek(offset)
    checked.seek(new_offset)
    for block in blocks(reader, count):
        if take(checked, len(block)) != block:
            raise ValueError('RGSS3A original ciphertext or padding differs on readback')


def repack_v3(original, output, files, incoming):
    """Only write the caller's private staging file. Return full plaintext inventory."""
    with original.open('rb') as reader:
        seed, entries, table_end, length = read_v3(reader)
        by_name = {entry.name: entry for entry in entries}
        if files.keys() != incoming.keys() or incoming.keys() - by_name.keys():
            raise ValueError('RGSS3A replacements must match existing member paths exactly')
        expected = {}
        changed = set()
        for entry in entries:
            digest = member_hash(reader, entry)
            row = {'path': entry.name, 'size': entry.size, 'sha256': digest}
            expected[entry.name] = incoming.get(entry.name, row)
            if expected[entry.name] != row:
                changed.add(entry.name)
        final_size = length + sum(expected[name]['size'] - by_name[name].size for name in changed)
        if final_size > UINT32_MAX:
            raise ValueError('RGSS3A rebuilt payload exceeds 32-bit bounds')
        mask = (seed * 9 + 3) & UINT32_MAX
        physical = physical_order(entries)
        ranges = {}
        with output.open('xb') as writer:
            cursor = 0
            for entry in physical:
                copy_span(reader, writer, cursor, entry.offset - cursor)
                pos, size = writer.tell(), expected[entry.name]['size']
                ranges[entry.name] = (pos, size)
                if entry.name in changed:
                    with files[entry.name].open('rb') as replacement:
                        for encrypted in crypt_blocks(replacement, size, entry.key):
                            writer.write(encrypted)
                else:
                    copy_span(reader, writer, entry.offset, entry.size)
                cursor = entry.offset + entry.size
            copy_span(reader, writer, cursor, length - cursor)
            for entry in entries:
                pos, size = ranges[entry.name]
                if (pos, size) != (entry.offset, entry.size):
                    writer.seek(entry.slot)
                    writer.write(struct.pack('<II', pos ^ mask, size ^ mask))

        with output.open('rb') as checked:
            seed2, actual, end2, length2 = read_v3(checked)
            if (seed2, end2, length2, len(actual)) != (seed, table_end, final_size, len(entries)):
                raise ValueError('RGSS3A layout differs on readback')
            for old, new in zip(entries, actual):
                if ((old.slot, old.raw_name, old.key) != (new.slot, new.raw_name, new.key)
                        or (new.offset, new.size) != ranges[old.name]
                        or member_hash(checked, new) != expected[old.name]['sha256']):
                    raise ValueError('RGSS3A member differs on readback: ' + old.name)
            # The first gap includes the rest of a 16-byte terminator if present.
            cursor = new_cursor = table_end
            for old in physical:
                pos, size = ranges[old.name]
                equal_span(reader, checked, cursor, new_cursor, old.offset - cursor)
                if old.name not in changed:
                    equal_span(reader, checked, old.offset, pos, old.size)
                cursor, new_cursor = old.offset + old.size, pos + size
            equal_span(reader, checked, cursor, new_cursor, length - cursor)
    return [expected[name] for name in sorted(expected)], sorted(changed)


def archive_entries(path):
    length = path.stat().st_size
    entries = []
    with path.open('rb') as stream:
        header = take(stream, 8)
        if header[:7] != b'RGSSAD\0' or header[7] not in (1, 3):
            raise ValueError('Only RGSSAD header version 1 or 3 is supported')
        version = header[7]
        if version == 3:
            _, records, _, _ = read_v3(stream)
            return version, [(e.name, e.offset, e.size, e.key) for e in records]
        else:
            key = 0xDEADCAFE
            while stream.tell() < length:
                count = integer(stream) ^ key
                key = advance(key)
                if count > length - stream.tell(): raise ValueError('Invalid archive name length')
                name = bytearray(take(stream, count))
                for i in range(count):
                    name[i] ^= key & 255
                    key = advance(key)
                size = integer(stream) ^ key
                key = advance(key)
                offset = stream.tell()
                entries.append((safe_relative(name.decode('utf-8')), offset, size, key))
                if size > length - offset: raise ValueError('Truncated archive payload')
                stream.seek(size, 1)
    seen = set()
    for name, offset, size, _ in entries:
        if name.casefold() in seen: raise ValueError('Duplicate archive path: ' + name)
        seen.add(name.casefold())
        if offset + size > length: raise ValueError('Truncated archive payload')
    return version, entries


def unpack(archive, output, all_resources=False):
    archive, output = Path(archive).resolve(), Path(output).resolve()
    if output.exists(): raise ValueError('Output already exists')
    if output.is_relative_to(archive.parent):
        raise ValueError('Unpack outside the original game directory')
    version, entries = archive_entries(archive)
    selected = [e for e in entries if all_resources or
                (e[0].split('/')[0].casefold() == 'data' and Path(e[0]).suffix.lower() in ('.rvdata2', '.rvdata', '.rxdata'))]
    if not selected: raise ValueError('No standard RPG Maker data found')
    # Validate all names before creating the output directory.
    for name, _, _, _ in selected: destination(output, name)
    output.mkdir(parents=True)
    with archive.open('rb') as stream:
        for name, offset, remaining, key in selected:
            path = destination(output, name)
            path.parent.mkdir(parents=True, exist_ok=True)
            stream.seek(offset)
            with path.open('xb') as dest:
                while remaining:
                    block = bytearray(take(stream, min(65536, remaining)))
                    for i in range(0, len(block), 4):
                        for j in range(min(4, len(block) - i)):
                            block[i + j] ^= (key >> (8 * j)) & 255
                        key = advance(key)
                    dest.write(block)
                    remaining -= len(block)
    return {'archive_version': version, 'files': len(selected), 'bytes': sum(e[2] for e in selected),
            'all_resources': all_resources, 'status': 'unpacked_not_runtime_tested'}
