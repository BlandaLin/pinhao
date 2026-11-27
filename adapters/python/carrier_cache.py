"""Independent, verified copies of deterministically encoded carriers."""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time


SCHEMA = 'pinhao-carrier-v1'
KEY_FILE = re.compile(r'[0-9a-f]{64}\.carrier\Z')
MAX_ENTRIES = 2048
MAX_BYTES = 512 * 1024 * 1024
MAX_HEADER = 16 * 1024 * 1024
CHUNK = 1024 * 1024


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('ascii')


def _digest(value):
    return hashlib.sha256(_json(value)).hexdigest()


def _regular(path, *, file=True):
    info = path.lstat()
    kind = stat.S_ISREG if file else stat.S_ISDIR
    if not kind(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError('Carrier cache requires ordinary files and directories')
    if file and info.st_nlink != 1:
        raise ValueError('Carrier cache requires independent files')
    return info


def _directory(path, *, create=False):
    for current in (*reversed(path.parents), path):
        if create:
            current.mkdir(exist_ok=True)
        _regular(current, file=False)


def _identity(info):
    # Windows lstat and fstat can report different meanings for ctime.
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _stamp(info):
    return _identity(info) + (info.st_ctime_ns,)


def _source(path, previous=None):
    path = Path(path).absolute()
    _directory(path.parent)
    before = _stamp(_regular(path))
    if previous is not None and previous[0] == before:
        return path, *previous
    with path.open('rb') as stream:
        opened = _stamp(os.fstat(stream.fileno()))
        if opened[:4] != before[:4]:
            raise ValueError('Carrier source was replaced')
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        if _stamp(os.fstat(stream.fileno())) != opened or _stamp(_regular(path)) != before:
            raise ValueError('Carrier source changed while hashing')
    return path, before, digest


def _transfer(source, target):
    digest = hashlib.sha256()
    size = 0
    while block := source.read(CHUNK):
        target.write(block)
        digest.update(block)
        size += len(block)
    return digest.hexdigest(), size


class CarrierCache:
    def __init__(self, options, engine):
        options = options if isinstance(options, dict) else {}
        root = options.get('root')
        self.root = Path(root) if isinstance(root, str) and Path(root).is_absolute() else None
        self.engine = engine
        self.context = options.get('context')
        self.trusted = options.get('trusted')
        self._sources = {}
        self._receipts = []
        self._sealed = 0
        self._sealed_bytes = 0

    @property
    def enabled(self):
        return self.root is not None

    @property
    def receipts(self):
        if self._sealed:
            self.trim()
        return self._receipts

    def entry(self, carrier, *, sources, inputs):
        label = f'{self.engine}:{carrier}'
        if not self.enabled or not sources:
            return CarrierEntry(self, label)
        try:
            dependencies = {}
            identities = []
            for name, source in sorted(sources.items()):
                location, expected = source if isinstance(source, tuple) else (source, None)
                location = Path(location).absolute()
                location, identity, digest = _source(location, self._sources.get(location))
                self._sources[location] = (identity, digest)
                if expected is not None and expected != digest:
                    return CarrierEntry(self, label)
                dependencies[name] = digest
                identities.append((location, identity))
            key = _digest([SCHEMA, label, self.context, dependencies, inputs])
            return CarrierEntry(self, label, key, identities)
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            return CarrierEntry(self, label)

    def trim(self):
        self._sealed = self._sealed_bytes = 0
        try:
            self._trim()
        except (OSError, ValueError):
            pass

    def _trim(self):
        _directory(self.root)
        entries = []
        cutoff = time.time() - 86400
        for entry in self.root.iterdir():
            if not KEY_FILE.fullmatch(entry.name) and not entry.name.startswith('.pending-'):
                continue
            try:
                info = _regular(entry)
                if KEY_FILE.fullmatch(entry.name):
                    entries.append((info.st_mtime_ns, entry, info.st_size))
                elif info.st_mtime < cutoff:
                    entry.unlink()
            except (OSError, ValueError):
                continue
        size = sum(row[2] for row in entries)
        count = len(entries)
        for _, entry, length in sorted(entries):
            if count <= MAX_ENTRIES and size <= MAX_BYTES:
                break
            try:
                entry.unlink()
            except FileNotFoundError:
                pass
            except OSError:
                continue
            size -= length
            count -= 1


class CarrierEntry:
    def __init__(self, cache, carrier, key=None, identities=()):
        self.cache = cache
        self.carrier = carrier
        self.key = key
        self.identities = identities

    def _current(self):
        for source, identity in self.identities:
            _directory(source.parent)
            if _stamp(_regular(source)) != identity:
                raise ValueError('Carrier source changed during the build')

    def _receipt(self, digest, proof_hash, *, hit):
        self.cache._receipts.append({'carrier': self.carrier, 'key': self.key, 'sha256': digest,
                                     'proofSha256': proof_hash, 'hit': hit})

    def restore(self, target):
        if self.key is None:
            return None
        trusted = self.cache.trusted
        expected = trusted.get(self.key) if isinstance(trusted, dict) else None
        if trusted is not None and (not isinstance(expected, list) or len(expected) != 2):
            return None
        target = Path(target).absolute()
        entry = self.cache.root / f'{self.key}.carrier'
        temporary = None
        try:
            _directory(self.cache.root)
            before = _stamp(_regular(entry))
            if before[2] > MAX_BYTES:
                return None
            with entry.open('rb') as source:
                opened = _stamp(os.fstat(source.fileno()))
                if opened[:4] != before[:4]:
                    return None
                raw = source.readline(MAX_HEADER + 1)
                if len(raw) > MAX_HEADER or not raw.endswith(b'\n'):
                    return None
                metadata = json.loads(raw)
                if not isinstance(metadata, dict) or metadata.get('key') != self.key or metadata.get('schema') != SCHEMA:
                    return None
                proof = metadata.get('proof')
                if not isinstance(proof, dict) or not proof:
                    return None
                proof_hash = _digest(proof)
                digest = metadata.get('sha256')
                if metadata.get('proofSha256') != proof_hash or expected is not None and expected != [digest, proof_hash]:
                    return None
                _directory(target.parent, create=True)
                with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.pinhao-carrier-', delete=False) as output:
                    temporary = Path(output.name)
                    actual, size = _transfer(source, output)
                if actual != digest or size != metadata.get('size') or _stamp(os.fstat(source.fileno())) != opened:
                    return None
            self._current()
            os.replace(temporary, target)
            self._receipt(digest, proof_hash, hit=True)
            return proof
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            return None
        finally:
            _discard(temporary)

    def seal(self, target, proof, *, expected_sha256=None):
        if self.key is None or not isinstance(proof, dict) or not proof:
            return
        temporary = None
        try:
            self._current()
            target, identity, digest = _source(target)
            if expected_sha256 is not None and digest != expected_sha256:
                return
            proof_hash = _digest(proof)
            header = _json({'schema': SCHEMA, 'key': self.key, 'sha256': digest, 'size': identity[2],
                            'proof': proof, 'proofSha256': proof_hash}) + b'\n'
            if len(header) > MAX_HEADER or len(header) + identity[2] > MAX_BYTES:
                return
            _directory(self.cache.root, create=True)
            with tempfile.NamedTemporaryFile(dir=self.cache.root, prefix='.pending-', delete=False) as output:
                temporary = Path(output.name)
                output.write(header)
                with target.open('rb') as source:
                    if (_identity(os.fstat(source.fileno())) != identity[:4]
                            or _transfer(source, output) != (digest, identity[2])):
                        return
                output.flush()
                os.fsync(output.fileno())
            self._current()
            os.replace(temporary, self.cache.root / f'{self.key}.carrier')
            self._receipt(digest, proof_hash, hit=False)
            self.cache._sealed += 1
            self.cache._sealed_bytes += len(header) + identity[2]
            if self.cache._sealed >= 32 or self.cache._sealed_bytes >= MAX_BYTES // 16:
                self.cache.trim()
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            return
        finally:
            _discard(temporary)


def _discard(temporary):
    if temporary is not None:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass
