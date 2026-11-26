"""SGB and Bakin resource containers, preserving the engine's two encoding layers.

Bakin container documentation: https://github.com/HNIdesu/BakinExtractor (MIT).
The SGBDAT layout is documented by Luigi Auriemma's sgbpack.bms.
"""
from __future__ import annotations

import hashlib
import io
from copy import copy
from pathlib import PurePosixPath
import struct
import zipfile
import zlib

KEY1 = bytes((0, 8, 7, 3, 5, 12, 11, 10, 9, 1, 2, 14, 4, 13, 6, 15))
KEY2 = bytes((2, 14, 4, 10, 6, 11, 3, 0, 9, 15, 7, 1, 13, 8, 12, 5))
ZIP_HEADER = b'PK\x03\x04\x14\x00\x00\x00'
RAW_SUFFIXES = ('.cg', '.cgh', '.dlp_d', '.exe', '.dll', '.dlp', '.webm')
MAX_MEMBER = 1024 * 1024 * 1024


def crypt(data, key, start=0, encode=False):
    result = bytearray(data)
    sign = 1 if encode else -1
    for index in range(16):
        offset = (index + start) % 16
        shift = sign * offset * key[offset]
        result[index::16] = data[index::16].translate(bytes((value + shift) % 256 for value in range(256)))
    return bytes(result)


def valid_name(name):
    name = name.replace('\\', '/')
    path = PurePosixPath(name)
    if not name or name.startswith('/') or any(part in ('', '.', '..') or ':' in part for part in path.parts):
        raise ValueError('Unsafe resource path: ' + name)
    return path.as_posix()


def zip_read(raw, encrypted=False, layout=None):
    entries, seen = [], set()
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        directories, order = {}, []
        for entry in archive.infolist():
            name = valid_name(entry.filename.rstrip('/'))
            if name.casefold() in seen:
                raise ValueError('Duplicate resource: ' + name)
            seen.add(name.casefold())
            if entry.file_size > MAX_MEMBER or entry.flag_bits & 1:
                raise ValueError('Unsupported resource size/encryption: ' + name)
            value = archive.read(entry)
            if entry.is_dir():
                directories[entry.filename] = (entry.filename, value, entry)
                order.append(entry.filename)
                continue
            order.append(name)
            if encrypted:
                key = KEY1 if name.lower().endswith(RAW_SUFFIXES) else KEY2
                value = crypt(value, key)
            entries.append((name, value, entry))
        if layout is not None:
            if directories:
                layout.update(zipDirectories=directories, zipOrder=order)
            if archive.comment:
                layout['zipComment'] = archive.comment
            if not ordinary_zip_records(raw, archive):
                layout['opaqueZipRecords'] = True
    return entries


def ordinary_zip_records(raw, archive):
    # zipfile can extract through padding, local-only extra fields and appended
    # records, but its writer drops them. Keep such archives readable and refuse
    # to rebuild them without a recipe for that layout.
    pos = 0
    for entry in sorted(archive.infolist(), key=lambda item: item.header_offset):
        if pos != entry.header_offset or raw[pos:pos + 4] != b'PK\x03\x04':
            return False
        name_size, extra_size = struct.unpack_from('<HH', raw, pos + 26)
        extra_start = pos + 30 + name_size
        if raw[extra_start:extra_start + extra_size] != entry.extra or entry.flag_bits & 8:
            return False
        pos = extra_start + extra_size + entry.compress_size
    end = len(raw) - 22 - len(archive.comment)
    if pos != archive.start_dir or end < 0 or raw[end:end + 4] != b'PK\x05\x06':
        return False
    central_size, central_start = struct.unpack_from('<II', raw, end + 12)
    return central_start == pos and pos + central_size == end


def zip_write(entries, encrypted=False, layout=None):
    layout = layout or {}
    if layout.get('opaqueZipRecords'):
        raise ValueError('Repacking unknown or noncanonical ZIP records requires a format recipe')
    if 'zipDirectories' in layout:
        members = {entry[0]: entry for entry in entries}
        members.update(layout['zipDirectories'])
        entries = []
        for name in layout['zipOrder']:
            if name in members:
                entries.append(members.pop(name))
        entries.extend(members.values())
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
        archive.comment = layout.get('zipComment', b'')
        for name, data, info in entries:
            valid_name(name)
            if encrypted and not name.endswith('/'):
                key = KEY1 if name.lower().endswith(RAW_SUFFIXES) else KEY2
                data = crypt(data, key, encode=True)
            # Reuse metadata and compression for the engine's original resource members.
            if info is None:
                info = zipfile.ZipInfo(name, (2000, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
            else:
                # writestr mutates CRC, offsets and flags on its ZipInfo.
                info = copy(info)
                info.filename = info.orig_filename
            archive.writestr(info, data)
    return output.getvalue()


def sgb_read(raw):
    if raw.startswith(b'YUKARPKG'):
        layout = {'kind': 'YUKARPKG', 'header': raw[:8]}
        return layout, zip_read(ZIP_HEADER + raw[8:], layout=layout)
    if not raw.startswith(b'SGBDAT') or len(raw) < 8 or raw[6:8] == b'\0\0':
        raise ValueError('Unsupported SGB container header')
    layout = {'kind': 'SGBDAT', 'header': raw[:8]}
    return layout, zip_read(ZIP_HEADER + crypt(raw[8:], KEY1, 8), True, layout)


def sgb_write(layout, entries):
    encoded = zip_write(entries, layout['kind'] == 'SGBDAT', layout)
    if layout['kind'] == 'SGBDAT':
        encoded = encoded[:8] + crypt(encoded[8:], KEY1, 8, True)
    return layout['header'] + encoded[8:]


class Cursor:
    def __init__(self, raw):
        self.raw, self.pos = raw, 0

    def take(self, size):
        if size < 0 or self.pos + size > len(self.raw):
            raise ValueError('Truncated Bakin container')
        result = self.raw[self.pos:self.pos + size]
        self.pos += size
        return result

    def number(self, fmt):
        return struct.unpack(fmt, self.take(struct.calcsize(fmt)))[0]

    def string(self, encrypted=False):
        length = self.number('<B')
        offset = self.pos
        value = self.take(length)
        return (crypt(value, KEY2, offset) if encrypted else value).decode('utf-8')


def bakin_header(modern, title):
    title = title.encode('utf-8')
    if len(title) > 255:
        raise ValueError('Bakin loading title exceeds native length')
    header = bytes((bool(title),)) if modern else b''
    if title or not modern:
        header += bytes((len(title),)) + title
    return header + struct.pack('<I', 0) + b'\x10' + hashlib.md5(struct.pack('<I', 2525)).digest()


def bakin_read(raw):
    cursor = Cursor(raw)
    if cursor.take(6) != b'BKNPAK':
        raise ValueError('Unsupported Bakin container header')
    version = cursor.number('>H')
    if version != 1:
        raise ValueError('Unsupported Bakin container version: ' + str(version))
    table = cursor.number('<Q') + cursor.pos
    modern = cursor.raw[cursor.pos] <= 1
    title = cursor.string() if not modern or cursor.number('<B') else ''
    verify = cursor.number('<I')
    digest = cursor.take(cursor.number('<B'))
    if not any(hashlib.md5(struct.pack('<I', (verify + salt) % (1 << 32))).digest() == digest for salt in (2525, 5252)):
        raise ValueError('Bakin container verification mismatch')
    layout = {'kind': 'BKNPAK', 'modern': modern, 'title': title}
    if raw[16:cursor.pos] != bakin_header(modern, title):
        layout['header'] = raw[16:cursor.pos]
    zip_length = cursor.number('<Q')
    zip_offset = cursor.pos
    payload = ZIP_HEADER + crypt(cursor.take(zip_length - 8), KEY1, zip_offset)
    zipped = zip_read(payload, True, layout)
    layout['zipped'] = [name for name, _, _ in zipped]
    if table < cursor.pos or table > len(raw) - 4:
        raise ValueError('Invalid Bakin resource table offset')
    if table > cursor.pos:
        layout['gap'] = raw[cursor.pos:table]
    cursor.pos = table
    count = cursor.number('<I')
    if count > 1000000:
        raise ValueError('Invalid Bakin resource count')
    headers, seen = [], {name.casefold() for name, _, _ in zipped}
    for _ in range(count):
        original_name = cursor.string(True)
        name = valid_name(original_name)
        if original_name != name:
            layout.setdefault('tableNames', {})[name] = original_name
        packed, original = cursor.number('<Q'), cursor.number('<Q')
        if name.casefold() in seen or original > MAX_MEMBER or packed > MAX_MEMBER:
            raise ValueError('Duplicate or oversized Bakin resource: ' + name)
        seen.add(name.casefold())
        headers.append((name, packed, original))
    resources = []
    for name, packed, original in headers:
        data = cursor.take(packed)
        if packed != original:
            decoder = zlib.decompressobj()
            data = decoder.decompress(data, original + 1)
            if not decoder.eof or decoder.unused_data or decoder.unconsumed_tail:
                raise ValueError('Invalid Bakin compressed resource: ' + name)
        if len(data) != original:
            raise ValueError('Bakin resource length mismatch: ' + name)
        resources.append((name, crypt(data, KEY2), None))
    if cursor.pos != len(raw):
        raise ValueError('Trailing Bakin container data requires a format recipe')
    return layout, zipped + resources


def bakin_write(layout, entries):
    zipped_names = set(layout['zipped'])
    zipped = [entry for entry in entries if entry[0] in zipped_names]
    resources = [entry for entry in entries if entry[0] not in zipped_names]
    output = bytearray(b'BKNPAK\0\1' + b'\0' * 8)
    output += layout.get('header') or bakin_header(layout['modern'], layout['title'])
    zip_data = zip_write(zipped, True, layout)
    output += struct.pack('<Q', len(zip_data))
    output += crypt(zip_data[8:], KEY1, len(output), True)
    output += layout.get('gap', b'')
    struct.pack_into('<Q', output, 8, len(output) - 16)
    output += struct.pack('<I', len(resources))
    payloads = []
    for name, data, _ in resources:
        encoded_name = layout.get('tableNames', {}).get(name, name).encode('utf-8')
        if len(encoded_name) > 255:
            raise ValueError('Bakin resource name exceeds native length')
        output += bytes((len(encoded_name),))
        output += crypt(encoded_name, KEY2, len(output), True)
        raw_data = crypt(data, KEY2, encode=True)
        compressed = zlib.compress(raw_data)
        payload = compressed if len(compressed) < len(raw_data) else raw_data
        output += struct.pack('<QQ', len(payload), len(raw_data))
        payloads.append(payload)
    return bytes(output) + b''.join(payloads)


def zip_metadata(info):
    if info is None:
        return None
    return (info.orig_filename, info.date_time, info.compress_type, info.flag_bits, info.extra, info.comment,
            info.create_system, info.create_version, info.extract_version, info.internal_attr, info.external_attr)


def verify_repack(layout, expected, actual_layout, actual):
    # Compare the readback to the original partitions and the ordered, approved
    # payloads. Excluded private members are the only omissions in expected.
    kept = {name for name, _, _ in expected}
    for key in ('kind', 'header', 'modern', 'title', 'gap', 'zipComment', 'opaqueZipRecords'):
        if layout.get(key) != actual_layout.get(key):
            raise ValueError('Repacked archive layout mismatch: ' + key)
    for key in ('zipOrder', 'zipped'):
        order = [name for name in layout.get(key, []) if name in kept or name.endswith('/')]
        if order != actual_layout.get(key, []):
            raise ValueError('Repacked archive member order or partition mismatch: ' + key)
    table_names = {name: value for name, value in layout.get('tableNames', {}).items() if name in kept}
    if table_names != actual_layout.get('tableNames', {}):
        raise ValueError('Repacked Bakin resource table name mismatch')
    directories = layout.get('zipDirectories', {})
    actual_dirs = actual_layout.get('zipDirectories', {})
    if directories.keys() != actual_dirs.keys() or len(expected) != len(actual):
        raise ValueError('Repacked archive member count mismatch')
    for before, after in zip(expected, actual):
        if before[:2] != after[:2] or zip_metadata(before[2]) != zip_metadata(after[2]):
            raise ValueError('Repacked archive member mismatch: ' + before[0])
    for name, before in directories.items():
        after = actual_dirs[name]
        if before[:2] != after[:2] or zip_metadata(before[2]) != zip_metadata(after[2]):
            raise ValueError('Repacked archive directory mismatch: ' + name)
