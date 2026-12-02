"""Recover stripped MonoBehaviour type trees and cache their assembly identities."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path

import unity_semantics
from unity_managed_tool import run_json

from .carriers import behaviour_header

TYPE_TREE_VERSION = 'pinhao-mono-schema-v1'
_GENERATED_NODES = {}
_SCHEMA_IDENTITIES = {}


class MissingMonoScript(ValueError):
    """A null script reference has no recoverable managed class identity."""


def schema_files(game, carrier, context=None):
    root = unity_semantics.managed_root(carrier, context)
    if not root:
        return []
    managed = Path(game) / root / 'Managed'
    return sorted(managed.glob('*.dll')) if managed.is_dir() else []


def schema_executable():
    root = Path(__file__).resolve().parents[3]
    candidates = [Path(os.environ['PINHAO_UNITY_SCHEMA'])] if os.environ.get('PINHAO_UNITY_SCHEMA') else []
    candidates.extend((root / 'local/dependencies/unity-schema/Pinhao.UnitySchema.exe',
                       Path(__file__).parents[2] / 'dependencies/unity-schema/Pinhao.UnitySchema.exe'))
    executable = next((path for path in candidates if path.is_file()), None)
    if executable is None:
        raise ValueError('Prepare the fixed Mono Unity schema tools')
    return executable


def generated_nodes(obj, script, game, carrier, schema_context=None, *,
                    schema_files, schema_executable):
    from UnityPy.helpers.TypeTreeNode import TypeTreeNode
    from UnityPy.helpers.Tpk import get_typetree_node
    scope_key = (os.path.abspath(game), unity_semantics.managed_root(carrier, schema_context), obj.assets_file.unity_version, TYPE_TREE_VERSION)
    cached = schema_context.get(scope_key) if schema_context is not None else None
    if cached is None:
        files = schema_files(game, carrier, schema_context)
        if not files:
            raise ValueError('Unity managed assemblies are required to recover this stripped type tree')
        file_state = []
        for path in files:
            stat = path.stat()
            file_state.append((path.name, stat.st_size, stat.st_mtime_ns))
        state = (str(Path(game).resolve()), *scope_key[1:3], tuple(file_state), TYPE_TREE_VERSION)
        if state not in _SCHEMA_IDENTITIES:
            signatures = []
            for path in files:
                digest = hashlib.sha256()
                with path.open('rb') as stream:
                    for block in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(block)
                signatures.append((path.name, digest.hexdigest()))
            _SCHEMA_IDENTITIES[state] = (*state[:3], tuple(signatures), TYPE_TREE_VERSION)
        identity = _SCHEMA_IDENTITIES[state]
        if schema_context is not None:
            schema_context[scope_key] = (files, identity)
    else:
        files, identity = cached
    script_id = (script.get('m_AssemblyName', ''), script.get('m_Namespace', ''), script.get('m_ClassName', ''))
    key = (identity, script_id)
    if key not in _GENERATED_NODES:
        children = run_json(schema_executable(), [files[0].parent, *script_id, obj.assets_file.unity_version], expected_type=list)
        if len(children) > 100000:
            raise ValueError('Unity Mono schema result exceeds its node limit')
        base = get_typetree_node(114, obj.version)
        flat = [{name: getattr(node, name, None) or 0 for name in
                 ('m_Level', 'm_Type', 'm_Name', 'm_ByteSize', 'm_Version', 'm_TypeFlags', 'm_MetaFlag', 'm_Index')}
                for node in base.traverse()]
        _GENERATED_NODES[key] = TypeTreeNode.from_list(flat + children)
    return _GENERATED_NODES[key]


def typed_tree(obj, carrier, loaded, game, schema_context=None, *, script_resolver=None,
               generated_nodes, resolve_script):
    tree = None
    try:
        tree = obj.parse_as_dict()
    except Exception:
        if obj.type.name != 'MonoBehaviour':
            raise
    base_fields = {'m_GameObject', 'm_Enabled', 'm_Script', 'm_Name', 'm_ObjectHideFlags',
                   'm_EditorHideFlags', 'm_EditorClassIdentifier', 'm_PrefabParentObject', 'm_PrefabInternal'}
    if obj.type.name != 'MonoBehaviour' or tree is not None and set(tree) - base_fields:
        return tree, None
    # The built-in base schema reads PPtr using the resource's byte order/version.
    # It avoids guessing m_Script offsets or dropping its external file identity.
    base = tree if tree is not None and 'm_Script' in tree else behaviour_header(obj)
    pointer, serialized = base.get('m_Script', {}), getattr(obj, 'serialized_type', None)
    if pointer.get('m_FileID') == pointer.get('m_PathID') == 0 and serialized is not None \
            and getattr(serialized, 'script_type_index', None) == -1 \
            and getattr(serialized, 'script_id', None) is not None and not any(serialized.script_id) \
            and getattr(serialized, 'old_type_hash', None) is not None and not any(serialized.old_type_hash):
        raise MissingMonoScript('Null MonoScript reference and empty serialized script identity; original object bytes are retained, text contents remain unverified')
    script = (script_resolver or resolve_script)(obj, base, carrier, loaded)
    if not script:
        raise ValueError('Unity MonoScript reference requires an unambiguous carrier/member/fileID/pathID binding')
    nodes = generated_nodes(obj, script, game, carrier, schema_context=schema_context)
    return obj.read_typetree(nodes), nodes
