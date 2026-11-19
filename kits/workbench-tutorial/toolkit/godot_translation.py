"""Godot 4 format-6 RSRC translation resources with a single built-in object."""
import struct


def require(ok):
    if not ok:
        raise ValueError('Unsupported or damaged Godot binary translation resource')


class ResourceReader:
    def __init__(self, raw):
        require(isinstance(raw, (bytes, bytearray)))
        self.raw = bytes(raw)
        self.pos = 0

    def take(self, size):
        require(0 <= size <= len(self.raw) - self.pos)
        start = self.pos
        self.pos += size
        return self.raw[start:self.pos]

    def number(self, size=4):
        return int.from_bytes(self.take(size), 'little')

    def string(self):
        data = self.take(self.number())
        require(data.endswith(b'\0') and b'\0' not in data[:-1])
        return data[:-1].decode('utf-8')

    def read_type(self):
        require(self.take(4) == b'RSRC' and self.take(8) == bytes(8) and self.number() == 4)
        self.number()  # Minor version; the next word identifies the binary layout.
        require(self.number() == 6)
        return self.string()

    def header(self, expected):
        require(self.read_type() == expected and self.number(8) == 0 and self.number() == 3)
        self.take(8)  # Preserve the resource UID.
        require(self.take(44) == bytes(44))
        count = self.number()
        require(count <= 32)
        self.names = [self.string() for _ in range(count)]
        require(self.number() == 0 and self.number() == 1 and self.string().startswith('local://'))
        offset = self.number(8)
        require(offset == self.pos and self.string() == expected)

    def properties(self):
        count = self.number()
        require(count <= len(self.names))
        seen = set()
        for _ in range(count):
            index = self.number()
            require(index < len(self.names))
            name = self.names[index]
            require(name not in seen)
            seen.add(name)
            yield name, self.number()
        require(self.take(4) == b'RSRC' and self.pos == len(self.raw))


def resource_type(raw):
    """Read the resource class from its binary header, without loading an object."""
    return ResourceReader(raw).read_type()


def load_catalog(raw):
    kind = resource_type(raw)
    if kind == 'Translation':
        return Catalog(raw)
    if kind == 'OptimizedTranslation':
        from godot_optimized import Catalog as OptimizedCatalog
        return OptimizedCatalog(raw)
    raise ValueError('Unsupported Godot translation resource class')


class Catalog:
    def __init__(self, raw):
        reader = ResourceReader(raw)
        reader.header('Translation')
        self.raw = reader.raw
        self.locale = 'en'
        self.messages = {}
        self._values = {}
        found_messages = False
        for name, kind in reader.properties():
            if (name, kind) == ('messages', 26):  # Godot's VARIANT_DICTIONARY.
                found_messages = True
                count = reader.number()
                # Each pair has two type tags and two NUL-terminated, length-prefixed UTF-8 strings.
                require(count <= (len(self.raw) - reader.pos) // 18)
                for _ in range(count):
                    require(reader.number() in (5, 44))  # String or StringName.
                    key = reader.string()
                    require(key not in self.messages and reader.number() in (5, 44))
                    start = reader.pos
                    self.messages[key] = reader.string()
                    self._values[key] = (start, reader.pos)
            elif (name, kind) == ('locale', 5):
                self.locale = reader.string()
            elif (name, kind) == ('resource_name', 5):
                reader.string()
            elif (name, kind) == ('resource_local_to_scene', 2):
                require(reader.number() in (0, 1))
            else:
                require((name, kind) == ('script', 1))  # A NIL script only.
        require(found_messages)

    def cells(self):
        return self.messages.items()

    def lookup(self, key):
        return key if key in self.messages else None

    def patch(self, edits):
        if not edits:
            return self.raw
        spans = []
        for key, text in edits.items():
            require(key in self._values and isinstance(text, str) and '\0' not in text)
            encoded = text.encode('utf-8') + b'\0'
            start, end = self._values[key]
            spans.append((start, end, struct.pack('<I', len(encoded)) + encoded))
        chunks, pos = [], 0
        for start, end, value in sorted(spans):
            chunks.extend((self.raw[pos:start], value))
            pos = end
        chunks.append(self.raw[pos:])
        return b''.join(chunks)
