"""Discover Unity players, load serialized carriers and verify their object layout."""
from __future__ import annotations

import os
from pathlib import Path
import struct
import sys

import rpgmaker as core
import private_paths
from native_attempt import filesystem_path

ENGINE = 'Unity'
READY = 'native_unity_asset_roundtrip'
UNITYPY_VERSION = '1.23.0'


def unitypy():
    root = Path(__file__).resolve().parents[3]
    candidate = os.environ.get('PINHAO_UNITYPY') or str(root / 'local/dependencies/unitypy')
    if candidate not in sys.path:
        sys.path.insert(0, candidate)
    try:
        import UnityPy
    except ImportError as error:
        raise ValueError('Prepare the fixed Unity asset tools with prepare-unity-tools.mjs') from error
    if UnityPy.__version__ != UNITYPY_VERSION:
        raise ValueError('Unity asset tools require UnityPy ' + UNITYPY_VERSION)
    from UnityPy.helpers import TypeTreeHelper
    TypeTreeHelper.read_typetree_boost = False
    return UnityPy


def available():
    try:
        unitypy()
        return True
    except (ImportError, ValueError, OSError):
        return False


def carrier_kind(path):
    with path.open('rb') as stream:
        head = stream.read(48)
    if head.startswith(b'UnityFS\0'):
        return 'UnityFS'
    if len(head) < 20:
        return None
    meta, size, version, offset = struct.unpack('>IIII', head[:16])
    if version >= 22 and len(head) >= 48:
        meta, size, offset = struct.unpack('>Iqq', head[20:40])
    if 9 <= version <= 23 and head[16] in (0, 1) and 0 < meta < size and size == path.stat().st_size and 20 <= offset <= size:
        return 'SerializedFile'
    return None


def probe(game):
    game = Path(game)
    folders = sorted(path for path in game.iterdir() if path.is_dir())
    data_roots = [path for path in folders if path.name.lower().endswith('_data')]
    if not data_roots or not any((game / name).is_file() for name in ('UnityPlayer.dll', 'GameAssembly.dll')) and not any((path / 'globalgamemanagers').is_file() for path in data_roots):
        return None
    carriers = []
    for root in data_roots + [path for path in folders if path.name.casefold() == 'assetbundles']:
        bundle_folder = root not in data_roots
        if root.is_symlink() or getattr(root, 'is_junction', lambda: False)():
            raise ValueError('Choose a Unity directory with regular files and folders')
        for current, dirs, names in os.walk(root, followlinks=False):
            if bundle_folder:
                folder = Path(current).relative_to(game)
                dirs[:] = sorted(name for name in dirs if not private_paths.excluded(folder / name))
                names = [name for name in names if not private_paths.excluded(folder / name)]
            for entry in (Path(current) / name for name in dirs + names):
                if entry.is_symlink() or getattr(entry, 'is_junction', lambda: False)():
                    raise ValueError('Choose a Unity directory with regular files and folders')
            for name in sorted(names):
                path = Path(current) / name
                if path.suffix.lower() in ('.dll', '.exe', '.ress', '.resource'):
                    continue
                kind = carrier_kind(path)
                if kind and (not bundle_folder or kind == 'UnityFS'):
                    carriers.append(path.relative_to(game).as_posix())
    return {'engine': ENGINE, 'root': '.', 'support': READY, 'carriers': carriers,
            'dataRoots': [path.name for path in data_roots]}


def serialized_files(top, prefix='@'):
    from UnityPy.files.SerializedFile import SerializedFile
    if isinstance(top, SerializedFile):
        yield prefix, top
    else:
        for name, value in sorted(top.files.items()):
            if hasattr(value, 'files'):
                yield from serialized_files(value, name if prefix == '@' else prefix + '/' + name)


def load_carrier(path, *, expected_digest=None):
    raw = filesystem_path(path).read_bytes()
    if expected_digest and core.sha(raw) != expected_digest:
        raise ValueError('Unity source carrier changed during build: ' + str(path))
    environment = unitypy().load(raw)
    top = environment.file
    if top.__class__.__name__ not in ('SerializedFile', 'BundleFile') or getattr(top, 'signature', 'UnityFS') != 'UnityFS':
        raise ValueError('Choose serialized Unity assets or UnityFS resource bundles')
    if getattr(top, 'decryptor', None):
        raise ValueError('Encrypted Unity resources need a project-specific resource adapter')
    return environment, top


def object_key(member, obj):
    return member + ':' + str(obj.path_id)


def objects(top):
    return {object_key(member, obj): obj for member, file in serialized_files(top)
            for obj in sorted(file.objects.values(), key=lambda value: value.path_id)}


def behaviour_header(obj):
    from UnityPy.helpers.Tpk import get_typetree_node
    return obj.read_typetree(get_typetree_node(114, obj.version), check_read=False)


def opaque_members(top, prefix='@'):
    from UnityPy.files.SerializedFile import SerializedFile
    if isinstance(top, SerializedFile):
        return {}
    result = {}
    for name, value in sorted(top.files.items()):
        key = name if prefix == '@' else prefix + '/' + name
        if isinstance(value, SerializedFile):
            continue
        if hasattr(value, 'files'):
            result.update(opaque_members(value, key))
        else:
            result[key] = bytes(value.bytes)
    return result


def serialized_layout(file):
    from UnityPy.streams.EndianBinaryWriter import EndianBinaryWriter
    writer = EndianBinaryWriter(endian=file.header.endian)
    for is_reference, types in ((False, file.types), (True, getattr(file, 'ref_types', None) or [])):
        writer.write_int(len(types))
        for item in types:
            item.write(file, writer, is_reference)
    for collection in (getattr(file, 'script_types', ()), file.externals):
        writer.write_int(len(collection))
        for item in collection:
            item.write(file.header, writer)
    return core.sha(writer.bytes)


def verify_carrier(before, after, expected, nodes_map=None):
    old, new = objects(before), objects(after)
    if set(old) != set(new) or opaque_members(before) != opaque_members(after):
        raise ValueError('Unity resource membership changed during serialization')
    for key, original in old.items():
        actual = new[key]
        if original.class_id != actual.class_id:
            raise ValueError('Unity object type changed: ' + key)
        if key in expected:
            if actual.read_typetree((nodes_map or {}).get(key)) != expected[key]:
                raise ValueError('Unity text readback mismatch: ' + key)
        elif original.get_raw_data() != actual.get_raw_data():
            raise ValueError('Unedited Unity object changed: ' + key)
    for (name, left), (right_name, right) in zip(serialized_files(before), serialized_files(after), strict=True):
        if name != right_name or left.unity_version != right.unity_version or left.target_platform != right.target_platform:
            raise ValueError('Unity serialized version or platform changed')
        if [(item.path, item.guid, item.type) for item in left.externals] != [(item.path, item.guid, item.type) for item in right.externals]:
            raise ValueError('Unity external resource references changed')
        if (left.header.version, left.header.endian, left._enable_type_tree, serialized_layout(left)) != (
                right.header.version, right.header.endian, right._enable_type_tree, serialized_layout(right)):
            raise ValueError('Unity serialized types or script bindings changed')


def save_checked(before, expected, nodes_map=None, *, on_verified=None):
    raw = before.save(packer='original')
    _, actual = load_carrier_bytes(raw)
    verify_carrier(before, actual, expected, nodes_map)
    if on_verified is not None:
        on_verified(actual)
    return raw


def load_carrier_bytes(raw):
    environment = unitypy().load(raw)
    return environment, environment.file


def referenced_object(obj, pointer, carrier, loaded, kind):
    if not isinstance(pointer, dict) or not pointer.get('m_PathID'):
        return None
    file_index = pointer.get('m_FileID', 0)
    asset_file = obj.assets_file
    if file_index == 0:
        target = asset_file.objects.get(pointer['m_PathID'])
        return (carrier, target) if target and target.type.name == kind else None
    if not isinstance(file_index, int) or not 0 < file_index <= len(asset_file.externals):
        return None
    reference = asset_file.externals[file_index - 1].path.replace('\\', '/')
    basename = reference.rsplit('/', 1)[-1]
    matches = []
    for other_carrier, (_, top) in loaded.items():
        for member, file in serialized_files(top):
            if (Path(other_carrier).parent == Path(carrier).parent and Path(other_carrier).name == basename) or member.rsplit('/', 1)[-1] == basename:
                target = file.objects.get(pointer['m_PathID'])
                if target and target.type.name == kind:
                    matches.append((other_carrier, target))
    candidates = [match for match in matches if match[0] == carrier] or matches
    return candidates[0] if len(candidates) == 1 else None


def resolve_script(obj, tree, carrier, loaded):
    target = referenced_object(obj, tree.get('m_Script'), carrier, loaded, 'MonoScript')
    return target[1].parse_as_dict() if target else None
