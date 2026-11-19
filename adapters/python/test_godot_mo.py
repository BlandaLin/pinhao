import gettext
import io
import struct
import unittest

import worker  # Set up the same toolkit import path as the desktop worker.
import godot_mo


HEADER = (b'Language: en\nContent-Type: text/plain; charset=UTF-8\n'
          b'Plural-Forms: nplurals=2; plural=(n != 1);\n')
MESSAGES = {b'': HEADER, b'BOARD': b'Board the ferry', b'COPY': b'Board the ferry',
            b'gate\x04OPEN': b'Unlatch the gate', b'water\x04OPEN': b'Open waters',
            b'harbor\x04BOAT\0BOATS': b'One boat\0Several boats'}


def hash_string(key):
    value = 0
    for byte in key.split(b'\0')[0]:
        value = (value << 4) + byte
        high = value & 0xf0000000
        if high:
            value ^= high >> 24
            value ^= high
    return value


def fixture(endian, *, hashed=True, messages=None):
    """Create a GNU catalog with non-adjacent tables and shared string storage."""
    items = sorted((messages if messages is not None else MESSAGES).items())
    count = len(items)
    pair = struct.Struct(endian + 'II')
    ids = 40
    hashes = ids + count * 8 + 4
    hash_size = 19 if hashed else 0
    translations = hashes + hash_size * 4 + 4
    raw = bytearray(translations + count * 8)
    struct.pack_into(endian + '7I', raw, 0, 0x950412de, 0, count, ids, translations, hash_size, hashes)
    offsets, slots = {}, [0] * hash_size
    for i, (key, value) in enumerate(items):
        for table, data in ((ids, key), (translations, value)):
            if data not in offsets:
                offsets[data] = len(raw)
                raw.extend(data + b'\0')
            pair.pack_into(raw, table + i * 8, len(data), offsets[data])
        if hashed:
            h = hash_string(key)
            slot = h % hash_size
            while slots[slot]:
                slot = (slot + 1 + h % (hash_size - 2)) % hash_size
            slots[slot] = i + 1
    if hashed:
        struct.pack_into(endian + str(hash_size) + 'I', raw, hashes, *slots)
    return bytes(raw + b'preserve this trailer')


class GodotMoTests(unittest.TestCase):
    def test_plural_identity_survives_a_locale_with_only_one_form(self):
        header = HEADER.replace(b'Language: en', b'X-Language: ja_JP').replace(
            b'nplurals=2; plural=(n != 1)', b'nplurals=1; plural=0')
        raw = fixture('<', messages={b'': header, b'harbor\x04BOAT\0BOATS': b'Ships'})
        locale, entries = godot_mo.catalog_entries(raw)
        slot, = entries['BOAT', 'harbor']
        self.assertEqual((locale, slot[:2]), ('ja_JP', ('msgstr[0]', 'Ships')))
        result = godot_mo.patch(raw, {slot[2:]: '船只'})
        reader = gettext.GNUTranslations(io.BytesIO(result))
        self.assertEqual([reader.npgettext('harbor', 'BOAT', 'BOATS', n) for n in (0, 1, 5)], ['船只'] * 3)

    def test_patch_preserves_other_descriptors_hashes_and_shared_strings(self):
        for endian in ('<', '>'):
            for hashed in (True, False):
                with self.subTest(endian=endian, hashed=hashed):
                    raw = fixture(endian, hashed=hashed)
                    locale, entries = godot_mo.catalog_entries(raw)
                    self.assertEqual(locale, 'en')
                    self.assertEqual(entries['OPEN', 'water'][0][1], 'Open waters')
                    self.assertEqual([s[:2] for s in entries['BOAT', 'harbor']],
                                     [('msgstr[0]', 'One boat'), ('msgstr[1]', 'Several boats')])
                    expected = {'Board the ferry': '请登上最后一班渡船。',
                                'Unlatch the gate': '打开港门', 'Several boats': '好几艘船在港口等候。\n要出发吗？'}
                    edits = {slot[2:]: expected[slot[1]] for name in [('BOARD', ''), ('OPEN', 'gate'), ('BOAT', 'harbor')]
                             for slot in entries[name] if slot[1] in expected}
                    result = godot_mo.patch(raw, edits)
                    self.assertEqual(godot_mo.catalog_entries(result)[0], 'en')
                    reader = gettext.GNUTranslations(io.BytesIO(result))
                    self.assertEqual(reader.gettext('BOARD'), expected['Board the ferry'])
                    self.assertEqual(reader.gettext('COPY'), 'Board the ferry')
                    self.assertEqual(reader.pgettext('gate', 'OPEN'), '打开港门')
                    self.assertEqual(reader.pgettext('water', 'OPEN'), 'Open waters')
                    self.assertEqual(reader.npgettext('harbor', 'BOAT', 'BOATS', 1), 'One boat')
                    self.assertEqual(reader.npgettext('harbor', 'BOAT', 'BOATS', 2), expected['Several boats'])
                    # Only the revised translation descriptors may differ in the whole original prefix.
                    originals, translations = struct.unpack_from(endian + 'II', raw, 12)
                    prefix = bytearray(result[:len(raw)])
                    for row, _ in edits:
                        index = translations + 8 * row
                        prefix[index:index + 8] = raw[index:index + 8]
                    self.assertEqual(bytes(prefix), raw)
                    self.assertLess(originals, translations)
                    self.assertEqual(godot_mo.patch(raw, {}), raw)
                    identical = {s[2:]: s[1] for rows in entries.values() for s in rows}
                    self.assertEqual(godot_mo.patch(raw, identical), raw)

    def test_immutable_identity_header_and_slot_shape(self):
        raw = fixture('<')
        _, entries = godot_mo.catalog_entries(raw)
        row = entries['OPEN', 'gate'][0][2]
        for location, value in (((0, 0), 'new header'), ((row, -1), ''), ((row, 1), ''), ((114, 0), ''),
                                ((row, 0), 'one\0two'), ((row, 0), b'bytes'), ((row, False), '')):
            with self.subTest(location=location, value=value), self.assertRaises(ValueError):
                godot_mo.patch(raw, {location: value})

    def test_reject_damaged_layouts_and_unsupported_encodings(self):
        raw = fixture('<')
        _, _, count, ids, translations, _, hashes = struct.unpack_from('<7I', raw)
        def changed(offset, *words):
            copy = bytearray(raw)
            struct.pack_into('<' + 'I' * len(words), copy, offset, *words)
            return bytes(copy)
        for data in (b'x', changed(4, 1), changed(8, 0xffffffff), changed(12, 0), changed(16, ids),
                     changed(hashes, count + 1), changed(translations, 0, translations),
                     changed(translations, 99999, 99999), changed(translations, 2, len(raw) - 3),
                     fixture('<', messages={b'NAME': b'No header'}),
                     fixture('<', messages={b'': HEADER.replace(b'UTF-8', b'iso-8859-1'), b'ID': b'Hello'}),
                     fixture('<', messages={b'': HEADER, b'Many\0More': b'Only one form'}),
                     fixture('<', messages={b'': HEADER, b'A': b'One\0Two'}),
                     fixture('<', messages={b'': HEADER, b'ID': b'\xff'})):
            with self.subTest(header=data[:28]), self.assertRaises(ValueError):
                godot_mo.catalog_entries(data)
