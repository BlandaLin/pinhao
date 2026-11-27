"""SFNT metadata and Unicode cmap checks without a rendering dependency."""
import io
from pathlib import Path
import struct


class Font:
    def __init__(self, path, *, face_offset=0):
        self.raw = path if isinstance(path, bytes) else None
        self.path = None if self.raw is not None else Path(path)
        self.tables = {}
        size = len(self.raw) if self.raw is not None else self.path.stat().st_size
        with (io.BytesIO(self.raw) if self.raw is not None else self.path.open('rb')) as stream:
            stream.seek(face_offset)
            head = stream.read(12)
            if len(head) != 12 or head[:4] not in (b'\0\1\0\0', b'OTTO', b'true'):
                raise ValueError('Choose a TTF or OTF font file')
            self.flavor = 'opentype-cff' if head[:4] == b'OTTO' else 'truetype'
            count = struct.unpack_from('>H', head, 4)[0]
            for _ in range(count):
                record = stream.read(16)
                if len(record) != 16:
                    raise ValueError('Truncated font table directory')
                tag, _, offset, length = struct.unpack('>4sIII', record)
                overlaps_directory = offset < face_offset + 12 + count * 16 and offset + length > face_offset
                if tag in self.tables or overlaps_directory or offset + length > size:
                    raise ValueError('Invalid font table bounds')
                self.tables[tag] = (offset, length)
        if not {b'name', b'cmap', b'maxp', b'head'} <= self.tables.keys() or not ({b'glyf', b'CFF ', b'CFF2'} & self.tables.keys()):
            raise ValueError('Choose a complete font with Unicode character and glyph tables')
        maxp, head = self.table(b'maxp'), self.table(b'head')
        if len(maxp) < 6 or len(head) < 54 or struct.unpack_from('>I', head, 12)[0] != 0x5F0F3CF5:
            raise ValueError('Invalid font glyph metadata')
        self.glyphs = struct.unpack_from('>H', maxp, 4)[0]
        self.cmaps = []
        cmap = self.table(b'cmap')
        if len(cmap) < 4:
            raise ValueError('Truncated Unicode character map')
        for index in range(struct.unpack_from('>H', cmap, 2)[0]):
            pos = 4 + index * 8
            if pos + 8 > len(cmap):
                raise ValueError('Truncated Unicode character map directory')
            platform, encoding, offset = struct.unpack_from('>HHI', cmap, pos)
            if not (platform == 0 or platform == 3 and encoding in (1, 10)):
                continue
            if offset + 4 > len(cmap):
                raise ValueError('Invalid Unicode character map offset')
            kind = struct.unpack_from('>H', cmap, offset)[0]
            if kind not in (4, 12):
                continue
            length_at = offset + (4 if kind == 12 else 2)
            if length_at + (4 if kind == 12 else 2) > len(cmap):
                raise ValueError('Truncated Unicode character map length')
            length = struct.unpack_from('>I' if kind == 12 else '>H', cmap, length_at)[0]
            if length < (16 if kind == 12 else 24) or offset + length > len(cmap):
                raise ValueError('Invalid Unicode character map length')
            subtable = cmap[offset:offset + length]
            if kind == 12 and 16 + struct.unpack_from('>I', subtable, 12)[0] * 12 > length:
                raise ValueError('Truncated Unicode character groups')
            if kind == 4 and 16 + struct.unpack_from('>H', subtable, 6)[0] // 2 * 8 > length:
                raise ValueError('Truncated Unicode character segments')
            self.cmaps.append((kind, subtable))
        if not self.glyphs or not self.cmaps:
            raise ValueError('Choose a font with a supported Unicode character map')

    @classmethod
    def from_bytes(cls, raw, *, face_offset=0):
        """Inspect a single-face replacement or archived slot, including its glyph index."""
        font = cls(raw, face_offset=face_offset)
        if font.flavor == 'truetype':
            loca_format = struct.unpack_from('>h', font.table(b'head'), 50)[0]
            if loca_format not in (0, 1) or not {b'loca', b'glyf'} <= font.tables.keys():
                raise ValueError('Invalid TrueType outline tables')
            loca = font.table(b'loca')
            if len(loca) != (font.glyphs + 1) * (4 if loca_format else 2):
                raise ValueError('Invalid TrueType glyph index length')
            offsets = [n if loca_format else 2 * n for n, in struct.iter_unpack('>I' if loca_format else '>H', loca)]
            lengths = [end - start for start, end in zip(offsets, offsets[1:])]
            if (offsets[-1] > font.tables[b'glyf'][1] or not any(lengths)
                    or any(length < 10 for length in lengths if length)):
                raise ValueError('Invalid TrueType glyph ranges')
        else:
            font._check_cff()
        return font

    def _check_cff(self):
        tag = b'CFF2' if b'CFF2' in self.tables else b'CFF '
        if tag not in self.tables:
            raise ValueError('Missing OpenType CFF outlines')
        raw = self.table(tag)
        version = 2 if tag == b'CFF2' else 1
        if len(raw) < 5 or raw[0] != version or not 3 + version <= raw[2] <= len(raw):
            raise ValueError('Invalid OpenType CFF header')

        def index(pos):
            width = 4 if version == 2 else 2
            if pos + width >= len(raw):
                raise ValueError('Missing CFF INDEX')
            count = int.from_bytes(raw[pos:pos + width], 'big')
            pos += width
            offset_size = raw[pos]
            base = pos + 1 + (count + 1) * offset_size
            if not count or not 1 <= offset_size <= 4 or base > len(raw):
                raise ValueError('Invalid CFF INDEX directory')
            offsets = [int.from_bytes(raw[i:i + offset_size], 'big')
                       for i in range(pos + 1, base, offset_size)]
            if offsets[0] != 1 or base + offsets[-1] - 1 > len(raw) or any(a > b for a, b in zip(offsets, offsets[1:])):
                raise ValueError('Invalid CFF INDEX offsets')
            return count, base, base + offsets[-1] - 1

        if version == 1:
            names, _, end = index(raw[2])
            dictionaries, start, end = index(end)
            if names != 1 or dictionaries != 1:
                raise ValueError('Expected a single OpenType CFF face')
        else:
            start = raw[2]
            end = start + int.from_bytes(raw[3:5], 'big')
            if end > len(raw):
                raise ValueError('Truncated CFF2 Top DICT')
        # CharStrings (operator 17) in the Top DICT is a byte offset, even in CID fonts.
        pos, operand = start, None
        while pos < end:
            token = raw[pos]
            pos += 1
            if 32 <= token <= 246:
                operand = token - 139
            elif 247 <= token <= 254 and pos < end:
                operand = ((token - 247) * 256 + raw[pos] + 108 if token <= 250
                           else -(token - 251) * 256 - raw[pos] - 108)
                pos += 1
            elif token in (28, 29):
                width = 2 if token == 28 else 4
                operand = int.from_bytes(raw[pos:pos + width], 'big', signed=True)
                pos += width
            elif token == 17 and operand is not None and end <= operand < len(raw):
                count, first, last = index(operand)
                if count == self.glyphs and first < last:
                    return
                break
            else:
                operand = None
                if token == 12:
                    pos += 1
                elif token == 30:
                    while pos < end:
                        byte = raw[pos]
                        pos += 1
                        if byte & 15 == 15 or byte >> 4 == 15:
                            break
        raise ValueError('Missing or invalid CFF CharStrings glyph index')

    def table(self, tag):
        offset, length = self.tables[tag]
        if self.raw is not None:
            return self.raw[offset:offset + length]
        with self.path.open('rb') as stream:
            stream.seek(offset)
            return stream.read(length)

    def family(self):
        raw = self.table(b'name')
        if len(raw) < 6:
            raise ValueError('Truncated font family table')
        _, count, strings = struct.unpack_from('>HHH', raw)
        candidates = []
        for index in range(count):
            start = 6 + index * 12
            if start + 12 > len(raw):
                raise ValueError('Truncated font name record')
            platform, _, language, ident, length, offset = struct.unpack_from('>HHHHHH', raw, start)
            if ident not in (1, 16) or strings + offset + length > len(raw):
                continue
            try:
                text = raw[strings + offset:strings + offset + length].decode('utf-16-be' if platform in (0, 3) else 'mac_roman')
            except UnicodeError:
                continue
            if text.strip():
                candidates.append(((ident == 16, language in (0, 1033), platform == 3), text))
        if not candidates:
            raise ValueError('Font family name was not found')
        return max(candidates)[1]

    def glyph_index(self, code):
        for kind, raw in self.cmaps:
            if kind == 12:
                count = struct.unpack_from('>I', raw, 12)[0]
                low, high = 0, count
                while low < high:
                    middle = (low + high) // 2
                    start, end, glyph = struct.unpack_from('>III', raw, 16 + middle * 12)
                    if code < start:
                        high = middle
                    elif code > end:
                        low = middle + 1
                    else:
                        index = glyph + code - start
                        if 0 < index < self.glyphs:
                            return index
                        break
            elif code <= 65535:
                count = struct.unpack_from('>H', raw, 6)[0] // 2
                for index in range(count):
                    end = struct.unpack_from('>H', raw, 14 + index * 2)[0]
                    start = struct.unpack_from('>H', raw, 16 + count * 2 + index * 2)[0]
                    if not start <= code <= end:
                        continue
                    delta = struct.unpack_from('>h', raw, 16 + count * 4 + index * 2)[0]
                    pos = 16 + count * 6 + index * 2
                    offset = struct.unpack_from('>H', raw, pos)[0]
                    if offset:
                        pos += offset + (code - start) * 2
                        if pos + 2 > len(raw):
                            return 0
                        glyph = struct.unpack_from('>H', raw, pos)[0]
                        glyph = (glyph + delta) & 65535 if glyph else 0
                    else:
                        glyph = (code + delta) & 65535
                    if 0 < glyph < self.glyphs:
                        return glyph
        return 0

    def contains(self, code):
        return self.glyph_index(code) != 0

    def coverage(self, texts):
        return self._coverage({ord(char) for text in texts for char in text})

    def coverage_code_points(self, codes):
        if not isinstance(codes, list) or any(type(code) is not int or not 0 <= code <= 0x10FFFF for code in codes):
            raise ValueError('Expected a list of Unicode code points')
        return self._coverage(set(codes))

    def _coverage(self, codes):
        required = sorted(code for code in codes if code >= 32 and not chr(code).isspace())
        missing = [code for code in required if not self.contains(code)]
        return {'status': 'passed' if not missing else 'missing_glyphs', 'required': len(required),
                'covered': len(required) - len(missing), 'missing': [f'U+{code:04X}' for code in missing],
                'missingPreview': ''.join(map(chr, missing[:80])), 'scope': 'selected_font_unicode_cmap',
                'runtimeFallbackVerified': False}

    def has_text_glyphs(self):
        # Symbol fonts can map many letter codepoints to the same pictogram.
        samples = ('AaEe', '游戏文字', '遊戲文字', 'あいうえ', '가나다라', 'АБВГ',
                   'αβγδ', 'ابجد', 'אבגד', 'कखगघ', 'กขคง')
        for sample in samples:
            indices = {self.glyph_index(ord(char)) for char in sample}
            if 0 not in indices and len(indices) >= 3:
                return True
        return False


def inspect_collection(raw):
    if len(raw) < 12 or raw[:4] != b'ttcf':
        raise ValueError('Missing TTC header')
    version, count = struct.unpack_from('>II', raw, 4)
    header_end = 12 + 4 * count + (12 if version == 0x20000 else 0)
    if version not in (0x10000, 0x20000) or not count or header_end > len(raw):
        raise ValueError('Invalid TTC face directory')
    seen = set()
    for offset, in struct.iter_unpack('>I', raw[12:12 + 4 * count]):
        if offset < header_end or offset in seen:
            raise ValueError('Invalid TTC face offset')
        seen.add(offset)
        face = Font.from_bytes(raw, face_offset=offset)
        face.family()
    return count
