"""Read Marshal without loading Ruby classes; edit only string byte spans."""
from collections import Counter
import codecs
from dataclasses import dataclass, field
import re


# In RGSS3's Ruby 1.9.2, SJIS still denotes standard Shift_JIS.
WINDOWS_31J_ALIASES = {'windows-31j', 'cswindows31j', 'pck', 'cp-932'}
# Canonical Python names for Ruby text encodings. Python also registers transforms
# such as unicode_escape, which can round-trip text but produce non-Ruby wire bytes.
WRITABLE_TEXT_CODECS = {
    'ascii', 'utf-8', 'cp932', 'shift_jis', 'euc_jp', 'gb2312', 'gbk', 'gb18030',
    'big5', 'big5hkscs', 'cp950', 'euc_kr', 'cp949', 'koi8-r', 'koi8-u',
    *(f'cp{page}' for page in range(1250, 1259)),
    *(f'iso8859-{page}' for page in (*range(1, 12), 13, 14, 15, 16)),
}


@dataclass(eq=False)
class RString:
    raw: bytes
    start: int
    end: int
    index: int
    ivars: dict = field(default_factory=dict)

    def _encoding(self):
        if 'encoding' not in self.ivars:
            flag = self.ivars.get('E', True)
            if type(flag) is not bool:
                raise ValueError(f'Invalid Marshal encoding flag on string #{self.index}')
            label = 'UTF-8' if flag else 'US-ASCII'
        else:
            label = self.ivars['encoding']
            if isinstance(label, RString):
                label = label.raw.decode('ascii')
            if ('E' in self.ivars or not isinstance(label, str)
                    or not re.fullmatch(r'[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)*', label)):
                raise ValueError(f'Invalid Marshal encoding label on string #{self.index}')
        name = label.lower().replace('_', '-')
        try:
            codec = codecs.lookup('cp932' if name in WINDOWS_31J_ALIASES else label).name
        except LookupError as error:
            raise ValueError(f'Unsupported Marshal encoding {label!r} on string #{self.index}') from error
        return label, codec

    def text(self):
        _, codec = self._encoding()
        return self.raw.decode(codec)

    def encode_text(self, text):
        label, codec = self._encoding()
        if text == self.raw.decode(codec):
            return self.raw  # Some CP932 characters have multiple byte representations.
        if codec not in WRITABLE_TEXT_CODECS:
            raise ValueError(f'Marshal encoding {label!r} on string #{self.index} is read-only. '
                             'Keep the original text or use a verified adapter for this encoding.')
        try:
            encoded = text.encode(codec)
        except UnicodeEncodeError as error:
            index = error.start
        else:
            decoded = encoded.decode(codec)
            if decoded == text:
                return encoded
            # CP932 can encode U+301C yet decode the same bytes as U+FF5E.
            index = next((i for i, (a, b) in enumerate(zip(text, decoded)) if a != b),
                         min(len(text), len(decoded)))
        char = f'U+{ord(text[index]):04X} ' if index < len(text) else ''
        raise ValueError(f'Marshal string #{self.index}: {char}is not representable losslessly '
                         f'in {label}. Choose text that reads back unchanged in {label}.')


@dataclass(eq=False)
class RObject:
    name: str
    attrs: dict = field(default_factory=dict)
    data: object = None


def long_bytes(n):
    if n == 0:
        return b'\0'
    if 0 < n < 123:
        return bytes([n + 5])
    if -124 < n < 0:
        return bytes([(n - 5) & 255])
    for size in range(1, 5):
        if 0 <= n < 1 << (8 * size):
            return bytes([size]) + n.to_bytes(size, 'little')
        if -(1 << (8 * size)) <= n < 0:
            return bytes([256 - size]) + (n & ((1 << (8 * size)) - 1)).to_bytes(size, 'little')
    raise ValueError('Marshal integer out of range')


class Reader:
    def __init__(self, raw):
        self.raw, self.pos, self.objects, self.symbols, self.strings = raw, 2, [], [], []
        self.object_links = Counter()
        self._hash_defaults = {}
        if raw[:2] != b'\x04\x08':
            raise ValueError('Not Marshal 4.8')
        self.root = self.read()
        if self.pos != len(raw):
            raise ValueError('Trailing Marshal bytes')

    def take(self, n):
        if n < 0 or self.pos + n > len(self.raw):
            raise ValueError('Invalid Marshal size')
        value = self.raw[self.pos:self.pos + n]
        self.pos += n
        return value

    def long(self):
        c = int.from_bytes(self.take(1), 'little', signed=True)
        if c == 0:
            return 0
        if c > 4:
            return c - 5
        if c < -4:
            return c + 5
        value = int.from_bytes(self.take(abs(c)), 'little')
        return value if c > 0 else value - (1 << (8 * -c))

    def register(self, value):
        self.objects.append(value)
        return value

    def link(self, table):
        index = self.long()
        if not 0 <= index < len(table):
            raise ValueError('Invalid Marshal link')
        if table is self.objects:
            self.object_links[index] += 1
        return table[index]

    def pairs(self, target):
        count = self.long()
        if count < 0:
            raise ValueError('Invalid Marshal pair count')
        for _ in range(count):
            key = self.read()
            target[key] = self.read()

    def read(self):
        tag = self.take(1)
        if tag == b'0': return None
        if tag == b'T': return True
        if tag == b'F': return False
        if tag == b'i': return self.long()
        if tag == b':':
            value = self.take(self.long()).decode('utf-8')
            self.symbols.append(value)
            return value
        if tag == b';': return self.link(self.symbols)
        if tag == b'@': return self.link(self.objects)
        if tag == b'"':
            start = self.pos
            value = RString(self.take(self.long()), start, self.pos, len(self.objects))
            self.register(value)
            self.strings.append(value)
            return value
        if tag == b'I':
            value, attrs = self.read(), {}
            self.pairs(attrs)
            if isinstance(value, RString): value.ivars.update(attrs)
            elif isinstance(value, RObject): value.attrs.update(attrs)
            else: raise ValueError('Unsupported Marshal instance variables')
            return value
        if tag == b'[':
            result = self.register([])
            count = self.long()
            if count < 0: raise ValueError('Invalid Marshal array size')
            for _ in range(count): result.append(self.read())
            return result
        if tag in (b'{', b'}'):
            result = self.register({})
            self.pairs(result)
            if tag == b'}':
                self._hash_defaults[id(result)] = self.read()
            return result
        if tag == b'o':
            value = self.register(RObject(self.read()))
            self.pairs(value.attrs)
            return value
        if tag in (b'u', b'U', b'd'):
            value = self.register(RObject(self.read()))
            value.data = self.take(self.long()) if tag == b'u' else self.read()
            return value
        if tag in (b'f', b'l', b'/', b'c', b'm', b'M'):
            if tag == b'l':
                value = RObject('bignum', data=(self.take(1), self.take(self.long() * 2)))
            else:
                value = RObject(tag.decode(), data=self.take(self.long()))
                if tag == b'/': self.take(1)
            return self.register(value)
        if tag in (b'e', b'C'):
            self.read()
            return self.read()
        raise ValueError('Unsupported Marshal tag %r at %d' % (tag, self.pos - 1))

    def shared_container_strings(self):
        """Find strings reachable through a linked container, including implicit owners."""
        # A direct string link aliases its metadata too; callers count the string itself separately.
        linked = (self.objects[index] for index in self.object_links)
        pending = [value.ivars if isinstance(value, RString) else value for value in linked]
        seen, strings = set(), set()
        while pending:
            value = pending.pop()
            if id(value) in seen:
                continue
            seen.add(id(value))
            if isinstance(value, RString):
                strings.add(value.index)
                pending.append(value.ivars)
            elif isinstance(value, RObject):
                pending.extend((value.attrs, value.data))
            elif isinstance(value, list):
                pending.extend(value)
            elif isinstance(value, dict):
                pending.extend(value.keys())
                pending.extend(value.values())
                if id(value) in self._hash_defaults:
                    pending.append(self._hash_defaults[id(value)])
        return strings

    def _string(self, index):
        if type(index) is not int or not 0 <= index < len(self.objects):
            raise ValueError('Unknown Marshal string target')
        value = self.objects[index]
        if not isinstance(value, RString):
            raise ValueError('Unknown Marshal string target')
        return value

    def patch(self, replacements):
        encoded = {index: self._string(index).encode_text(text) for index, text in replacements.items()}
        return self.patch_raw(encoded)

    def patch_raw(self, replacements):
        """Patch length-prefixed bytes and verify the graph against those same bytes."""
        spans = []
        for index, payload in replacements.items():
            value = self._string(index)
            if payload != value.raw:
                spans.append((value.start, value.end, long_bytes(len(payload)) + payload))
        if not spans:
            return self.raw
        output, pos = [], 0
        for start, end, replacement in sorted(spans):
            output.extend((self.raw[pos:start], replacement))
            pos = end
        output.append(self.raw[pos:])
        raw = b''.join(output)
        if structure(Reader(raw).root) != structure(self.root, replacements):
            raise ValueError('Marshal graph changed beyond the selected strings')
        return raw


def structure(value, replacements=None, seen=None):
    seen = {} if seen is None else seen
    replacements = {} if replacements is None else replacements
    if isinstance(value, (RString, RObject, list, dict)):
        identity = id(value)
        if identity in seen: return ('ref', seen[identity])
        seen[identity] = len(seen)
    if isinstance(value, RString):
        return ('string', replacements.get(value.index, value.raw), structure(value.ivars, replacements, seen))
    if isinstance(value, RObject):
        return ('object', value.name, structure(value.attrs, replacements, seen), structure(value.data, replacements, seen))
    if isinstance(value, list): return ('array', tuple(structure(x, replacements, seen) for x in value))
    if isinstance(value, dict): return ('hash', tuple((structure(k, replacements, seen), structure(v, replacements, seen)) for k, v in value.items()))
    return value
