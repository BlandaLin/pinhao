"""Bind ZIP reads to a write-protected file or a private, verified snapshot."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import stat
import tempfile
import uuid

from native_attempt import filesystem_path


def _open_windows_file(path, *, access, share, disposition, flags, mode):
    import ctypes
    from ctypes import wintypes
    import msvcrt

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL
    invalid_handle = ctypes.c_void_p(-1).value
    handle, descriptor = invalid_handle, None
    try:
        handle = create(str(filesystem_path(path)), access, share, None, disposition, flags, None)
        if handle == invalid_handle:
            raise ctypes.WinError(ctypes.get_last_error())
        fd_mode = os.O_RDWR if '+' in mode else os.O_RDONLY
        descriptor = msvcrt.open_osfhandle(handle, fd_mode | os.O_BINARY)
        handle = invalid_handle  # Ownership moved to the CRT descriptor.
        stream = os.fdopen(descriptor, mode)
        descriptor = None  # Ownership moved to the Python stream.
        return stream
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if handle != invalid_handle:
            close(handle)


def _open_protected(source):
    if os.name != 'nt':
        return None
    generic_read, file_share_read, open_existing = 0x80000000, 1, 3
    open_reparse_point = 0x00200000
    try:
        return _open_windows_file(source, access=generic_read, share=file_share_read,
                                  disposition=open_existing, flags=open_reparse_point, mode='rb')
    except OSError as error:
        if getattr(error, 'winerror', None) in (1, 50, 120):  # Unsupported filesystem or API.
            return None
        raise


def _snapshot_file(directory):
    if os.name != 'nt':
        return tempfile.TemporaryFile(dir=directory)
    # Windows TemporaryFile has a name. Deny other handles until the last close removes it.
    generic_read_write, create_new = 0xC0000000, 1
    delete_on_close, temporary = 0x04000000, 0x100
    path = Path(directory or tempfile.gettempdir()) / ('.pinhao-zip-' + uuid.uuid4().hex)
    return _open_windows_file(path, access=generic_read_write, share=0,
                              disposition=create_new, flags=delete_on_close | temporary, mode='w+b')


def _read_sha256(stream, copy_to=None):
    stream.seek(0)
    digest = hashlib.sha256()
    size = 0
    while block := stream.read(1024 * 1024):
        digest.update(block)
        size += len(block)
        if copy_to is not None:
            copy_to.write(block)
    return digest.hexdigest(), size


def _without_windows_prefix(value):
    if os.name == 'nt' and value.startswith('\\\\?\\'):
        return '\\\\' + value[8:] if value[4:8].upper() == 'UNC\\' else value[4:]
    return value


def _windows_long_path(value):
    """Expand Windows 8.3 short path segments without resolving symlinks or junctions."""
    if os.name != 'nt':
        return value
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    get_long = kernel.GetLongPathNameW
    get_long.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
    get_long.restype = wintypes.DWORD
    required = get_long(value, None, 0)
    if not required:
        return value
    buffer = ctypes.create_unicode_buffer(required)
    written = get_long(value, buffer, required)
    return buffer.value if written and written < required else value


def _file_identity(info):
    return info.st_dev, info.st_ino


def _file_stamp(info):
    return (*_file_identity(info), info.st_size, info.st_mtime_ns)


def _receipt_identity(device, inode):
    # Match Node/libuv's Windows stat representation. Python can supply wider IDs.
    if os.name == 'nt':
        device &= (1 << 32) - 1
        inode &= (1 << 64) - 1
    return {'device': str(device), 'inode': str(inode)}


@dataclass(frozen=True)
class _PathBinding:
    canonical: str
    parent: tuple[int, int]
    file: tuple[int, int, int, int]


def _path_binding(source, host):
    host.clean_path(source)
    canonical = _without_windows_prefix(os.path.realpath(filesystem_path(source), strict=True))
    lexical = _without_windows_prefix(_windows_long_path(str(filesystem_path(source))))
    parent = filesystem_path(source.parent).stat()
    entry = filesystem_path(source).stat()
    if (not stat.S_ISREG(entry.st_mode) or not stat.S_ISDIR(parent.st_mode) or not entry.st_ino or not parent.st_ino
            or os.path.normcase(canonical) != os.path.normcase(lexical)):
        raise host.WorkerError('SOURCE_CHANGED', 'ZIP path no longer identifies the original file')
    return _PathBinding(canonical, _file_identity(parent), _file_stamp(entry))


class _ZipSource:
    def __init__(self, source, host, binding, original, snapshot=None):
        self._source = source
        self._host = host
        self._binding = binding
        self._protected_stream = original if snapshot is None else None
        self.stream = original if snapshot is None else snapshot
        self.protected = snapshot is None
        self._change_ns = self._check_binding(original)
        self.archive_hash, self.hash_bytes = _read_sha256(original, snapshot)
        if self._check_binding(original) != self._change_ns or self.hash_bytes != binding.file[2]:
            self._changed()
        self.stream.seek(0)

    def _changed(self):
        raise self._host.WorkerError('SOURCE_CHANGED', 'ZIP source changed during the archive operation')

    def _check_binding(self, stream=None):
        try:
            current = _path_binding(self._source, self._host)
            descriptor = os.fstat(stream.fileno()) if stream is not None else None
        except (OSError, self._host.WorkerError) as error:
            raise self._host.WorkerError('SOURCE_CHANGED', 'ZIP source path changed during the archive operation') from error
        if current != self._binding or descriptor is not None and _file_stamp(descriptor) != self._binding.file:
            self._changed()
        # Compare change time between descriptor reads, since Windows path-stat may use creation time here.
        return descriptor.st_ctime_ns if descriptor is not None else None

    def verify_current(self, *, rehash=True):
        change_ns = self._check_binding(self._protected_stream)
        if self.protected and change_ns != self._change_ns:
            self._changed()
        if self.protected or not rehash:
            return
        try:
            with filesystem_path(self._source).open('rb') as stream:
                change_ns = self._check_binding(stream)
                digest, size = _read_sha256(stream)
                self.hash_bytes += size
                if self._check_binding(stream) != change_ns or change_ns != self._change_ns:
                    self._changed()
        except OSError as error:
            raise self._host.WorkerError('SOURCE_CHANGED', 'Cannot recheck the current ZIP source') from error
        if digest != self.archive_hash or size != self._binding.file[2]:
            self._changed()

    def receipt(self, tool_version):
        device, inode, size, mtime_ns = self._binding.file
        return {'canonicalPath': self._binding.canonical, 'fileIdentity': _receipt_identity(device, inode),
                'parentIdentity': _receipt_identity(*self._binding.parent), 'size': size,
                'mtimeNs': str(mtime_ns), 'format': 'zip', 'toolVersion': tool_version,
                'archiveHash': self.archive_hash, 'digestBytes': self.hash_bytes,
                'mode': 'protected' if self.protected else 'snapshot'}


@contextmanager
def open_zip_source(source, host, *, snapshot_dir=None):
    source = Path(source).absolute()
    binding = _path_binding(source, host)
    protected = None
    try:
        try:
            protected = _open_protected(source)
        except OSError as error:
            if getattr(error, 'winerror', None) in (32, 33):
                raise host.WorkerError('SOURCE_BUSY', 'ZIP source is open for writing or replacement') from error
            raise
        if protected is not None:
            yield _ZipSource(source, host, binding, protected)
        else:
            directory = filesystem_path(snapshot_dir) if snapshot_dir is not None else None
            with _snapshot_file(directory) as snapshot:
                with filesystem_path(source).open('rb') as original:
                    bound = _ZipSource(source, host, binding, original, snapshot)
                yield bound
    finally:
        if protected is not None:
            protected.close()
