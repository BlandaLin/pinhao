"""Managed, repeatable archive transforms for the technical Agent."""
from __future__ import annotations

import base64
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import tempfile
import time
import zipfile

import godot_native
import asar_native
import private_paths
import xp3_archive
from zip_inspection import open_zip_source
from native_attempt import filesystem_path
from rgss_archive import archive_entries, advance, destination, repack_v3, take

VERSION = 'pinhao-archive-tools-v4'
ZIP_MEMBER_LIMIT = 16
ZIP_FILE_BYTES = 256 * 1024
ZIP_TOTAL_BYTES = 1024 * 1024
ZIP_TABLE = re.compile(r'\.(?:csv|tsv)$', re.I | re.ASCII)
ZIP_DISPLAY = re.compile(r'\.(?:json|csv|tsv)$', re.I | re.ASCII)
ZIP_DIALOGUE = re.compile(r'\.(?:txt|csv|tsv|ks|rpy|po|srt|vtt|ass|ssa|ink|yarn)$', re.I | re.ASCII)
ZIP_DOCUMENT = re.compile(r'^(?:licen[cs]es?|copying|notices?|third[-_ ]?party[-_ ]?notices?|readme|changelog)(?:[._ -]|$)', re.I | re.ASCII)
ZIP_METADATA_TABLE = re.compile(r'(?:^|/)(?:configs?|configurations?|settings?|parameters?|licen[cs]es?|copying|notices?|third[-_ ]?party(?:[-_ ]?notices?)?|readme|changelog|docs?)(?:[._ /-]|$)', re.I | re.ASCII)
ZIP_DEPENDENCY = re.compile(r'(?:^|/)(?:node_modules|__MACOSX|site-packages|[^/]+\.dist-info)/', re.I | re.ASCII)
ZIP_PACKAGE_METADATA = re.compile(r'^(?:(?:package(?:-lock)?|npm-shrinkwrap|(?:ts|js)config(?:\.[^.]+)?)\.json)$', re.I | re.ASCII)


def inventory(root, host):
    return [{'path': name, 'size': filesystem_path(path).stat().st_size, 'sha256': host.digest_file(path)}
            for name, path in host.files_in(root)]


def kind_for(path, requested=None):
    kind = str(requested or Path(path).suffix).lower().lstrip('.')
    return {'rgssad': 'rgss', 'rgss2a': 'rgss', 'rgss3a': 'rgss'}.get(kind, kind)


def receipt_path(output):
    return output.with_name(output.name + '.pinhao-archive.json')


def check_v3_receipt(saved, identity, host):
    result = saved.get('result', {})
    if (result.get('archiveVersion') != 3 or result.get('toolVersion') != VERSION
            or result.get('originalSha256') != identity['originalHash']
            or any(result.get(key) != identity['outputFile'] for key in ('filePath', 'outputFile'))
            or result.get('sha256') != saved.get('content')):
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid RGSS3A publication receipt')


def check_zip_receipt(saved, identity, output, host):
    result = saved.get('result')
    if not isinstance(result, dict) or result.get('format') != 'zip' or result.get('toolVersion') != VERSION:
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid ZIP publication receipt')
    members = result.get('members')
    if not isinstance(members, list) or result.get('files') != len(members):
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid ZIP member receipt')
    if identity.get('operation') == 'unpack':
        valid = (result.get('outputDir') == str(output) and result.get('archiveHash') == identity.get('archiveHash')
                 and result.get('selectedFiles') == identity.get('selectedFiles')
                 and result.get('members') == saved.get('content'))
    else:
        rows = {row['path']: row for row in members if isinstance(row, dict) and isinstance(row.get('path'), str)}
        valid = (result.get('filePath') == result.get('outputFile') == str(output)
                 and result.get('sha256') == saved.get('content') and result.get('memberReadback') is True
                 and result.get('originalSha256') == identity.get('originalHash') and len(rows) == len(members)
                 and all(rows.get(row['path']) == row for row in identity['members']))
    if not valid:
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid ZIP publication receipt')


def reusable(output, identity, host, directory):
    receipt = receipt_path(output)
    if not filesystem_path(output).exists() and not filesystem_path(receipt).exists():
        return None
    host.clean_path(receipt)
    try:
        saved = json.loads(filesystem_path(receipt).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Choose an empty archive tool output location')
    if not isinstance(saved, dict) or saved.get('identity') != identity:
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Archive tool inputs changed; choose a new output location')
    if identity.get('archiveVersion') == 3:
        check_v3_receipt(saved, identity, host)
    if identity['format'] == 'zip':
        check_zip_receipt(saved, identity, output, host)
    actual = inventory(output, host) if directory else host.digest_file(output)
    if actual != saved.get('content'):
        raise host.WorkerError('ARTIFACT_CHANGED', 'Archive tool output changed; preserve it and choose a new output location')
    return {**saved['result'], 'reused': True}


def publish_receipt(output, identity, content, result, host):
    receipt = receipt_path(output)
    temporary = receipt.with_suffix('.tmp')
    host.json_write(temporary, {'identity': identity, 'content': content, 'result': result})
    os.replace(filesystem_path(temporary), filesystem_path(receipt))


def _publish_zip(staged, output, identity, content, result, verify_source, host, *, directory=False):
    prepared = staged.parent / 'receipt.json'
    host.json_write(prepared, {'identity': identity, 'content': content, 'result': result})
    verify_source()
    target = filesystem_path(output)
    reserved = installed = False
    try:
        if directory:
            if os.name == 'nt':
                os.rename(filesystem_path(staged), target)
            else:
                # Reserve the path before replacing it, including for an empty ZIP.
                target.mkdir()
                reserved = True
                os.replace(filesystem_path(staged), target)
        else:
            install_new(staged, output)
        installed = True
        install_new(prepared, receipt_path(output))
    except BaseException:
        if installed:
            os.replace(target, filesystem_path(staged))
        elif reserved:
            target.rmdir()
        raise


def _zip_game_member(file):
    name = file.rsplit('/', 1)[-1]
    # Match the public source scanner's private-path policy for file paths.
    parts = file.lower().split('/')
    directories, private_name = parts[:-1], parts[-1]
    joined = '/'.join(directories)
    policy = private_paths.POLICY
    private = (any(part in private_paths.DIRECTORY_NAMES for part in directories)
               or bool(directories and directories[0] in private_paths.ROOT_DIRECTORIES)
               or any(joined == prefix or joined.startswith(prefix + '/') for prefix in policy['directoryPaths'])
               or private_name in private_paths.FILES
               or private_name.endswith(tuple(private_paths.EXTENSIONS))
               or private_name.startswith(tuple(policy['prefixes'])) or private_name.endswith(tuple(policy['suffixes']))
               or any(pattern.search(private_name) for pattern in private_paths.NAME_PATTERNS))
    return not (private or ZIP_DEPENDENCY.search(file) or ZIP_PACKAGE_METADATA.match(name)
                or name.startswith('._') or name.lower().endswith('.pinhao-archive.json')
                or ZIP_TABLE.search(file) and ZIP_METADATA_TABLE.search(file))


def _select_zip_members(entries):
    selected, total, truncated = [], 0, False
    # Preserve the coverage scanner's previous JavaScript string order.
    for file, entry in sorted(entries, key=lambda pair: pair[0].encode('utf-16-be')):
        if entry.is_dir() or not _zip_game_member(file):
            continue
        size = entry.file_size
        if not ZIP_DISPLAY.search(file):
            if size > 0 and ZIP_DIALOGUE.search(file) and not ZIP_DOCUMENT.match(file.rsplit('/', 1)[-1]):
                truncated = True
            continue
        if (not xp3_archive.filesystem_member(file) or not 0 < size <= ZIP_FILE_BYTES
                or len(selected) >= ZIP_MEMBER_LIMIT or total + size > ZIP_TOTAL_BYTES):
            truncated = True
            continue
        selected.append((file, entry))
        total += size
    return selected, truncated


def _read_zip_members(archive, selected, host):
    members = []
    for file, entry in selected:
        with archive.open(entry) as reader:
            data = reader.read(entry.file_size + 1)
        if len(data) != entry.file_size:
            raise host.WorkerError('ARCHIVE_READBACK', 'ZIP member size differs from its directory')
        members.append({'file': file, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest(),
                        'base64': base64.b64encode(data).decode('ascii')})
    return members


def inspect_zip(args, host):
    source = host.path_arg(args, 'archive', resolve=False)
    snapshot_dir = host.path_arg(args, 'snapshotDir') if args.get('snapshotDir') else None
    with open_zip_source(source, host, snapshot_dir=snapshot_dir) as binding:
        binding.stream.seek(0)
        if binding.stream.read(4) not in (b'PK\x03\x04', b'PK\x05\x06'):
            raise host.WorkerError('SOURCE_CHANGED', 'ZIP source signature changed before inspection')
        binding.stream.seek(0)
        with zipfile.ZipFile(binding.stream) as archive:
            selected, truncated = _select_zip_members(host.zip_entries(archive))
            members = _read_zip_members(archive, selected, host)
        binding.verify_current(rehash=bool(selected))
        return {'requestId': args.get('requestId'), 'archiveHash': binding.archive_hash,
                'receipt': binding.receipt(VERSION), 'members': members, 'truncated': truncated}


def archive_directory(source, kind, host, *, zip_entries=None, zip_hash=None):
    """Read directory metadata without expanding or hashing member payloads."""
    path = filesystem_path(source)
    details = {}
    if kind == 'zip':
        original_digest = zip_hash
        rows = [{'path': name, 'size': entry.file_size, 'storedSize': entry.compress_size, 'crc32': entry.CRC}
                for name, entry in zip_entries if not entry.is_dir()]
    elif kind == 'xp3':
        _, entries = xp3_archive.index(path)
        rows = [{'path': entry.name, 'size': entry.size, 'adler32': entry.checksum,
                 'storedSize': sum(segment[3] for segment in entry.segments)} for entry in entries]
    elif kind == 'rgss':
        original_digest = host.digest_file(source)
        version, entries = archive_entries(path)
        if host.digest_file(source) != original_digest:
            raise host.WorkerError('SOURCE_CHANGED', 'RGSS archive changed while reading its directory')
        details['archiveVersion'] = version
        rows = [{'path': name, 'size': size} for name, _, size, _ in entries]
    elif kind == 'pck':
        directory = godot_native.pack_index(path, host.safe_member)
        details.update(archiveVersion=directory['format'], engineVersion=directory['version'])
        rows = [{'path': entry['file'], 'size': entry['bytes'], 'md5': entry['md5']}
                for entry in directory['entries']]
    elif kind == 'asar':
        rows = [{'path': name, 'size': size, 'unpacked': offset is None}
                for name, offset, size in asar_native.index(path)]
    else:
        raise host.WorkerError('UNSUPPORTED_ARCHIVE', 'Choose ZIP, XP3, RGSS, Godot PCK or ASAR')
    if len({row['path'].casefold() for row in rows}) != len(rows):
        raise host.WorkerError('PATH_COLLISION', 'Archive members collide on Windows')
    for row in rows:
        row['materializable'] = xp3_archive.filesystem_member(row['path'])
        row['disposition'] = 'available' if row['materializable'] else 'retained-in-original-archive'
    return {'format': kind, 'archiveHash': original_digest if kind in ('zip', 'rgss') else host.digest_file(source),
            'members': sorted(rows, key=lambda row: row['path']),
            'archiveMembers': len(rows), 'toolVersion': VERSION, **details,
            'capabilities': {'index': True, 'select': True,
                             'repack': kind in ('zip', 'xp3', 'pck', 'rgss'),
                             'repackRequiresOriginal': True, 'outputMode': 'members-only' if kind == 'asar' else 'archive',
                             'requiresFixedCodecForRepack': kind == 'pck'}}


def unpack_to(source, output, kind, host, *, names=None):
    if kind == 'zip':
        return host.unzip_command({'filePath': str(source), 'outputDir': str(output), **({'files': list(names)} if names is not None else {})})
    if kind == 'xp3':
        return xp3_archive.unpack(filesystem_path(source), filesystem_path(output), host, names=names)
    if kind == 'rgss':
        # Every member is needed for a complete container, including graphics and audio.
        _, entries = archive_entries(filesystem_path(source))
        requested = None if names is None else set(names)
        if requested is not None and requested - {entry[0] for entry in entries}:
            raise host.WorkerError('ARCHIVE_MEMBER_MISSING', 'Requested RGSS member is missing')
        for name, *_ in entries:
            host.safe_member(name)
        filesystem_path(output).mkdir(parents=True)
        with filesystem_path(source).open('rb') as stream:
            for name, offset, remaining, key in entries:
                if requested is not None and name not in requested:
                    continue
                target = destination(output, name)
                filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
                stream.seek(offset)
                with filesystem_path(target).open('xb') as writer:
                    while remaining:
                        block = bytearray(take(stream, min(65536, remaining)))
                        for index in range(0, len(block), 4):
                            for shift in range(min(4, len(block) - index)):
                                block[index + shift] ^= (key >> (8 * shift)) & 255
                            key = advance(key)
                        writer.write(block)
                        remaining -= len(block)
        return entries
    if kind == 'pck':
        return godot_native.unpack(filesystem_path(source), filesystem_path(output), host, names=names)
    if kind == 'asar':
        return asar_native.unpack(filesystem_path(source), filesystem_path(output), host, names=names)
    raise host.WorkerError('UNSUPPORTED_ARCHIVE', 'Choose a ZIP, XP3, RGSS or Godot PCK archive')


def unpack(args, host):
    source = host.path_arg(args, 'archive', 'filePath', 'sourcePath', resolve=False)
    requested = args.get('format')
    kind = kind_for(source, requested)
    if type(args.get('indexOnly', False)) is not bool:
        raise host.WorkerError('INVALID_ARGUMENT', 'indexOnly must be boolean')
    if requested is None and kind not in ('zip', 'xp3', 'rgss', 'pck', 'asar') and zipfile.is_zipfile(filesystem_path(source)):
        kind = 'zip'
    if kind != 'zip':
        return _unpack(args, host, source.resolve(), kind)
    # Close the original before removing the staging tree on success or failure.
    with ExitStack() as cleanup, open_zip_source(source, host) as binding:
        expected_sha = args.get('originalSha256', binding.archive_hash)
        _require_zip_original(binding, expected_sha, host)
        with zipfile.ZipFile(binding.stream) as archive:
            return _unpack(args, host, source, kind, binding=binding, archive=archive,
                           expected_sha=expected_sha, cleanup=cleanup)


def _require_zip_original(binding, expected_sha, host):
    if binding.archive_hash != expected_sha:
        raise host.WorkerError('SOURCE_CHANGED', 'The original ZIP does not match its original SHA-256')


def _unpack(args, host, source, kind, *, binding=None, archive=None, expected_sha=None, cleanup=None):
    planned = host.zip_entries(archive) if binding else None
    catalog = archive_directory(source, kind, host, zip_entries=planned,
                                zip_hash=binding.archive_hash if binding else None)
    def verify_zip(*, rehash=True):
        _require_zip_original(binding, expected_sha, host)
        binding.verify_current(rehash=rehash)

    if args.get('indexOnly'):
        if binding:
            verify_zip(rehash=False)
        return {**catalog, 'operation': 'index', 'memberPayloadsDecoded': False, 'filesMaterialized': 0}
    output = host.path_arg(args, 'outputDir', 'outDir')
    identity = {'tool': VERSION, 'operation': 'unpack', 'format': kind, 'archiveHash': catalog['archiveHash']}
    selected = args.get('files')
    if selected is not None:
        if not isinstance(selected, list) or not selected or any(not isinstance(name, str) for name in selected):
            raise host.WorkerError('INVALID_ARGUMENT', 'Selected archive members need relative file paths')
        selected = sorted({host.safe_member(name) for name in selected})
        if len({name.casefold() for name in selected}) != len(selected):
            raise host.WorkerError('PATH_COLLISION', 'Selected archive members collide on Windows')
        identity['selectedFiles'] = selected
    if kind == 'asar':
        requested = None if selected is None else set(selected)
        identity['unpackedFiles'] = {name: host.digest_file(host.clean_path(destination(Path(str(source) + '.unpacked'), name)))
                                    for name, offset, _ in asar_native.index(filesystem_path(source))
                                    if offset is None and (requested is None or name in requested)}
    prior = reusable(output, identity, host, True)
    if prior:
        if binding:
            verify_zip()
        return prior
    host.fresh(output, (source,))
    filesystem_path(output.parent).mkdir(parents=True, exist_ok=True)
    with ExitStack() as local:
        temporary = (cleanup or local).enter_context(
            tempfile.TemporaryDirectory(prefix='.pinhao-unpack-', dir=filesystem_path(output.parent)))
        # Keep extended Windows paths at the I/O boundary, not in artifact identities.
        staged = output.parent / Path(temporary).name / 'members'
        opaque = []
        if kind == 'xp3':
            _, entries = xp3_archive.index(filesystem_path(source))
            requested = {entry.name for entry in entries} if selected is None else set(selected)
            if requested - {entry.name for entry in entries}:
                raise host.WorkerError('ARCHIVE_MEMBER_MISSING', 'Requested XP3 member is missing')
            opaque = [{'path': entry.name, 'size': entry.size, 'adler32': entry.checksum,
                       'disposition': 'retained-in-original-archive'}
                      for entry in entries if entry.name in requested and not xp3_archive.filesystem_member(entry.name)]
            selected = sorted(requested - {row['path'] for row in opaque})
        if binding:
            host.extract_zip_entries(archive, staged, planned, selected)
        else:
            unpack_to(source, staged, kind, host, names=selected)
        members = inventory(staged, host)
        result = {'format': kind, 'outputDir': str(output), 'archiveHash': identity['archiveHash'],
                  'members': members, 'files': len(members), 'toolVersion': VERSION, 'reused': False,
                  'archiveMembers': catalog['archiveMembers'], 'selectedFiles': identity.get('selectedFiles'),
                  'completeFilesystemView': len(members) == catalog['archiveMembers'],
                  'unselectedMembers': catalog['archiveMembers'] - len(members) - len(opaque),
                  'capabilities': catalog['capabilities']}
        if binding:
            _publish_zip(staged, output, identity, members, result, verify_zip, host, directory=True)
            return result
        if kind == 'rgss' and host.digest_file(source) != identity['archiveHash']:
            raise host.WorkerError('SOURCE_CHANGED', 'RGSS archive changed while reading its members')
        os.replace(filesystem_path(staged), filesystem_path(output))
    if kind == 'rgss':
        result['archiveVersion'] = catalog['archiveVersion']
    if kind == 'xp3':
        result.update({'opaqueMembers': opaque, 'archiveMembers': len(entries),
                       'completeFilesystemView': not opaque and len(members) == len(entries)})
    if (kind != 'rgss' and host.digest_file(source) != identity['archiveHash']) or any(
            host.digest_file(host.clean_path(destination(Path(str(source) + '.unpacked'), name))) != expected
            for name, expected in identity.get('unpackedFiles', {}).items()):
        raise host.WorkerError('SOURCE_CHANGED', 'Archive inputs changed while members were read; preserve this output and use a fresh baseline')
    publish_receipt(output, identity, members, result, host)
    return result


def pack_rgss(source, output, host):
    if output.suffix.lower() == '.rgss3a':
        raise host.WorkerError('REPACK_REFERENCE', 'RGSS3A requires its original version 3 archive')
    entries = list(host.files_in(source))
    with filesystem_path(output).open('xb') as stream:
        stream.write(b'RGSSAD\0\x01')
        key = 0xDEADCAFE
        for name, path in entries:
            encoded = host.safe_member(name).encode('utf-8')
            stream.write(struct.pack('<I', len(encoded) ^ key))
            key = advance(key)
            scrambled = bytearray(encoded)
            for index in range(len(scrambled)):
                scrambled[index] ^= key & 255
                key = advance(key)
            stream.write(scrambled)
            stream.write(struct.pack('<I', filesystem_path(path).stat().st_size ^ key))
            key = advance(key)
            payload_key = key
            with filesystem_path(path).open('rb') as reader:
                while data := reader.read(65536):
                    block = bytearray(data)
                    for index in range(0, len(block), 4):
                        for offset in range(min(4, len(block) - index)):
                            block[index + offset] ^= (payload_key >> (8 * offset)) & 255
                        payload_key = advance(payload_key)
                    stream.write(block)


def pack_to(source, output, kind, original, host):
    if kind == 'zip':
        with zipfile.ZipFile(filesystem_path(output), 'x', zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
            for name, path in host.files_in(source):
                archive.write(filesystem_path(path), host.safe_member(name))
    elif kind == 'rgss':
        if original and archive_entries(filesystem_path(original))[0] != 1:
            raise host.WorkerError('REPACK_REFERENCE', 'Use verified template repacking for an original RGSS3A')
        pack_rgss(source, output, host)
    elif kind == 'xp3':
        prefix = b''
        if original:
            start, _ = xp3_archive.index(filesystem_path(original))
            with filesystem_path(original).open('rb') as stream:
                prefix = stream.read(start)
        xp3_archive.pack(filesystem_path(output), ((name, filesystem_path(path)) for name, path in host.files_in(source)), prefix=prefix)
    elif kind == 'pck':
        if not original:
            raise host.WorkerError('REPACK_REFERENCE', 'Choose the original PCK to preserve its format and engine version')
        index = godot_native.pack_index(filesystem_path(original), host.safe_member)
        executable = godot_native.executable(host.ROOT)
        if not executable:
            raise host.WorkerError('CODEC_MISSING', 'Prepare the fixed Godot resource tools')
        godot_native.run(executable, ['--pck-create=' + str(source), '--output=' + str(output),
                                     '--pck-version=' + str(index['format']),
                                     '--pck-engine-version=' + '.'.join(map(str, index['version']))])
    else:
        raise host.WorkerError('UNSUPPORTED_ARCHIVE', 'Choose ZIP, XP3, RGSS or Godot PCK')


def rgss_version(output, requested, original, kind, host):
    versions = {'rgss3a': 3, 'rgssad': 1, 'rgss2a': 1}
    labels = [output.suffix.lower().lstrip('.'), str(requested or '').lower().lstrip('.')]
    if original:
        labels.append(original.suffix.lower().lstrip('.'))
    declared = {versions[label] for label in labels if label in versions}
    if kind != 'rgss':
        if declared:
            raise host.WorkerError('REPACK_REFERENCE', 'RGSS archive name and requested format disagree')
        return None
    if not original and 3 in declared:
        raise host.WorkerError('REPACK_REFERENCE', 'RGSS3A requires its original version 3 archive')
    version = archive_entries(filesystem_path(original))[0] if original else 1
    if declared - {version}:
        raise host.WorkerError('REPACK_REFERENCE', 'RGSS version does not match the requested archive format')
    return version


def install_new(source, target):
    """Atomically publish on the staging volume, preserving any existing winner."""
    source, target = filesystem_path(source), filesystem_path(target)
    if os.name == 'nt':
        # A reader inspecting the pending record can hold a Windows sharing lock.
        for attempt in range(11):
            try:
                os.rename(source, target)
                return
            except PermissionError as exc:
                if target.exists():
                    raise FileExistsError(str(target)) from exc
                if exc.winerror not in (5, 32) or attempt == 10:
                    raise
                time.sleep(.01)
    else:
        os.link(source, target)
        source.unlink()


def finish_v3_receipt(pending, output, identity, host, verify_inputs):
    """A crash after the atomic archive rename can leave just the verified pending receipt."""
    try:
        saved = json.loads(filesystem_path(host.clean_path(pending)).read_text(encoding='utf-8'))
    except FileNotFoundError:
        verify_inputs()
        return reusable(output, identity, host, False)
    if saved.get('identity') != identity:
        raise host.WorkerError('ARTIFACT_CONFLICT', 'Pending RGSS3A publication uses different inputs')
    check_v3_receipt(saved, identity, host)
    if filesystem_path(output).exists():
        if host.digest_file(output) != saved['content']:
            raise host.WorkerError('ARTIFACT_CHANGED', 'Pending RGSS3A output changed')
        verify_inputs()
        try:
            install_new(pending, receipt_path(output))
        except (FileNotFoundError, FileExistsError):
            return reusable(output, identity, host, False)
        return {**saved['result'], 'reused': True}
    return None


def input_stamps(source, original, host):
    paths = [original, *(p for _, p in host.files_in(source))]
    stamps = {}
    for path in paths:
        stat = filesystem_path(path).stat()
        stamps[path] = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    return stamps


def repack_rgss3(source, output, original, digest, identity, view_receipt_hash, stamps, host):
    def verify_inputs():
        if (host.digest_file(original) != digest or inventory(source, host) != identity['members']
                or input_stamps(source, original, host) != stamps
                or (view_receipt_hash and host.digest_file(receipt_path(source)) != view_receipt_hash)):
            raise host.WorkerError('SOURCE_CHANGED', 'RGSS3A template or replacement inputs changed during repack')

    receipt = receipt_path(output)
    pending = receipt.with_name(receipt.name + '.pending')
    if not filesystem_path(receipt).exists() and filesystem_path(pending).exists():
        resumed = finish_v3_receipt(pending, output, identity, host, verify_inputs)
        if resumed:
            return resumed
    prior = reusable(output, identity, host, False)
    if prior:
        verify_inputs()
        return prior
    host.fresh(output, (source, original))
    filesystem_path(output.parent).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.pinhao-rgss3-', dir=filesystem_path(output.parent)) as temporary:
        root = Path(temporary)
        staged = root / 'staged.rgss3a'
        files = {name: filesystem_path(path) for name, path in host.files_in(source)}
        expected, changed = repack_v3(filesystem_path(original), staged, files,
                                      {row['path']: row for row in identity['members']})
        sha256 = host.digest_file(staged)
        if not changed and sha256 != digest:
            raise host.WorkerError('ARCHIVE_READBACK', 'Unchanged RGSS3A differs from its original template')
        result = {'format': 'rgss', 'archiveVersion': 3, 'outputFile': str(output), 'filePath': str(output),
                  'originalSha256': digest, 'sha256': sha256, 'changedMembers': changed, 'members': expected,
                  'files': len(expected), 'memberReadback': True, 'toolVersion': VERSION, 'reused': False}
        prepared = root / 'receipt.json'
        host.json_write(prepared, {'identity': identity, 'content': sha256, 'result': result})
        verify_inputs()
        # A complete pending record can be resumed after either publication step.
        claimed = False
        try:
            install_new(prepared, pending)
            claimed = True
        except FileExistsError:
            resumed = finish_v3_receipt(pending, output, identity, host, verify_inputs)
            if resumed:
                return resumed
        if filesystem_path(receipt).exists():
            try:
                return reusable(output, identity, host, False)
            finally:
                if claimed:
                    filesystem_path(pending).unlink(missing_ok=True)
        if filesystem_path(output).exists():
            return finish_v3_receipt(pending, output, identity, host, verify_inputs)
        # Claiming may race another builder or a changing source. Neither an
        # existing archive nor a registered receipt can ever be overwritten.
        verify_inputs()
        try:
            install_new(staged, output)
        except FileExistsError:
            return finish_v3_receipt(pending, output, identity, host, verify_inputs)
        try:
            install_new(pending, receipt)
        except (FileNotFoundError, FileExistsError):
            return reusable(output, identity, host, False)
    return result


def repack(args, host, *, omit_pck_remaps=()):
    source = host.path_arg(args, 'inputDir', 'sourceDir')
    output = host.path_arg(args, 'outputFile', 'filePath')
    kind = kind_for(output, args.get('format'))
    original = (host.path_arg(args, 'originalArchive', 'reference', resolve=kind != 'zip')
                if args.get('originalArchive') or args.get('reference') else None)
    if kind == 'asar':
        raise host.WorkerError('REPACK_UNSUPPORTED', 'ASAR supports indexed member reads; use the engine assembly route for an expanded product')
    if kind == 'zip' and original:
        with ExitStack() as cleanup, open_zip_source(original, host) as binding:
            return _repack(args, host, source, output, original, kind, omit_pck_remaps, binding=binding, cleanup=cleanup)
    if kind == 'zip' and 'originalSha256' in args:
        raise host.WorkerError('REPACK_REFERENCE', 'The original ZIP is required to verify its SHA-256')
    return _repack(args, host, source, output, original, kind, omit_pck_remaps)


def _repack(args, host, source, output, original, kind, omit_pck_remaps, *, binding=None, cleanup=None):
    zip_sha = args.get('originalSha256', binding.archive_hash) if binding else None
    if binding:
        _require_zip_original(binding, zip_sha, host)

    unpack_receipt = receipt_path(source)
    unpack_identity = {}
    view_receipt_hash = None
    if filesystem_path(unpack_receipt).is_file():
        if kind == 'rgss':
            view_receipt_hash = host.digest_file(host.clean_path(unpack_receipt))
        receipt_bytes = filesystem_path(host.clean_path(unpack_receipt)).read_bytes()
        saved = json.loads(receipt_bytes)
        if kind == 'zip' and (not isinstance(saved, dict) or not isinstance(saved.get('identity'), dict)):
            raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid ZIP member view receipt')
        unpack_identity = saved.get('identity', {})
        if kind == 'zip':
            if (unpack_identity.get('operation') != 'unpack' or unpack_identity.get('tool') != VERSION
                    or unpack_identity.get('format') != 'zip'):
                raise host.WorkerError('ARTIFACT_CONFLICT', 'Invalid ZIP member view receipt')
            check_zip_receipt(saved, unpack_identity, source, host)
            view_receipt_hash = hashlib.sha256(receipt_bytes).hexdigest()
        if unpack_identity.get('operation') == 'unpack':
            result = saved.get('result', {})
            if kind == 'rgss' and result.get('archiveVersion') == 3 and original is None:
                raise host.WorkerError('REPACK_REFERENCE', 'RGSS3A member views require their original version 3 template')
            partial = bool(unpack_identity.get('selectedFiles') or result.get('opaqueMembers')) or result.get('completeFilesystemView') is False
            if partial and original is None:
                raise host.WorkerError('REPACK_REFERENCE', 'A selected member view needs its original archive to retain unexpanded members')
            if binding:
                _require_zip_original(binding, unpack_identity.get('archiveHash'), host)
            elif original is not None and (host.digest_file(original) != unpack_identity.get('archiveHash') or kind != unpack_identity.get('format')):
                raise host.WorkerError('SOURCE_CHANGED', 'The original archive does not match this member view')
    version = rgss_version(output, args.get('format'), original, kind, host)
    stamps = input_stamps(source, original, host) if version == 3 else None
    incoming = inventory(source, host)
    original_hash = zip_sha
    if original and not binding:
        original_hash = host.digest_file(original)
    identity = {'tool': VERSION, 'operation': 'repack', 'format': kind, 'members': incoming,
                'originalHash': original_hash}
    if kind == 'rgss' and 'originalSha256' in args and args['originalSha256'] != identity['originalHash']:
        raise host.WorkerError('SOURCE_CHANGED', 'The RGSS template does not match its original SHA-256')
    if version == 3:
        if view_receipt_hash:
            if (unpack_identity.get('operation') != 'unpack' or unpack_identity.get('tool') != VERSION
                    or saved.get('result', {}).get('toolVersion') != VERSION
                    or saved.get('result', {}).get('archiveVersion') != 3):
                raise host.WorkerError('REPACK_REFERENCE', 'Refresh the RGSS3A member view and its unpack receipt')
            selected = unpack_identity.get('selectedFiles')
            if selected is not None and {row['path'] for row in incoming} - set(selected):
                raise host.WorkerError('REPACK_REFERENCE', 'RGSS3A replacement lies outside the selected member view')
        digest = args.get('originalSha256', unpack_identity.get('archiveHash'))
        if not digest:
            raise host.WorkerError('REPACK_REFERENCE', 'RGSS3A needs the original import SHA-256 or matching unpack receipt')
        if digest != identity['originalHash'] or (view_receipt_hash and digest != unpack_identity.get('archiveHash')):
            raise host.WorkerError('SOURCE_CHANGED', 'The RGSS3A template does not match its original SHA-256')
        if omit_pck_remaps:
            raise host.WorkerError('REPACK_REFERENCE', 'Scene remap omission requires a PCK reference')
        identity.update(archiveVersion=3, outputFile=str(output))
        return repack_rgss3(source, output, original, digest, identity, view_receipt_hash, stamps, host)
    if omit_pck_remaps:
        incoming_names = {row['path'] for row in incoming}
        omitted = sorted({host.safe_member(name) for name in omit_pck_remaps})
        if (kind != 'pck' or original is None or
                any(not name.lower().endswith('.tscn.remap') or name in incoming_names
                    or name[:-6] not in incoming_names for name in omitted)):
            raise host.WorkerError('REPACK_REFERENCE', 'Each omitted scene remap needs its replacement scene')
        identity['omitPckRemaps'] = omitted

    def verify_zip():
        if view_receipt_hash and (not filesystem_path(unpack_receipt).is_file()
                                  or host.digest_file(host.clean_path(unpack_receipt)) != view_receipt_hash):
            raise host.WorkerError('SOURCE_CHANGED', 'The ZIP member view receipt changed during repack')
        if binding:
            _require_zip_original(binding, zip_sha, host)
            binding.verify_current()

    prior = reusable(output, identity, host, False)
    if prior:
        if kind == 'zip':
            verify_zip()
        return prior
    host.fresh(output, (source, *([original] if original else [])))
    filesystem_path(output.parent).mkdir(parents=True, exist_ok=True)
    with ExitStack() as local:
        temporary = (cleanup or local).enter_context(
            tempfile.TemporaryDirectory(prefix='.pinhao-repack-', dir=filesystem_path(output.parent)))
        root = output.parent / Path(temporary).name
        members_root = root / 'members'
        staged = root / ('archive.' + ('rgssad' if kind == 'rgss' else kind))
        if kind == 'xp3' and original:
            # Original payloads stay in their carrier; only changed members are copied.
            baseline = {row['path']: row for row in xp3_archive.member_inventory(filesystem_path(original))}
            expected_by_name = {**baseline, **{row['path']: row for row in incoming}}
            files = {name: filesystem_path(path) for name, path in host.files_in(source)}
            replacements = {name: path for name, path in files.items()
                            if name in baseline and baseline[name] != expected_by_name[name]}
            additions = {name: path for name, path in files.items() if name not in baseline}
            xp3_archive.repack(filesystem_path(original), filesystem_path(staged), replacements, additions=additions)
            expected = sorted(expected_by_name.values(), key=lambda row: row['path'])
            if xp3_archive.member_inventory(filesystem_path(staged)) != expected:
                raise host.WorkerError('ARCHIVE_READBACK', 'Repacked XP3 member readback differs from the complete resource set')
            os.replace(filesystem_path(staged), filesystem_path(output))
        else:
            if binding:
                with zipfile.ZipFile(binding.stream) as archive:
                    host.extract_zip_entries(archive, members_root, host.zip_entries(archive), None)
            elif original:
                unpack_to(original, members_root, kind, host)
            else:
                filesystem_path(members_root).mkdir()
            for name in identity.get('omitPckRemaps', ()):
                remap = filesystem_path(destination(members_root, name))
                if not remap.is_file() or filesystem_path(destination(members_root, name[:-6])).exists():
                    raise host.WorkerError('REPACK_REFERENCE', 'Original scene remap layout differs: ' + name)
                remap.unlink()
            overlay = host.files_in(source)
            if kind == 'zip':
                overlay_files = dict(overlay)
                if overlay_files.keys() != {row['path'] for row in incoming}:
                    raise host.WorkerError('SOURCE_CHANGED', 'ZIP replacement file list changed during repack')
                overlay = overlay_files.items()
            for name, path in overlay:
                target = destination(members_root, host.safe_member(name))
                filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
                shutil.copyfile(filesystem_path(path), filesystem_path(target))
            expected = inventory(members_root, host)
            if kind == 'zip':
                staged_rows = {row['path']: row for row in expected}
                if any(staged_rows.get(row['path']) != row for row in incoming):
                    raise host.WorkerError('SOURCE_CHANGED', 'ZIP replacement members changed during repack')
            pack_to(members_root, staged, kind, original, host)
            checked = root / 'checked'
            unpack_to(staged, checked, kind, host)
            if inventory(checked, host) != expected:
                raise host.WorkerError('ARCHIVE_READBACK', 'Repacked archive member readback differs from the complete resource set')
            if kind == 'zip':
                sha256 = host.digest_file(staged)
                result = {'format': kind, 'outputFile': str(output), 'filePath': str(output), 'sha256': sha256,
                          'members': expected, 'files': len(expected), 'memberReadback': True,
                          'toolVersion': VERSION, 'reused': False}
                if binding:
                    result['originalSha256'] = zip_sha
                _publish_zip(staged, output, identity, sha256, result, verify_zip, host)
                return result
            os.replace(filesystem_path(staged), filesystem_path(output))
    sha256 = host.digest_file(output)
    result = {'format': kind, 'outputFile': str(output), 'filePath': str(output), 'sha256': sha256,
              'members': expected, 'files': len(expected), 'memberReadback': True, 'toolVersion': VERSION, 'reused': False}
    publish_receipt(output, identity, sha256, result, host)
    return result
