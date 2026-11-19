"""Locate native Player assets and PPtr owners within their actual data directory or main archive."""
from collections import defaultdict
from pathlib import Path

from native_attempt import filesystem_path


def files_for_root(loaded, root, original):
    from UnityPy.files.BundleFile import BundleFile
    from UnityPy.files.SerializedFile import SerializedFile

    files = defaultdict(list)
    pack_path = root + '/data.unity3d'
    packs = [(name, top) for name, (_, top) in loaded.items() if name.casefold() == pack_path.casefold()]
    loose_manager = root + '/globalgamemanagers'
    if packs or filesystem_path(Path(original) / pack_path).is_file():
        # A broken main archive or competing loose Player must not grant authority to a spare file.
        if (len(packs) != 1 or not isinstance(packs[0][1], BundleFile)
                or filesystem_path(Path(original) / loose_manager).is_file()
                or any(name.casefold() == loose_manager.casefold() for name in loaded)):
            return files, True
        carrier, archive = packs[0]
        for member, serialized in archive.files.items():
            if isinstance(serialized, SerializedFile):
                files[member.casefold()].append((carrier, member, serialized))
        return files, True
    for name, (_, serialized) in loaded.items():
        if name.startswith(root + '/') and isinstance(serialized, SerializedFile):
            files[name[len(root) + 1:].casefold()].append((name, '@', serialized))
    return files, False


def target(files, owner, pointer):
    """Keep the serialized file, member and object together when crossing an external PPtr."""
    if not isinstance(pointer, dict):
        return None
    index, oid = pointer.get('m_FileID'), pointer.get('m_PathID')
    resource = owner[2]
    if type(index) is not int or type(oid) is not int or not oid or not 0 <= index <= len(resource.externals):
        return None
    if index:
        path = resource.externals[index - 1].path.replace('\\', '/')
        if ':' in path or any(part in ('', '.', '..') for part in path.split('/')):
            return None
        candidates = files.get(path.casefold(), [])
        if len(candidates) != 1:
            return None
        owner = candidates[0]
    obj = owner[2].objects.get(oid)
    return (owner, obj) if obj is not None else None
