"""Original-object span bindings for statically qualified delimiter readers."""
from collections import defaultdict
from pathlib import Path
import re

import text_formats as formats
import unity_semantics
import unity_textasset_consumers
from native_attempt import filesystem_path


def entries(original, contract, readable):
    if contract.get('displayQualified') is not True or contract.get('builderQualified') is not True:
        raise ValueError('A delimiter grammar alone is not display authorization')
    count, delimiter = contract['skipFields'], contract['delimiter']
    if type(count) is not int or not 1 <= count <= 32 or not isinstance(delimiter, str) or len(delimiter) != 1 or delimiter in '\r\n':
        raise ValueError('Unsupported delimiter reader contract')
    raw = original.encode('utf-8', 'surrogateescape')
    text, encoding, bom = formats.decode_source(raw)
    result, offset = [], 0
    for number, match in enumerate(re.finditer(r'[^\n]*(?:\n|$)', text), 1):
        line = match[0]
        if not line:
            continue
        body = line[:-2] if line.endswith('\r\n') else line[:-1] if line.endswith('\n') else line
        if not body:
            offset += len(line)
            continue
        cursor = 0
        for _ in range(count):
            position = body.find(delimiter, cursor)
            if position < 0:
                raise ValueError('Delimiter row lacks its proven technical prefix at physical line ' + str(number))
            cursor = position + 1
        value = body[cursor:]
        if readable(value):
            result.append({'path': [offset + cursor, offset + len(body)], 'source': value, 'kind': 'dialogue',
                           'key': body.split(delimiter, 1)[0], 'line': number})
        offset += len(line)
    evidence = {key: contract[key] for key in ('assemblyFile', 'assemblySha256', 'methodToken',
                                                'methodEvidenceSha256', 'proof', 'resourceKey')}
    return {'format': 'txt', 'encoding': encoding, 'bom': bom, 'readerEvidence': evidence}, result, None


def resource_paths(loaded):
    """Use dereferenced member identity, never a bare pathID or TextAsset name."""
    result = {}
    for carrier, (environment, top) in loaded.items():
        from unity_native import objects
        indexed = objects(top)
        by_identity = {(id(obj.assets_file), obj.path_id): key for key, obj in indexed.items()}
        for path, pointer in getattr(environment, 'container', {}).items():
            try:
                obj = pointer.deref()
            except (ValueError, FileNotFoundError, AttributeError):
                continue
            key = by_identity.get((id(obj.assets_file), obj.path_id))
            if key:
                result.setdefault((carrier, key), []).append(path)
    return result


def player_resource_targets(loaded, root, wanted, game):
    """A Player ResourceManager owns Resources.Load keys for this data root."""
    from UnityPy.files.BundleFile import BundleFile
    from UnityPy.files.SerializedFile import SerializedFile
    from unity_native import object_key

    # A compressed Player keeps its manager and external files in a single
    # ArchiveFile. Keep that namespace separate from loose assets and DLC.
    pack_path = root + '/data.unity3d'
    packs = [(name, top) for name, (_, top) in loaded.items() if name.casefold() == pack_path.casefold()]
    loose_manager = root + '/globalgamemanagers'
    files = defaultdict(list)
    if packs or filesystem_path(Path(game) / pack_path).is_file():
        if (len(packs) != 1 or not isinstance(packs[0][1], BundleFile)
                or filesystem_path(Path(game) / loose_manager).is_file()
                or any(name.casefold() == loose_manager.casefold() for name in loaded)):
            return {}
        carrier, archive = packs[0]
        for member, serialized in archive.files.items():
            if isinstance(serialized, SerializedFile):
                files[member.casefold()].append((carrier, member, serialized))
    else:
        for name, (_, serialized) in loaded.items():
            if name.startswith(root + '/') and isinstance(serialized, SerializedFile):
                files[name[len(root) + 1:].casefold()].append((name, '@', serialized))
        if not files.get('globalgamemanagers') and not filesystem_path(Path(game) / loose_manager).is_file():
            return None   # Bundle-only layout with no Player directory.

    managers = files['globalgamemanagers']
    if len(managers) != 1:
        return {}
    manager = managers[0]
    serialized = manager[2]
    objects = [obj for obj in serialized.objects.values() if obj.type.name == 'ResourceManager']
    targets = defaultdict(set)
    for obj in objects:
        try:
            rows = obj.parse_as_dict()['m_Container']
        except Exception:
            # UnityPy can raise format-specific exceptions for a truncated or stripped tree.
            return {}
        try:
            for path, pointer in rows:
                key = path.lower()
                if key not in wanted:
                    continue
                file_id, path_id = pointer['m_FileID'], pointer['m_PathID']
                owner = manager if file_id == 0 else None
                if 0 < file_id <= len(serialized.externals):
                    reference = serialized.externals[file_id - 1].path.replace('\\', '/')
                    # Only an unambiguous external in the manager's own namespace qualifies.
                    if all(part not in ('', '.', '..') for part in reference.split('/')) and ':' not in reference:
                        owners = files[reference.casefold()]
                        if len(owners) == 1:
                            owner = owners[0]
                target = owner[2].objects.get(path_id) if owner and path_id else None
                location = (owner[0], object_key(owner[1], target)) if target and target.type.name == 'TextAsset' else None
                targets[key].add(location)
        except (ValueError, TypeError, KeyError, AttributeError, EOFError):
            # An incomplete manager cannot establish uniqueness or authorize a bundle substitute.
            return {}
    return targets


def resource_bindings(loaded, report, data_roots, game):
    matches = defaultdict(list)
    for root in data_roots:
        contracts = [item for item in report['contracts'] if item['assemblyFile'].split('/', 1)[0] == root
                     and item.get('displayQualified')]
        if not contracts:
            continue
        scope = {name: value for name, value in loaded.items()
                 if unity_semantics.managed_root(name, {'dataRoots': data_roots}) == root}
        scoped_report = {'contracts': contracts}
        wanted = {item['resourceKey'].lower() for item in contracts}
        targets = player_resource_targets(scope, root, wanted, game)
        if targets is None:
            targets = defaultdict(set)
            readers = {}
            for location, names in resource_paths(scope).items():
                for name in names:
                    reader = unity_textasset_consumers.match_resource(scoped_report, name)
                    if reader:
                        key = reader['resourceKey'].lower()
                        readers[key] = reader
                        targets[key].add(location)
        else:
            readers = {key: unity_textasset_consumers.match_resource(scoped_report, key, logical_key=True)
                       for key in targets}
        for key, locations in targets.items():
            if len(locations) == 1 and None not in locations and readers.get(key):
                matches[next(iter(locations))].append(readers[key])
    return {location: readers[0] for location, readers in matches.items() if len(readers) == 1}
