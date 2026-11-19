"""Godot 4 format-6 OptimizedTranslation. Keep the original hash table and resource identity."""
import struct


# SMAZ wire dictionary obtained from Godot 4.4.1 OptimizedTranslation.
# Copyright (c) 2006-2009, Salvatore Sanfilippo. All rights reserved.
# Redistribution and use in source and binary forms, with or without modification,
# are permitted provided that the following conditions are met:
# 1. Redistributions of source code must retain the above copyright notice, this
#    list of conditions and the following disclaimer.
# 2. Redistributions in binary form must reproduce the above copyright notice,
#    this list of conditions and the following disclaimer in the documentation
#    and/or other materials provided with the distribution.
# 3. Neither the name of Smaz nor the names of its contributors may be used to
#    endorse or promote products derived from this software without specific
#    prior written permission.
# THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
# ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
# WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
# IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT,
# INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING,
# BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
# DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY
# OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
# NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE,
# EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
SMAZ = (
    b" ", b"the", b"e", b"t", b"a", b"of", b"o", b"and", b"i", b"n", b"s",
    b"e ", b"r", b" th", b" t", b"in", b"he", b"th", b"h", b"he ", b"to", b"\r\n",
    b"l", b"s ", b"d", b" a", b"an", b"er", b"c", b" o", b"d ", b"on", b" of",
    b"re", b"of ", b"t ", b", ", b"is", b"u", b"at", b"   ", b"n ", b"or", b"which",
    b"f", b"m", b"as", b"it", b"that", b"\n", b"was", b"en", b"  ", b" w", b"es",
    b" an", b" i", b"\r", b"f ", b"g", b"p", b"nd", b" s", b"nd ", b"ed ", b"w",
    b"ed", b"http://", b"for", b"te", b"ing", b"y ", b"The", b" c", b"ti", b"r ", b"his",
    b"st", b" in", b"ar", b"nt", b",", b" to", b"y", b"ng", b" h", b"with", b"le",
    b"al", b"to ", b"b", b"ou", b"be", b"were", b" b", b"se", b"o ", b"ent", b"ha",
    b"ng ", b"their", b"\"", b"hi", b"from", b" f", b"in ", b"de", b"ion", b"me", b"v",
    b".", b"ve", b"all", b"re ", b"ri", b"ro", b"is ", b"co", b"f t", b"are", b"ea",
    b". ", b"her", b" m", b"er ", b" p", b"es ", b"by", b"they", b"di", b"ra", b"ic",
    b"not", b"s, ", b"d t", b"at ", b"ce", b"la", b"h ", b"ne", b"as ", b"tio", b"on ",
    b"n t", b"io", b"we", b" a ", b"om", b", a", b"s o", b"ur", b"li", b"ll", b"ch",
    b"had", b"this", b"e t", b"g ", b"e\r\n", b" wh", b"ere", b" co", b"e o", b"a ", b"us",
    b" d", b"ss", b"\n\r\n", b"\r\n\r", b"=\"", b" be", b" e", b"s a", b"ma", b"one", b"t t",
    b"or ", b"but", b"el", b"so", b"l ", b"e s", b"s,", b"no", b"ter", b" wa", b"iv",
    b"ho", b"e a", b" r", b"hat", b"s t", b"ns", b"ch ", b"wh", b"tr", b"ut", b"/",
    b"have", b"ly ", b"ta", b" ha", b" on", b"tha", b"-", b" l", b"ati", b"en ", b"pe",
    b" re", b"there", b"ass", b"si", b" fo", b"wa", b"ec", b"our", b"who", b"its", b"z",
    b"fo", b"rs", b">", b"ot", b"un", b"<", b"im", b"th ", b"nc", b"ate", b"><",
    b"ver", b"ad", b" we", b"ly", b"ee", b" n", b"id", b" cl", b"ac", b"il", b"</",
    b"rt", b" wi", b"div", b"e, ", b" it", b"whi", b" ma", b"ge", b"x", b"e c", b"men",
    b".com",
)


def decode_string(encoded, size):
    if len(encoded) == size:
        value = encoded
    else:
        value = bytearray()
        cursor = 0
        while cursor < len(encoded):
            code = encoded[cursor]
            cursor += 1
            if code < 254:
                value.extend(SMAZ[code])
            else:
                require(cursor < len(encoded))
                count = 1
                if code == 255:
                    count = 1 + encoded[cursor]
                    cursor += 1
                require(cursor + count <= len(encoded))
                value.extend(encoded[cursor:cursor + count])
                cursor += count
            require(len(value) <= size)
    require(len(value) == size and value.endswith(b'\0') and b'\0' not in value[:-1])
    return value[:-1].decode('utf-8')


def require(ok):
    if not ok:
        raise ValueError('Unsupported or damaged Godot OptimizedTranslation resource')


class Catalog:
    def __init__(self, raw):
        self.raw = raw
        pos = 0

        def take(size):
            nonlocal pos
            require(0 <= size <= len(raw) - pos)
            start, pos = pos, pos + size
            return raw[start:pos]

        def number(size=4):
            return int.from_bytes(take(size), 'little')

        def string():
            value = take(number())
            require(value.endswith(b'\0') and b'\0' not in value[:-1])
            return value[:-1].decode('utf-8')

        def integers():
            count = number()
            require(count <= (len(raw) - pos) // 4)
            return struct.unpack(f'<{count}I', take(count * 4))

        require(take(4) == b'RSRC' and take(8) == bytes(8) and number() == 4)
        number()  # Minor version; binary format version determines the layout.
        require(number() == 6 and string() == 'OptimizedTranslation' and number(8) == 0)
        require(number() == 3)
        take(8)  # Resource UID.
        require(take(44) == bytes(44))
        count = number()
        require(count <= 32)
        names = [string() for _ in range(count)]
        require(number() == 0 and number() == 1 and string().startswith('local://'))
        offset = number(8)
        require(offset == pos and string() == 'OptimizedTranslation')
        self.locale = 'en'
        seen = set()
        for _ in range(number()):
            idx, kind = number(), number()
            require(idx < len(names) and names[idx] not in seen)
            name = names[idx]
            seen.add(name)
            if (name, kind) == ('locale', 5):
                self.locale = string()
            elif (name, kind) == ('hash_table', 32):
                self.hashes = integers()
            elif (name, kind) == ('bucket_table', 32):
                self.bucket_start = pos + 4
                self.buckets = integers()
            elif (name, kind) == ('strings', 31):
                self.pool_start = pos
                length = number()
                self.pool = take(length)
                require(take(-length % 4) == bytes(-length % 4))
                self.pool_end = pos
            else:
                require((name, kind) == ('script', 1))  # NIL only.
        require(take(4) == b'RSRC' and pos == len(raw))
        require({'hash_table', 'bucket_table', 'strings'} <= seen and self.hashes)
        self.slots = {}
        ranges = []
        for bucket in self.hashes:
            if bucket == 0xffffffff:
                continue
            require(bucket + 2 <= len(self.buckets))
            count = self.buckets[bucket]
            end = bucket + 2 + 4 * count
            require(0 < count and end <= len(self.buckets))
            ranges.append((bucket, end))
            for slot in range(bucket + 2, end, 4):
                _, offset, stored, size = self.buckets[slot:slot + 4]
                require(slot not in self.slots and 0 < stored <= size <= stored * 8
                        and offset + stored <= len(self.pool))
                self.slots[slot] = (offset, stored, size)
        cursor = 0
        for start, end in sorted(ranges):
            require(start == cursor)
            cursor = end
        require(cursor == len(self.buckets))

    def lookup(self, key):
        def hash_key(seed):
            value = seed or 0x1000193
            for char in key.encode('utf-8'):
                value = (value * 0x1000193 ^ (char if char < 128 else char - 256)) & 0xffffffff
            return value

        bucket = self.hashes[hash_key(0) % len(self.hashes)]
        if bucket != 0xffffffff:
            hashed = hash_key(self.buckets[bucket + 1])
            for slot in range(bucket + 2, bucket + 2 + self.buckets[bucket] * 4, 4):
                if self.buckets[slot] == hashed:
                    return slot
        return None

    def patch(self, edits):
        if not edits:
            return self.raw
        raw, pool = bytearray(self.raw), bytearray(self.pool)
        for slot, text in sorted(edits.items()):
            require(slot in self.slots and isinstance(text, str) and '\0' not in text)
            data = text.encode('utf-8') + b'\0'
            # Equal stored and plain lengths select Godot's native uncompressed UTF-8 representation.
            struct.pack_into('<III', raw, self.bucket_start + (slot + 1) * 4, len(pool), len(data), len(data))
            pool.extend(data)
        raw[self.pool_start:self.pool_end] = struct.pack('<I', len(pool)) + pool + bytes(-len(pool) % 4)
        return bytes(raw)
