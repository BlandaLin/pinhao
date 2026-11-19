"""GNU MO revision 0.0 resources with UTF-8 Godot gettext messages."""
import re
import struct


LITTLE_ENDIAN_MAGIC = bytes.fromhex('de120495')
BIG_ENDIAN_MAGIC = bytes.fromhex('950412de')


def _catalog(raw):
    endian = {LITTLE_ENDIAN_MAGIC: '<', BIG_ENDIAN_MAGIC: '>'}.get(bytes(raw[:4]))
    if not endian or len(raw) < 28:
        raise ValueError('Invalid GNU MO header')
    revision, count, ids, translations, hash_size, hash_offset = struct.unpack_from(endian + '6I', raw, 4)
    if revision:
        raise ValueError(f'Unsupported GNU MO revision {revision >> 16}.{revision & 0xffff}')
    pair = struct.Struct(endian + 'II')
    tables = [(0, 28), (ids, ids + count * pair.size), (translations, translations + count * pair.size)]
    if hash_size:
        tables.append((hash_offset, hash_offset + hash_size * 4))
    tables.sort()
    if not count or tables[-1][1] > len(raw) or any(a[1] > b[0] for a, b in zip(tables, tables[1:])):
        raise ValueError('Invalid GNU MO descriptor or hash table bounds')
    if hash_size:
        has_empty = False
        for (index,) in struct.iter_unpack(endian + 'I', memoryview(raw)[hash_offset:hash_offset + hash_size * 4]):
            if index > count:
                raise ValueError('Invalid GNU MO hash table entry')
            has_empty |= index == 0
        if not has_empty:
            raise ValueError('Invalid GNU MO hash table without a vacant entry')

    def string_at(table, index):
        length, start = pair.unpack_from(raw, table + index * pair.size)
        end = start + length
        if end >= len(raw) or raw[end] != 0 or any(start < tail and head <= end for head, tail in tables):
            raise ValueError('Invalid GNU MO string descriptor or terminator')
        return bytes(raw[start:end]).decode('utf-8')

    entries, header = {}, None
    for row in range(count):
        original = string_at(ids, row)
        translated = string_at(translations, row)
        if not original:
            if header is not None or '\0' in translated:
                raise ValueError('Invalid GNU MO metadata entry')
            header = translated
            continue
        singular, separator, plural = original.partition('\0')
        context, _, key = singular.rpartition('\x04')
        if (not key or '\x04' in context or '\x04' in plural or '\0' in plural or
                (separator and not plural) or (key, context) in entries):
            raise ValueError('Invalid or duplicate GNU MO message identity')
        values = translated.split('\0')
        if not separator and len(values) != 1:
            raise ValueError('Invalid GNU MO singular translation')
        entries[key, context] = [(f'msgstr[{form}]' if separator else 'msgstr', value, row, form)
                                 for form, value in enumerate(values)]
    if header is None:
        raise ValueError('Missing GNU MO metadata entry')
    locales = re.findall(r'^(?:X-Language|Language):[ \t]*(\S+)[ \t]*\r?$', header, re.M)
    if not locales:
        raise ValueError('Missing GNU MO language header')
    charset = re.search(r'^Content-Type:[^\r\n]*?\bcharset\s*=\s*"?([^;"\s]+)', header, re.I | re.M)
    if charset and charset[1].lower() not in ('utf-8', 'utf8'):
        raise ValueError('Unsupported GNU MO charset: ' + charset[1])
    form_count = re.search(r'^Plural-Forms:\s*nplurals\s*=\s*(\d+)\s*;', header, re.M)
    for slots in entries.values():
        if slots[0][0] != 'msgstr' and (not form_count or len(slots) != int(form_count[1])):
            raise ValueError('GNU MO plural slots do not match the header')
    return locales[-1], entries, pair, translations


def catalog_entries(raw):
    """Return locale and (key, context) -> [(field, value, descriptor index, plural index)]."""
    locale, entries, _, _ = _catalog(raw)
    return locale, entries


def patch(raw, changes):
    """Write changes keyed by (descriptor index, plural index) against the same original MO."""
    _, entries, pair, translations = _catalog(raw)
    if not changes:
        return bytes(raw)
    by_row = {slots[0][2]: [slot[1] for slot in slots] for slots in entries.values()}
    touched = set()
    for location, value in changes.items():
        if not isinstance(location, tuple) or len(location) != 2 or any(type(i) is not int for i in location):
            raise ValueError('Invalid GNU MO translation location')
        row, form = location
        if row not in by_row or not 0 <= form < len(by_row[row]):
            raise ValueError('Unknown GNU MO translation location')
        if not isinstance(value, str) or '\0' in value:
            raise ValueError('GNU MO translation must be text without embedded NULs')
        if by_row[row][form] != value:
            by_row[row][form] = value
            touched.add(row)
    if not touched:
        return bytes(raw)
    # An original, a translation, or even a suffix can share the same storage.
    # Redirect only changed translation descriptors; the GNU hash indexes still address the same original IDs.
    result = bytearray(raw)
    for row in sorted(touched):
        value = '\0'.join(by_row[row]).encode('utf-8')
        start = (len(result) + 3) & ~3
        if start + len(value) + 1 > 2**32:
            raise ValueError('GNU MO translation exceeds 32-bit offsets')
        result.extend(bytes(start - len(result)))
        pair.pack_into(result, translations + pair.size * row, len(value), start)
        result.extend(value)
        result.append(0)
    return bytes(result)
