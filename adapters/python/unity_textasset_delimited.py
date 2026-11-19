"""Original-object span bindings for statically qualified delimiter readers."""
from collections import defaultdict
from pathlib import Path
import re

import text_formats as formats
import unity_semantics
import unity_player_files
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


def resource_paths(loaded, *, table_files_only=False, issues=None):
    """Use dereferenced member identity, never a bare pathID or TextAsset name."""
    result = {}
    for carrier, (environment, top) in loaded.items():
        from unity_native import objects
        by_identity = None
        exports = {}
        for path, pointer in getattr(environment, 'container', {}).items():
            if table_files_only and Path(path).suffix.lower() not in ('.csv', '.tsv'):
                continue
            if by_identity is None:
                by_identity = {(id(obj.assets_file), obj.path_id): key for key, obj in objects(top).items()
                               if obj.type.name == 'TextAsset'}
            try:
                obj = pointer.deref() if pointer.m_FileID >= 0 else None
                key = by_identity.get((id(obj.assets_file), obj.path_id)) if obj else None
            except (ValueError, FileNotFoundError, AttributeError, KeyError, IndexError):
                key = None
            _, targets = exports.setdefault(path.replace('\\', '/').casefold(), (path, {}))
            targets[key] = key or f'fileID={pointer.m_FileID}, pathID={pointer.m_PathID}'
        for path, targets in exports.values():
            if len(targets) == 1 and None not in targets:
                result.setdefault((carrier, next(iter(targets))), []).append(path)
            elif issues is not None and Path(path).suffix.lower() in ('.csv', '.tsv'):
                reason = '目录项含无法定位到本包文字对象的引用' if None in targets else '同一目录项指向多个文字对象'
                issues.append({'file': carrier, 'name': path, 'kind': 'bundle_table_reference_requires_review',
                               'category': 'extraction-failure', 'detail': reason + '：' + ' / '.join(sorted(targets.values())[:4])})
    return result


def player_resource_targets(loaded, root, wanted, game):
    """A Player ResourceManager owns Resources.Load keys for this data root."""
    from unity_native import object_key

    files, packed = unity_player_files.files_for_root(loaded, root, game)
    if not packed and not files.get('globalgamemanagers') and not filesystem_path(Path(game) / root / 'globalgamemanagers').is_file():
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
                if wanted is not None and key not in wanted:
                    continue
                resolved = unity_player_files.target(files, manager, pointer)
                location = None
                if resolved and resolved[1].type.name == 'TextAsset':
                    owner, obj = resolved
                    location = (owner[0], object_key(owner[1], obj))
                targets[key].add(location)
        except (ValueError, TypeError, KeyError, AttributeError, EOFError):
            # An incomplete manager cannot establish uniqueness or authorize a bundle substitute.
            return {}
    return targets


def resource_bindings(loaded, report, data_roots, game, *, published_tables=None, issues=None, bundle_roots=None):
    matches = defaultdict(list)
    for root in data_roots:
        contracts = [item for item in report['contracts'] if item['assemblyFile'].split('/', 1)[0] == root
                     and item.get('displayQualified')]
        if not contracts and published_tables is None:
            continue
        owners = {'dataRoots': data_roots, 'bundleDataRoots': bundle_roots or {}}
        scope = {name: value for name, value in loaded.items() if unity_semantics.managed_root(name, owners) == root}
        scoped_report = {'contracts': contracts}
        wanted = {item['resourceKey'].lower() for item in contracts}
        targets = player_resource_targets(scope, root, wanted if published_tables is None else None, game)
        if targets is None:
            targets = defaultdict(set)
            readers = {}
            for location, names in resource_paths(scope, table_files_only=not contracts, issues=issues).items():
                if published_tables is not None and any(Path(name).suffix.lower() in ('.csv', '.tsv') for name in names):
                    published_tables.add(location)
                for name in names if contracts else ():
                    reader = unity_textasset_consumers.match_resource(scoped_report, name)
                    if reader:
                        key = reader['resourceKey'].lower()
                        readers[key] = reader
                        targets[key].add(location)
        else:
            if published_tables is not None:
                from UnityPy.files.BundleFile import BundleFile
                # A chapter bundle publishes its own LoadAsset paths even when the Player
                # also has a Resources.Load directory. Neither directory replaces the other.
                player_archive = (root + '/data.unity3d').casefold()
                bundles = {name: item for name, item in scope.items()
                           if isinstance(item[1], BundleFile) and name.casefold() != player_archive}
                published_tables.update(resource_paths(bundles, table_files_only=True, issues=issues))
                published_tables.update(next(iter(locations)) for locations in targets.values()
                                        if len(locations) == 1 and None not in locations)
            readers = {key: unity_textasset_consumers.match_resource(scoped_report, key, logical_key=True)
                       for key in wanted & targets.keys()}
        for key, locations in targets.items():
            if len(locations) == 1 and None not in locations and readers.get(key):
                matches[next(iter(locations))].append(readers[key])
    return {location: readers[0] for location, readers in matches.items() if len(readers) == 1}
