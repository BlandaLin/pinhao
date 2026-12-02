"""Unity serialized assets and UnityFS text round-trips through fixed UnityPy.

Only display data with a reversible binding enters the text workbench. Game
assemblies and scripts are data sources; this adapter never loads or runs them.
"""
from __future__ import annotations

import copy
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import struct
import sys
import tempfile

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination
import asset_overlay
import adapter_overlay
import private_paths
import release_notes
import unity_semantics
from unity_managed_tool import run_json
import unity_localization
import unity_textasset_policy
import unity_textasset_review
from unity_textasset_policy import valid_text, visible_text
import unity_textasset_consumers
import unity_textasset_delimited
import unity_textasset_markup
import unity_uitoolkit
import unity_loose_chapters
from carrier_cache import CarrierCache
from native_attempt import NativeAttempt, filesystem_path

ENGINE = 'Unity'
READY = 'native_unity_asset_roundtrip'
UNITYPY_VERSION = '1.23.0'
TYPE_TREE_VERSION = 'pinhao-mono-schema-v1'
CARRIER_VERSION = 'pinhao-unity-carrier-v1'
_GENERATED_NODES = {}
_SCHEMA_IDENTITIES = {}


class MissingMonoScript(ValueError):
    """A null script reference has no recoverable managed class identity."""

DISPLAY_KEYS = {'text', 'm_text', 'dialogue', 'dialog', 'line', 'message', 'description', 'displayname',
                'display_name', 'title', 'subtitle', 'caption', 'label', 'prompt', 'tooltip', 'speaker', 'name'}
RESOURCE_KEYS = {'id', 'key', 'guid', 'path', 'file', 'filename', 'asset', 'resource', 'prefab', 'icon', 'sprite',
                 'audio', 'sound', 'voice', 'command', 'script', 'expression', 'condition', 'target', 'type'}
LOCALIZATION_NAME = re.compile(r'locali[sz]|dialog|scenario|story|strings|messages|subtitles|translation|language', re.I)
CODE_NAME = re.compile(r'\.(?:cs|js|lua|nani|yarn|ink|shader|cginc|hlsl|sql|xml|html|uss|uxml)$', re.I)
CODE_LINE = re.compile(r'^\s*(?:[@#;]|//|/\*|(?:using|import|class|function|return|if|else|var|let|const)\b)', re.M)
UI_CLASSES = {('UnityEngine.UI', 'Text'), ('TMPro', 'TMP_Text'), ('TMPro', 'TextMeshPro'), ('TMPro', 'TextMeshProUGUI')}
UI_ASSEMBLIES = {'UnityEngine.UI': 'UnityEngine.UI', 'TMPro': 'Unity.TextMeshPro'}
DROPDOWN_CLASSES = {('UnityEngine.UI', 'Dropdown'), ('TMPro', 'TMP_Dropdown')}
INPUT_FIELD_CLASSES = {('UnityEngine.UI', 'InputField'), ('TMPro', 'TMP_InputField')}
REVIEW_KINDS = {'custom_monobehaviour_display_schema_required', 'unity_typetree_adapter_required',
                unity_semantics.CODE_REVIEW_KIND}
REVIEW_BASE_FIELDS = {'m_Name', 'm_EditorClassIdentifier'}
REVIEW_ENGINE_LOGIC_FIELDS = {'m_PersistentCalls', 'm_MethodName', 'm_TargetAssemblyTypeName',
                              'm_ObjectArgumentAssemblyTypeName', 'm_AnimationTriggers',
                              'm_NormalTrigger', 'm_HighlightedTrigger', 'm_PressedTrigger',
                              'm_SelectedTrigger', 'm_DisabledTrigger', 'm_HorizontalAxis',
                              'm_VerticalAxis', 'm_SubmitButton', 'm_CancelButton', 'm_Mode'}
# Callback containers stay traversable because their string arguments may be display text, while
# the serialized event identity below is never display text at any nesting depth.
REVIEW_RECURSIVE_ENGINE_FIELDS = REVIEW_ENGINE_LOGIC_FIELDS - {'m_PersistentCalls', 'm_Mode'}
EVENT_CONTAINER_FIELDS = {'m_OnClick', 'm_OnValueChanged', 'm_PersistentCalls', 'm_Calls', 'm_Arguments',
                          'm_AnimationTriggers'}
# Input and state components store axis names, scene keys and object references. None of their
# strings is display text, so the class identity alone settles the review without model work.
INPUT_STATE_CLASSES = {'StandaloneInputModule', 'TouchInputModule', 'PointerInputModule', 'BaseInputModule',
                       'InputSystemUIInputModule', 'EventSystem', 'EventTrigger', 'GraphicRaycaster',
                       'PhysicsRaycaster', 'Physics2DRaycaster', 'CanvasScaler'}
# Non-text standard-framework widgets only prefilter inside Unity's own assemblies. A business
# assembly may legitimately define a class with the same name and must keep its review path.
FRAMEWORK_ASSEMBLY = re.compile(r'^(?:UnityEngine(?:\.[^.]+)*|Unity\.(?:TextMeshPro|InputSystem|Localization|'
                                r'Services(?:\.[^.]+)?|VisualScripting(?:\.[^.]+)?))$', re.I)
FRAMEWORK_SHELL_CLASSES = {'Button', 'GUISkin', 'CanvasScaler', 'GraphicRaycaster', 'EventSystem', 'EventTrigger',
                           'PhysicsRaycaster', 'Physics2DRaycaster', 'InputSystemUIInputModule',
                           'StandaloneInputModule', 'TouchInputModule', 'PointerInputModule', 'BaseInputModule',
                           'Toggle', 'Slider', 'Scrollbar', 'ScrollRect', 'Selectable', 'Mask', 'RectMask2D',
                           'AspectRatioFitter', 'ContentSizeFitter', 'GridLayoutGroup', 'HorizontalLayoutGroup',
                           'VerticalLayoutGroup', 'LayoutElement', 'CanvasGroup', 'Image', 'RawImage',
                           'Shadow', 'Outline'}
# Engine-internal fields carry identity, tags, layers and serialized bindings, never display text.
PREFILTER_IGNORED_FIELDS = REVIEW_BASE_FIELDS | REVIEW_ENGINE_LOGIC_FIELDS | {
    'm_TagString', 'm_Layer', 'm_Icon', 'm_Sprite', 'm_Script', 'm_ClassName',
    'm_AssemblyName', 'm_Namespace', 'm_CachedPtr', 'm_ObjectHideFlags', 'm_SelectionColor'}
PREFILTERED_NO_TEXT = 'prefiltered_no_text'


def unitypy():
    root = Path(__file__).resolve().parents[2]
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


def bundled_chapters(game, roots, sites, issues, helpers, attempt):
    owners = {}
    for site in sites:
        root, anchor, literal = site['dataRoot'], site.get('anchor'), site.get('relativePath')
        if root not in roots:
            continue
        relative = ''
        if isinstance(literal, str) and literal and anchor in ('dataPath', 'streamingAssetsPath'):
            name = literal.replace('\\', '/')
            if not name.startswith('/') and ':' not in name and '\0' not in name:
                base = root if anchor == 'dataPath' else root + '/StreamingAssets'
                relative = posixpath.normpath(posixpath.join(base, name))
        detail = None
        if not relative or relative in ('.', '..') or relative.startswith('../') or private_paths.excluded(relative):
            detail = '章节加载位置需要运行时确认。'
        else:
            try:
                path = helpers.clean_path(destination(game, relative))
                if path.is_file() and carrier_kind(path) == 'UnityFS':
                    actual = path.resolve().relative_to(game.resolve())
                    if actual.parts[0] in roots and actual.parts[0] != root:
                        detail = '章节位置属于其他 Unity 玩家目录。'
                    else:
                        owners.setdefault(actual.as_posix(), set()).add(root)
                else:
                    detail = '该位置缺少可读取的本地 UnityFS 章节包。'
            except (ValueError, OSError):
                detail = '该位置未能确认为可独立读取的游戏内常规文件。'
        if detail:
            message = f"{site['method']}（{relative or '动态路径'}）：{detail}"
            issues.append({'file': site['assemblyFile'], 'kind': 'unity_local_bundle_load', 'category': 'extraction-failure',
                           'detail': message})
            key = f"{site['assemblyFile']}:{site['method']}:{site['offset']}"
            attempt.resource(key, file=site['assemblyFile'], phase='locate_bundle', status='failed',
                             error={'code': 'UNITY_LOCAL_BUNDLE_UNRESOLVED', 'message': message})
    return {rel: sorted(values) for rel, values in owners.items()}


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


def schema_files(game, carrier, context=None):
    root = unity_semantics.managed_root(carrier, context)
    if not root:
        return []
    managed = Path(game) / root / 'Managed'
    return sorted(managed.glob('*.dll')) if managed.is_dir() else []


def schema_executable():
    root = Path(__file__).resolve().parents[2]
    candidates = [Path(os.environ['PINHAO_UNITY_SCHEMA'])] if os.environ.get('PINHAO_UNITY_SCHEMA') else []
    candidates.extend((root / 'local/dependencies/unity-schema/Pinhao.UnitySchema.exe',
                       Path(__file__).parent.parent / 'dependencies/unity-schema/Pinhao.UnitySchema.exe'))
    executable = next((path for path in candidates if path.is_file()), None)
    if executable is None:
        raise ValueError('Prepare the fixed Mono Unity schema tools')
    return executable


def generated_nodes(obj, script, game, carrier, schema_context=None):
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


def behaviour_header(obj):
    from UnityPy.helpers.Tpk import get_typetree_node
    return obj.read_typetree(get_typetree_node(114, obj.version), check_read=False)


def typed_tree(obj, carrier, loaded, game, schema_context=None, *, script_resolver=None):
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


def readable(text):
    if not valid_text(text):
        return False
    plain = re.sub(r'<[^>]+>|\{[^{}]*\}', '', text).strip()
    if not plain or re.fullmatch(r'[\d\W_]+', plain):
        return False
    if re.search(r'(?i)(?:https?://|^[\w.-]+[/\\]|\.(?:png|jpg|prefab|asset|wav|ogg|mp3|ttf|otf)$)', plain):
        return False
    return True


def json_entries(value, localized=False, path=(), allowed=False):
    entries, _ = unity_textasset_policy.json_entries(value, DISPLAY_KEYS, RESOURCE_KEYS, readable)
    yield from entries


def text_asset_entries(name, text, source_language=None, *, indexed=False):
    if not isinstance(text, str):
        return None, [], 'script_or_binary_textasset'
    try:
        decoded, encoding, bom = formats.decode_source(text.encode('utf-8', 'surrogateescape'))
    except (UnicodeError, ValueError):
        return None, [], 'script_or_binary_textasset'
    binding, entries, issue = decoded_text_entries(name, decoded, source_language=source_language, indexed=indexed)
    if binding:
        binding.update(encoding=encoding, bom=bom)
    return binding, entries, issue


def decoded_text_entries(name, text, source_language=None, *, indexed=False):
    if not valid_text(text) or not text.strip():
        return None, [], 'script_or_binary_textasset'
    localized = bool(LOCALIZATION_NAME.search(name))
    suffix = Path(name).suffix.lower()

    def markup_or(issue):
        entries = [] if suffix in ('.csv', '.tsv') else unity_textasset_markup.parse(text)
        return ({'format': 'markup-spans'}, entries, None) if entries else (None, [], issue)

    if CODE_NAME.search(name):
        if suffix == '.xml':
            return markup_or('script_or_binary_textasset')
        return None, [], 'script_or_binary_textasset'
    if suffix == '.json' or text.lstrip().startswith(('{', '[')):
        try:
            value = core.parse_json(text.encode('utf-8'))
        except (ValueError, UnicodeError):
            return markup_or('unparsed_json_textasset')
        entries, issue = unity_textasset_policy.json_entries(value, DISPLAY_KEYS, RESOURCE_KEYS, readable, source_language)
        return {'format': 'json'}, entries, issue or (None if entries else 'json_display_schema_required')
    first_line = re.match(r'[^\r\n]*', text)[0]
    detected = unity_textasset_policy.table_delimiter(first_line, DISPLAY_KEYS) if indexed and not suffix else None
    table_without_extension = not suffix and localized and any(delimiter in first_line for delimiter in (',', '\t'))
    if suffix in ('.csv', '.tsv') or table_without_extension or detected:
        delimiter = detected or ('\t' if suffix == '.tsv' or table_without_extension and '\t' in first_line else ',')
        try:
            table = unity_textasset_policy.csv_entries(text, delimiter, DISPLAY_KEYS, readable, source_language)
        except (csv.Error, ValueError):
            table = None
        if not table:
            table = None, [], 'csv_display_headers_required'
        if table_without_extension and not detected and not table[1]:
            markup = markup_or(table[2])
            if markup[1]:
                return markup
        return table
    if not (suffix in ('.txt', '.text') or not suffix and localized) or CODE_LINE.search(text) or re.search(r'[{};]|(?:==|=>|:=)', re.sub(r'\{[^{}]*\}|<[^>]*>', '', text)):
        return markup_or('textasset_format_requires_adapter')
    entries = []
    for match in re.finditer(r'[^\r\n]+(?:\r?\n(?!\r?\n)[^\r\n]+)*', text):
        if readable(match[0]):
            entries.append({'path': [match.start(), match.end()], 'source': match[0], 'kind': 'paragraph'})
    unity_textasset_markup.protect_paragraphs(text, entries)
    return {'format': 'txt'}, entries, None if entries else 'empty_textasset'


def at(value, path):
    for step in path:
        value = value[step]
    return value


def put(value, path, text):
    target = value
    for step in path[:-1]:
        target = target[step]
    target[path[-1]] = text


def render_text_asset(original, binding, updates):
    raw = original.encode('utf-8', 'surrogateescape')
    bom = bytes.fromhex(binding.get('bom', ''))
    encoding = binding.get('encoding', 'utf-8')
    decoded = raw[len(bom):].decode(encoding)
    result = render_decoded_text(decoded, binding, updates)
    return (bom + result.encode(encoding)).decode('utf-8', 'surrogateescape')


def render_decoded_text(original, binding, updates):
    kind = binding['format']
    if kind == 'markup-spans':
        return unity_textasset_markup.render(original, updates)
    if kind == 'csv-spans':
        chunks, cursor = [], 0
        for entry, text in sorted(updates, key=lambda pair: pair[0]['span'][0]):
            start, end = entry['span']
            if not cursor <= start <= end <= len(original):
                raise ValueError('Overlapping or invalid Unity spreadsheet cell')
            stream = io.StringIO(newline='')
            quoting = csv.QUOTE_ALL if original[start:end].startswith('"') else csv.QUOTE_MINIMAL
            csv.writer(stream, delimiter=binding['delimiter'], quoting=quoting, lineterminator='\r\n').writerow([text])
            chunks.extend((original[cursor:start], stream.getvalue()[:-2]))
            cursor = end
        chunks.append(original[cursor:])
        return ''.join(chunks)
    if kind == 'json':
        value = core.parse_json(original.encode('utf-8'))
        for entry, text in updates:
            put(value, entry['path'], text)
        return json.dumps(value, ensure_ascii=False, indent=2) + ('\n' if original.endswith('\n') else '')
    if kind == 'csv':
        rows = list(csv.reader(io.StringIO(original, newline=''), delimiter=binding['delimiter'], strict=True))
        for entry, text in updates:
            put(rows, entry['path'], text)
        stream = io.StringIO(newline='')
        csv.writer(stream, delimiter=binding['delimiter'], lineterminator=binding['newline']).writerows(rows)
        result = stream.getvalue()
        return result if binding['finalNewline'] else result[:-len(binding['newline'])]
    result = original
    for entry, text in sorted(updates, key=lambda pair: pair[0]['path'][0], reverse=True):
        start, end = entry['path']
        result = result[:start] + text + result[end:]
    if any('lockedSpans' in entry for entry, _ in updates):
        if unity_textasset_markup.paragraph_structure(original) != unity_textasset_markup.paragraph_structure(result):
            raise ValueError('Unity markup paragraph changed protected structure')
    return result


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


def standard_ui_script(script):
    return bool(script and script.get('m_AssemblyName', '').removesuffix('.dll') == UI_ASSEMBLIES.get(script.get('m_Namespace')))


def framework_assembly(script):
    name = (script or {}).get('m_AssemblyName', '')
    if not isinstance(name, str):
        return False
    if name.lower().endswith('.dll'):
        name = name[:-4]
    return bool(name and FRAMEWORK_ASSEMBLY.match(name))


def framework_shell(script, identity):
    return bool(identity and identity[1] in FRAMEWORK_SHELL_CLASSES and framework_assembly(script))


def engine_metadata_field(path, key):
    """Engine event identity is ignored only where an event container proves its meaning."""
    return key in REVIEW_RECURSIVE_ENGINE_FIELDS or (key == 'm_Mode' and any(step in EVENT_CONTAINER_FIELDS for step in path))


def input_field_body(obj, tree, carrier, loaded, identity):
    text = tree.get('m_Text')
    if not visible_text(text) or tree.get('m_ReadOnly') == 0 or tree.get('m_InputType') == 2:
        return [], None
    if tree.get('m_ContentType') in (7, 8):  # Password and PIN in both input widgets.
        return [], None
    review = 'custom_monobehaviour_display_schema_required'
    if tree.get('m_ReadOnly') != 1 or tree.get('m_InputType') not in (0, 1):
        return [], review
    for field in tree.values():
        calls = field.get('m_PersistentCalls') if isinstance(field, dict) else None
        if isinstance(calls, dict) and calls.get('m_Calls'):
            return [], review
    # UpdateLabel writes the input's own text into the referenced display component.
    target = referenced_object(obj, tree.get('m_TextComponent'), carrier, loaded, 'MonoBehaviour')
    if not target:
        return [], review
    owner, renderer = target
    script = resolve_script(renderer, behaviour_header(renderer), owner, loaded) or {}
    render_type = (script.get('m_Namespace'), script.get('m_ClassName'))
    if render_type not in UI_CLASSES or render_type[0] != identity[0] or not standard_ui_script(script):
        return [], review
    return [{'path': ['m_Text'], 'source': text, 'kind': 'ui_text'}], None


def metadata_path(path, fields):
    pattern = tuple('*' if type(step) is int else step for step in path)
    return any(tuple(field.get('path', ())) == pattern for field in fields)


def prefilter_string_leaves(tree, path=(), metadata_fields=(), shell=False):
    """String leaves of a class family after dropping engine-internal field names."""
    if isinstance(tree, dict):
        for key, value in tree.items():
            if isinstance(key, str):
                if not path and key in PREFILTER_IGNORED_FIELDS:
                    continue
                if path and engine_metadata_field(path, key):
                    continue
                # GUISkin and similar style shells serialize style names as nested m_Name.
                if shell and path and key == 'm_Name':
                    continue
            yield from prefilter_string_leaves(value, path + (key,), metadata_fields, shell)
    elif isinstance(tree, list):
        for index, value in enumerate(tree):
            yield from prefilter_string_leaves(value, path + (index,), metadata_fields, shell)
    elif readable(tree) and not metadata_path(path, metadata_fields):
        yield path, tree


def prefilter_no_text(identity, tree, metadata_fields=(), shell=False):
    """Deterministic no-text verdict for one MonoBehaviour class family.

    Only structural facts are read: serialized field types, engine-internal field names and the
    class identity of input/state/shell components. A class family survives prefiltering (returns
    None) as soon as any string field can hold display text, so this never guesses about semantics.
    """
    if not isinstance(tree, dict):
        return None
    kept = list(prefilter_string_leaves(tree, metadata_fields=metadata_fields, shell=shell))
    name = identity[1] if identity else ''
    if name in INPUT_STATE_CLASSES:
        return 'input-axes' if not kept else None
    if kept:
        return None
    if shell:
        return 'framework-shell-component'
    if metadata_fields and any(metadata_path(path, metadata_fields) for path, _ in review_string_fields(tree)):
        return 'engine-event-type-metadata'
    return 'engine-internal' if next(review_string_fields(tree), None) is not None else 'no-string-fields'


def automatic_display_entries(tree, report):
    if report.get('available') is not True:
        return []
    entries = []
    for usage in report.get('fields', []):
        sites = sorted({use['siteId'] for use in usage.get('uses', []) if use.get('displayOnly') is True})
        if not sites:
            continue
        selected = {'path': usage['path'], 'kind': 'display_text', 'displaySites': sites}
        binding = unity_semantics.bind_field({'fieldUses': report}, selected, None)['displayBinding']
        try:
            values = list(review_expand(tree, usage['path']))
        except ValueError:
            # Managed types also contain nonserialized fields; they are not resource text.
            continue
        for path, text in values:
            if path[0] not in REVIEW_BASE_FIELDS:
                entries.append({'path': path, 'source': text, 'kind': 'display_text', 'displayBinding': binding})
    return entries


def mono_runtime_available(context):
    for relative in (context or {}).get('assemblyFilesSha256', {}):
        if posixpath.basename(relative.replace('\\', '/')) == 'Assembly-CSharp.dll':
            return True
    return False


def native_entries(obj, carrier, loaded, game=None, schema_context=None, *, location=None, element_contexts=None):
    # A base MonoBehaviour projection cannot prove that its custom fields contain no text.
    if obj.type.name == 'MonoBehaviour' and game:
        tree, _ = typed_tree(obj, carrier, loaded, game, schema_context=schema_context)
    else:
        tree = obj.parse_as_dict()
    kind, entries, binding, issue = obj.type.name, [], {'format': 'fields'}, None
    if kind == 'TextAsset':
        context = schema_context or {}
        contracts = context.get('textAssetContracts', {})
        published_tables = context.get('publishedTextAssets', ())
        contract = contracts.get(location)
        if contract:
            binding, entries, issue = unity_textasset_delimited.entries(tree.get('m_Script', ''), contract, visible_text)
        else:
            binding, entries, issue = text_asset_entries(tree.get('m_Name', ''), tree.get('m_Script', ''),
                                                       source_language=context.get('sourceLanguage'), indexed=location in published_tables)
    elif kind == 'TextMesh' and visible_text(tree.get('m_Text')):
        entries = [{'path': ['m_Text'], 'source': tree['m_Text'], 'kind': 'ui_text'}]
    elif kind == 'MonoBehaviour':
        script = resolve_script(obj, tree, carrier, loaded)
        identity = (script.get('m_Namespace'), script.get('m_ClassName')) if script else None
        standard_ui = standard_ui_script(script)
        if unity_uitoolkit.builtin(script, 'VisualTreeAsset'):
            context = schema_context if schema_context is not None else {}
            if 'uiDocumentSources' not in context:
                context['uiDocumentSources'] = unity_uitoolkit.document_sources(loaded, game, context)
            if id(obj) in context['uiDocumentSources']:
                entries, issue = unity_uitoolkit.text_entries(tree, visible_text, element_contexts=element_contexts)
            else:
                issue = 'custom_monobehaviour_display_schema_required'
        elif standard_ui and identity in UI_CLASSES:
            for field in ('m_Text', 'm_text'):
                if visible_text(tree.get(field)):
                    entries.append({'path': [field], 'source': tree[field], 'kind': 'ui_text'})
            if identity[0] == 'TMPro' and not mono_runtime_available(schema_context):
                issue = 'tmp_font_atlas_requires_separate_font_adapter'
        elif standard_ui and identity in INPUT_FIELD_CLASSES:
            entries, issue = input_field_body(obj, tree, carrier, loaded, identity)
        elif standard_ui and identity in DROPDOWN_CLASSES:
            # Both built-in dropdowns serialize OptionDataList -> List<OptionData>.
            wrapper = tree.get('m_Options')
            options = wrapper.get('m_Options') if isinstance(wrapper, dict) else None
            if not isinstance(options, list):
                issue = 'custom_monobehaviour_display_schema_required'
            else:
                for index, option in enumerate(options):
                    label = option.get('m_Text') if isinstance(option, dict) else None
                    if not isinstance(label, str):
                        issue = 'custom_monobehaviour_display_schema_required'
                    elif visible_text(label):
                        entries.append({'path': ['m_Options', 'm_Options', index, 'm_Text'], 'source': label, 'kind': 'ui_text'})
                covered = {tuple(entry['path']) for entry in entries}
                if any(path not in covered for path, _ in prefilter_string_leaves(tree)):
                    issue = 'custom_monobehaviour_display_schema_required'
        elif (identity == ('UnityEngine.Localization.Tables', 'StringTable')
              and script.get('m_AssemblyName', '').removesuffix('.dll') == 'Unity.Localization'):
            binding = {'format': 'unity-string-table'}
            unresolved = []
            entries, issue = unity_localization.entries(tree, visible_text, unresolved=unresolved)
            if unresolved:
                binding['unresolvedSmartEntries'] = unresolved
        else:
            metadata_fields = []
            if game and script and any(path[-1] == 'm_TypeName' for path, _ in prefilter_string_leaves(tree)):
                metadata_fields = unity_semantics.metadata_fields(game, schema_context or {}, carrier, script)
            prefiltered = prefilter_no_text(identity, tree, metadata_fields, shell=framework_shell(script, identity))
            if prefiltered:
                binding = {**binding, 'prefiltered': prefiltered}
                if metadata_fields:
                    binding['metadataFields'] = metadata_fields
                issue = PREFILTERED_NO_TEXT
            else:
                issue = 'custom_monobehaviour_display_schema_required'
                if game and script:
                    declaration = {'assembly': script.get('m_AssemblyName', ''), 'namespace': script.get('m_Namespace', ''),
                                   'className': script.get('m_ClassName', '')}
                    report = unity_semantics.inspect_fields(game, schema_context or {}, carrier, declaration)
                    entries = automatic_display_entries(tree, report)
                    if entries:
                        binding = {'format': 'unity-display-site'}
                        covered = {tuple(entry['path']) for entry in entries}
                        if all(tuple(path) in covered for path, _ in review_string_fields(tree, metadata_fields=metadata_fields)):
                            issue = None
    return tree, binding, entries, issue


def review_string_fields(tree, path=(), metadata_fields=()):
    """Enumerate string leaves without inferring whether a custom field is displayed."""
    if isinstance(tree, dict):
        for key, value in tree.items():
            if isinstance(key, str):
                if not path and (key in REVIEW_BASE_FIELDS or key in REVIEW_ENGINE_LOGIC_FIELDS):
                    continue
                if path and engine_metadata_field(path, key):
                    continue
            yield from review_string_fields(value, path + (key,), metadata_fields)
    elif isinstance(tree, list):
        for index, value in enumerate(tree):
            yield from review_string_fields(value, path + (index,), metadata_fields)
    elif readable(tree) and not metadata_path(path, metadata_fields):
        yield path, tree


def review_related(source, metadata, file, loaded, helpers):
    if file not in metadata['nativeFilesSha256']:
        raise helpers.WorkerError('NATIVE_REVIEW_SOURCE_MISSING', 'Native review carrier is not in the source snapshot')
    def load(rel):
        if rel not in loaded:
            path = helpers.clean_path(destination(source, rel))
            if helpers.digest_file(path) != metadata['nativeFilesSha256'][rel]:
                raise helpers.WorkerError('SOURCE_CHANGED', 'Unity source snapshot changed: ' + rel)
            loaded[rel] = load_carrier(path)
    load(file)
    references = {ref.path.replace('\\', '/').rsplit('/', 1)[-1]
                  for _, member in serialized_files(loaded[file][1]) for ref in member.externals}
    for rel in metadata['nativeFilesSha256']:
        if Path(rel).parent == Path(file).parent and Path(rel).name in references:
            load(rel)


def review_groups(source, metadata, helpers, file=None):
    issues = metadata.get('nativeReviewCatalog') or metadata.get('issues', [])
    assemblies = metadata.get('assemblyFilesSha256', {})
    selected = [issue for issue in issues if issue.get('kind') in REVIEW_KINDS
                and issue.get('object') and issue.get('file') not in assemblies
                and (file is None or issue.get('file') == file)]
    groups, loaded, indexed = {}, {}, {}
    schema_context = {'dataRoots': metadata.get('dataRoots', []), 'bundleDataRoots': metadata.get('bundleDataRoots', {})}
    for rel, digest in metadata.get('assemblyFilesSha256', {}).items():
        if helpers.digest_file(helpers.clean_path(destination(source, rel))) != digest:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Unity schema source snapshot changed: ' + rel)
    for issue in sorted(selected, key=lambda value: (value['file'], value['object'])):
        rel, key = issue['file'], issue['object']
        if rel not in indexed:
            review_related(source, metadata, rel, loaded, helpers)
            indexed[rel] = objects(loaded[rel][1])
        obj = indexed[rel].get(key)
        if obj is None:
            raise helpers.WorkerError('NATIVE_REVIEW_SOURCE_MISSING', 'Unity review object is missing: ' + key)
        tree, nodes, error, script = None, None, None, None
        try:
            if obj.type.name != 'MonoBehaviour':
                raise ValueError('Native field review requires a MonoBehaviour schema')
            tree, nodes = typed_tree(obj, rel, loaded, source, schema_context=schema_context)
            script = resolve_script(obj, tree, rel, loaded)
            if not script:
                raise ValueError('Unity MonoScript identity could not be resolved')
        except Exception as failure:
            error = str(failure)[:300]
        identity = {'assembly': script.get('m_AssemblyName', ''), 'namespace': script.get('m_Namespace', ''),
                    'className': script.get('m_ClassName', '')} if script else {'type': obj.type.name, 'object': key}
        group_id = 'native-review-v1:' + core.sha(rel.encode())[:16] + ':' + core.sha(core.serialized(identity))[:24]
        group = groups.setdefault(group_id, {'id': group_id, 'groupId': group_id, 'file': rel,
                                             'script': identity, '_objects': {}, '_fieldMap': {}, '_errors': []})
        group['_objects'][key] = {'tree': tree, 'nodes': nodes, 'rawHash': core.sha(obj.get_raw_data())}
        if error:
            group['_errors'].append(error)
            continue
        metadata_fields = unity_semantics.metadata_fields(source, metadata, rel, identity)
        if metadata_fields:
            group['metadataFields'] = metadata_fields
        for path, text in review_string_fields(tree, metadata_fields=metadata_fields):
            pattern = tuple('*' if type(step) is int else step for step in path)
            field = group['_fieldMap'].setdefault(pattern, {'path': list(pattern), 'count': 0, 'examples': []})
            field['count'] += 1
            if len(field['examples']) < 3:
                field['examples'].append({'object': key, 'path': list(path), 'value': text[:240],
                                           'truncated': len(text) > 240})
    for group in groups.values():
        group['fieldUses'] = unity_semantics.inspect_fields(source, metadata, group['file'], group['script']) if group['_fieldMap'] else {'available': True, 'fields': []}
        evidence = {'protocol': 'pinhao-native-review-v1', 'file': group['file'], 'script': group['script'],
                    'unityPyVersion': UNITYPY_VERSION, 'typeTreeVersion': TYPE_TREE_VERSION, 'fieldSemanticsVersion': unity_semantics.VERSION,
                    'carrierHash': metadata['nativeFilesSha256'][group['file']],
                    'assemblyHashes': metadata.get('assemblyFilesSha256', {}),
                    'objects': {key: item['rawHash'] for key, item in group['_objects'].items()},
                    'fields': [list(path) for path in sorted(group['_fieldMap'], key=lambda path: core.serialized(path))]}
        group['evidenceHash'] = core.sha(core.serialized(evidence))
        group['objectCount'] = len(group['_objects'])
        group['fields'] = [group['_fieldMap'][path] for path in sorted(group['_fieldMap'], key=lambda path: core.serialized(path))]
        group['status'] = 'blocked' if group['_errors'] else 'pending' if group['fields'] else 'no-text'
        if group['_errors']:
            group['detail'] = '; '.join(dict.fromkeys(group['_errors']))[:600]
        decision = metadata.get('nativeReviewDecisions', {}).get(group['groupId'])
        if decision and decision['evidenceHash'] == group['evidenceHash']:
            group['status'] = 'accepted'
            group['decision'] = decision
    return sorted(groups.values(), key=lambda group: (group['file'], group['groupId']))


def review_public(group):
    result = {key: value for key, value in group.items() if not key.startswith('_')}
    result['fieldCount'] = len(result['fields'])
    result['fields'] = result['fields'][:128]
    result['fieldsTruncated'] = result['fieldCount'] > len(result['fields'])
    return result


def review_expand(tree, pattern, path=()):
    if not pattern:
        if not isinstance(tree, str):
            raise ValueError('A selected native field must contain strings')
        if readable(tree):
            yield list(path), tree
        return
    step, *rest = pattern
    if step == '*':
        if not isinstance(tree, list):
            raise ValueError('Native field * matches array elements')
        for index, item in enumerate(tree):
            yield from review_expand(item, rest, path + (index,))
    elif isinstance(tree, dict) and isinstance(step, str) and step in tree:
        yield from review_expand(tree[step], rest, path + (step,))
    elif isinstance(tree, list) and type(step) is int and 0 <= step < len(tree):
        yield from review_expand(tree[step], rest, path + (step,))
    else:
        raise ValueError('Selected native display field is missing: ' + str(path + (step,)))


def review_entries(group, fields):
    selected, seen = [], set()
    for field in fields:
        pattern = field['path']
        leaf = next((step for step in reversed(pattern) if isinstance(step, str) and step != '*'), '')
        normalized = re.sub(r'([a-z])([A-Z])', r'\1_\2', leaf).lower()
        words = set(normalized.split('_'))
        if not field.get('displayBinding') and (pattern[0] in REVIEW_BASE_FIELDS or any(step in REVIEW_ENGINE_LOGIC_FIELDS for step in pattern) or normalized in RESOURCE_KEYS or words & {'id', 'guid', 'target', 'command', 'expression', 'condition', 'script'}):
            raise ValueError('Resource and logic fields retain their native values: ' + str(pattern))
        matches = 0
        for key, item in group['_objects'].items():
            tree, nodes = item['tree'], item['nodes']
            for path, text in review_expand(tree, pattern):
                matches += 1
                identity = (key, tuple(path))
                if identity in seen:
                    continue
                seen.add(identity)
                flat = None
                if nodes is not None:
                    flat = [{name: getattr(node, name, None) or 0 for name in
                             ('m_Level', 'm_Type', 'm_Name', 'm_ByteSize', 'm_Version', 'm_TypeFlags', 'm_MetaFlag', 'm_Index')}
                            for node in nodes.traverse()]
                selected.append({'object': key, 'name': tree.get('m_Name', ''), 'schema': flat,
                                 'entry': {'path': path, 'source': text, 'kind': field['kind'],
                                           **({'codeOrigin': {'method': item['method'], 'methodToken': item['methodToken'],
                                                              'allocationOffset': item['allocationOffset'], 'elementIndex': path[-1],
                                                              'sourceOffsets': item['sourceOffsets'].get(path[-1], []),
                                                              'fragment': item.get('fragment') is True,
                                                              **({'siteKind': item['siteKind']} if item.get('siteKind') else {})}}
                                              if 'allocationOffset' in item else {}),
                                           **({'displayBinding': field['displayBinding']} if field.get('displayBinding') else {})}})
        if not matches:
            raise ValueError('Selected native display field has no readable strings: ' + str(pattern))
    return selected


def source_context(entry, context, storage=None, element=None):
    """Describe physical positions already qualified by the native display collectors."""
    key = context['object']
    member, _, object_id = key.rpartition(':')
    origin = {'engine': 'unity', 'carrier': context['carrier'], 'member': member, 'objectKey': object_id}
    path = entry['path']
    locator = {'field': path, **{name: entry[name] for name in ('span', 'key', 'line') if name in entry}}
    basis, block, record, ordinal = 'unity-serialized-field', None, path, None
    fields = {}
    if context['type'] == 'ManagedMethod':
        origin.update(member='@', objectKey=key)
        code = entry['codeOrigin']
        fields['method'] = code['method']
        locator.update(code, arrayField=context.get('arrayField'))
        basis, block, ordinal = 'unity-managed-il', [key, context.get('arrayField')], code['elementIndex']
    elif element:
        fields.update(nodePath=element['nodePath'], controlType=element['controlType'])
        locator.update(elementIds=element['elementIds'])
        basis = 'unity-uitoolkit-parent-chain'
        block, record, ordinal = element['elementIds'][:-1], element['elementIds'], path[1]
    elif storage in ('unity-string-table', 'csv-spans'):
        ordinal = path[1] if storage == 'unity-string-table' else path[0]
        basis, block, record = 'unity-native-table', [storage], path[:-1]
    elif storage in ('txt', 'markup-spans'):
        basis, ordinal = 'unity-textasset-span', entry.get('line', path[0])
        if 'line' in entry:
            block, record = ['verified-reader'], [entry['line']]
    else:
        array = next((index for index in range(len(path) - 1, -1, -1) if type(path[index]) is int), None)
        if array is not None:
            block, record, ordinal = path[:array], path[:array + 1], path[array]
    if block is not None:
        fields['blockKey'] = json.dumps(block, ensure_ascii=False, separators=(',', ':'))
    fields['recordKey'] = json.dumps(record, ensure_ascii=False, separators=(',', ':'))
    if ordinal is not None:
        fields['ordinal'] = ordinal
    facts = {field: {'basis': basis, 'locator': locator} for field in fields}
    facts['origin'] = {'basis': basis, 'locator': origin}
    if entry.get('syntax') == 'unity_smart' and entry.get('branch'):
        fields['formatBranch'] = {'type': 'plural', 'label': entry['branch']}
        facts['formatBranch'] = {'basis': 'unity-smart-plural', 'locator': locator}
    return {'origin': origin, **fields, 'facts': facts}


def collect_display_entry(collector, file, index, entry, context, syntax, issues, *, sync_sites=None,
                          storage=None, element=None):
    if 'native_source_context' not in context and context.get('object'):
        context = {**context, 'native_source_context': source_context(entry, context, storage, element)}
    try:
        ident = collector.add(file, ['entries', index, 'source'], entry['source'], entry['kind'], context, syntax,
                              locked_spans=entry.get('lockedSpans', ()))
    except formats.SourceControlError as error:
        issues.append({'file': context['carrier'], **({'object': context['object']} if 'object' in context else {}),
                       'field': entry['path'],
                       'kind': 'unity_display_controls_require_review', 'category': 'extraction-failure',
                       'detail': '此条显示文字的控制符无法安全写回，已保留原文。' + str(error),
                       **{key: entry[key] for key in ('language', 'key', 'branch') if key in entry}})
        return
    display = entry.get('displayBinding')
    if ident and display:
        sites = display['sites'] if sync_sites is None else sync_sites
        if not sites:
            return
        collector.units[ident]['sync_group'] = 'unity-display-' + core.sha(core.serialized([
            display['assemblyFile'], sorted(sites), entry['source']]))[:24]


def collect_code_display_entries(collector, metadata, groups, helpers):
    import native_review
    for group in groups:
        if group.get('verifiedDisplayInputs') is not True:
            continue
        fields = [{'path': field['path'], 'kind': 'dialogue', 'displaySites': sorted({
            use['siteId'] for usage in group['fieldUses']['fields'] if usage['path'] == field['path']
            for use in usage['uses'] if use.get('displayOnly') is True})} for field in group['fields']]
        fields = [field for field in fields if field['displaySites']]
        if not fields:
            continue
        decision = native_review.decision_for(group, {
            'groupId': group['groupId'], 'evidenceHash': group['evidenceHash'],
            'disposition': 'display', 'fields': fields,
            'reason': 'Managed IL proves isolated display consumers for these complete literal sentences; source arrays and business consumers retain their original values.'}, helpers)
        metadata.setdefault('nativeReviewDecisions', {})[group['groupId']] = decision
        additions = review_entries(group, [unity_semantics.bind_field(group, field, helpers) for field in decision['fields']])
        by_object = {}
        for item in additions:
            by_object.setdefault(item['object'], []).append(item)
        for obj_key, items in by_object.items():
            virtual = '__unity_review__/' + hashlib.sha256((group['file'] + '\0' + obj_key).encode()).hexdigest()[:24] + '.json'
            target = destination(collector.root, virtual)
            core.write(target, {'entries': [item['entry'] for item in items]})
            file, _ = collector.document(target)
            metadata['recordMap'][file] = {'carrier': group['file'], 'object': obj_key, 'type': 'ManagedMethod',
                                         'binding': {'format': 'unity-display-site'}, 'reviewGroup': group['groupId']}
            for index, item in enumerate(items):
                entry = item['entry']
                collect_display_entry(collector, file, index, entry,
                              {'carrier': group['file'], 'object': obj_key, 'asset': item['name'],
                               'field': entry['path'], 'type': 'ManagedMethod', 'reviewGroup': group['groupId'],
                               'scene': item['name'], 'method': item['name'], 'arrayField': group['arrayField'],
                               'elementIndex': entry['path'][-1], **entry['codeOrigin']}, 'unity_display', metadata['issues'])


def extract(game, work, info, helpers, args):
    attempt = NativeAttempt(work, ENGINE, helpers, {'name': 'UnityPy', 'version': UNITYPY_VERSION,
                                                  'typeTreeVersion': TYPE_TREE_VERSION})
    try:
        result = _extract(game, work, info, helpers, args, attempt)
        partial = any(row.get('status') == 'failed' for row in attempt.resources.values())
        return {**result, 'nativeAttempt': attempt.finish('partial' if partial else 'complete')}
    except Exception as error:
        attempt.fail(error)
        raise


def _extract(game, work, info, helpers, args, attempt):
    source = helpers.fresh(work.parent / (work.name + '-native-source'), (game, work))
    source.mkdir(parents=True)
    loaded, issues, native_hashes = {}, [], {}
    assemblies = {}
    roots = info.get('dataRoots', [])
    for root in roots:
        for path in schema_files(game, root, info):
            name = path.relative_to(game).as_posix()
            path = helpers.clean_path(path)
            target = destination(source, name)
            filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
            shutil.copyfile(filesystem_path(path), filesystem_path(target))
            assemblies[name] = helpers.digest_file(path)
    reader_report = unity_textasset_consumers.discover(source, assemblies)
    chapter_roots = bundled_chapters(game, roots, reader_report.get('bundleLoads', []), issues, helpers, attempt)
    carriers = dict.fromkeys([*info['carriers'], *sorted(chapter_roots)])
    for rel in carriers:
        attempt.resource(rel, file=rel, phase='load_carrier', status='unexamined')
    for rel in carriers:
        path = helpers.clean_path(destination(game, rel))
        input_hash = helpers.digest_file(path)
        try:
            loaded[rel] = load_carrier(path)
        except Exception as error:
            issues.append({'file': rel, 'kind': 'unity_carrier_adapter_required', 'detail': str(error)[:300]})
            attempt.resource(rel, phase='load_carrier', status='failed', inputSha256=input_hash,
                             error={'code': 'UNITY_CARRIER_UNREADABLE', 'message': str(error)})
            continue
        target = destination(source, rel)
        filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
        shutil.copyfile(filesystem_path(path), filesystem_path(target))
        native_hashes[rel] = input_hash
        attempt.resource(rel, phase='load_carrier', status='extracted_unverified', inputSha256=input_hash,
                         originalPreserved=True)
    collector = formats.Collector(source, ENGINE, 'json', int(args.get('batchSize', 120)))
    records, fonts, prefiltered_groups = {}, [], {}
    published_tables = set()
    reader_bindings = unity_textasset_delimited.resource_bindings(loaded, reader_report, info.get('dataRoots', []), game,
                                                                  published_tables=published_tables, issues=issues,
                                                                  bundle_roots=chapter_roots)
    schema_context = {'playerSourceRoot': game, 'dataRoots': roots, 'bundleDataRoots': chapter_roots, 'assemblyFilesSha256': assemblies, 'sourceLanguage': args.get('sourceLanguage'),
                      'textAssetContracts': reader_bindings, 'publishedTextAssets': published_tables}
    objectless = []
    for rel, (_, top) in sorted(loaded.items()):
        indexed = objects(top)
        if not indexed:
            objectless.append(rel)
        for key, obj in indexed.items():
            if obj.type.name == 'Font':
                try:
                    tree = obj.parse_as_dict()
                    if tree.get('m_FontData') and tree.get('m_FontSize') == 0:
                        fonts.append({'carrier': rel, 'object': key})
                    else:
                        issues.append({'file': rel, 'object': key, 'kind': 'static_or_external_font_requires_adapter'})
                except Exception:
                    issues.append({'file': rel, 'object': key, 'kind': 'font_typetree_required'})
                continue
            if obj.type.name not in ('TextAsset', 'TextMesh', 'MonoBehaviour'):
                continue
            element_contexts = {}
            try:
                tree, binding, entries, issue = native_entries(obj, rel, loaded, source, schema_context=schema_context,
                                                              location=(rel, key), element_contexts=element_contexts)
            except MissingMonoScript as error:
                issues.append({'file': rel, 'object': key, 'kind': 'unity_missing_script_reference', 'category': 'info',
                               'detail': str(error), 'originalBytesRetained': True, 'textContentsVerified': False})
                attempt.resource(rel + ':' + key, file=rel, object=key, phase='read_object', status='failed',
                                 error={'code': 'UNITY_SCRIPT_REFERENCE_MISSING', 'message': str(error)})
                continue
            except Exception as error:
                issues.append({'file': rel, 'object': key, 'kind': 'unity_typetree_adapter_required', 'detail': str(error)[:300]})
                attempt.resource(rel + ':' + key, file=rel, object=key, phase='read_object', status='failed',
                                 error={'code': 'UNITY_TYPETREE_REQUIRED', 'message': str(error)})
                continue
            if issue == PREFILTERED_NO_TEXT:
                # One auditable record per class family: it keeps the carrier, the reason and the
                # object count, so a skipped group is never silently dropped from coverage.
                script = resolve_script(obj, tree, rel, loaded) or {}
                signature = (rel, script.get('m_Namespace', ''), script.get('m_ClassName', ''), binding['prefiltered'])
                entry = prefiltered_groups.setdefault(signature, {
                    'file': rel, 'object': key, 'name': tree.get('m_Name', ''), 'kind': PREFILTERED_NO_TEXT,
                    'prefiltered': binding['prefiltered'], 'count': 0,
                    'script': {'assembly': script.get('m_AssemblyName', ''), 'namespace': signature[1], 'className': signature[2]}})
                entry['count'] += 1
                if binding.get('metadataFields'):
                    entry['metadataFields'] = binding['metadataFields']
                continue
            if issue:
                item = {'file': rel, 'object': key, 'name': tree.get('m_Name', ''), 'kind': issue}
                if issue in unity_textasset_review.KINDS:
                    if next(unity_textasset_review.language_fields(tree), None):
                        item.update(category='native-schema', detail=unity_textasset_review.REVIEW_GUIDANCE)
                    else:
                        item.update(kind='unity_language_table_values_unresolved', category='extraction-failure',
                                    detail='表中有语言列，未找到可供原生语言选择提交的正文。')
                if binding and binding.get('unresolvedSmartEntries'):
                    item.update(category='extraction-failure', entries=binding['unresolvedSmartEntries'],
                                detail='Check the original StringTable entry and its SmartFormat formatter.')
                if obj.type.name == 'TextAsset' and reader_report['contracts']:
                    item['readerEvidence'] = {'metadataKey': 'textAssetReaderEvidence',
                                              'contracts': len(reader_report['contracts']),
                                              'qualified': sum(item.get('displayQualified') is True for item in reader_report['contracts'])}
                if issue == 'custom_monobehaviour_display_schema_required':
                    script = resolve_script(obj, tree, rel, loaded)
                    if script:
                        item['script'] = {'assembly': script.get('m_AssemblyName', ''),
                                          'namespace': script.get('m_Namespace', ''), 'className': script.get('m_ClassName', '')}
                issues.append(item)
            if not entries:
                continue
            virtual = '__unity_text__/' + hashlib.sha256((rel + '\0' + key).encode()).hexdigest()[:24] + '.json'
            target = destination(source, virtual)
            core.write(target, {'entries': entries})
            file, _ = collector.document(target)
            records[file] = {'carrier': rel, 'object': key, 'type': obj.type.name, 'binding': binding}
            for index, entry in enumerate(entries):
                display = entry.get('displayBinding') or entry['kind'] in ('ui_text', 'dialogue', 'localized_string')
                syntax = entry.get('syntax') or ('unity_display' if display else 'formatted')
                collect_display_entry(collector, file, index, entry,
                              {'carrier': rel, 'object': key, 'asset': tree.get('m_Name', ''), 'field': entry['path'], 'type': obj.type.name,
                               **{name: entry[name] for name in ('language', 'key', 'branch') if name in entry}}, syntax, issues,
                              storage=binding['format'], element=element_contexts.get(tuple(entry['path'])))
    issues.extend(sorted(prefiltered_groups.values(), key=lambda item: (item['file'], item['script']['className'])))
    streaming = reader_report.get('streamingTables', [])
    loose_hashes = unity_loose_chapters.collect(
        game, collector, records, streaming, roots, assemblies, helpers, issues, collect_display_entry)
    for rel, digest in loose_hashes.items():
        attempt.resource(rel, file=rel, phase='read_chapter', status='extracted_unverified',
                         inputSha256=digest, originalPreserved=True)
    for issue in issues:
        if issue.get('kind') == 'unity_streaming_table_requires_review':
            rel = issue['file']
            attempt.resource(rel, file=rel, phase='read_chapter', status='failed',
                             error={'code': 'UNITY_CHAPTER_TABLE_UNRESOLVED', 'message': issue['detail']})
    handoff = args.get('allowEmpty') is True and (streaming or reader_report.get('bundleLoads'))
    if len(objectless) == len(loaded) and not loose_hashes and not handoff:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Unity resources contain no readable serialized object records')
    source_hashes = {**native_hashes, **assemblies, **loose_hashes}
    fingerprint = core.sha(core.serialized(source_hashes))
    metadata = {'schema': 'pinhao-native-unity-v1', 'engine': ENGINE, 'root': '.', 'sourceFiles': source_hashes,
                'sourceFingerprint': fingerprint, 'nativeSource': str(source), 'recordMap': records,
                'nativeFilesSha256': native_hashes, 'assemblyFilesSha256': assemblies, 'dataRoots': roots, 'bundleDataRoots': chapter_roots,
                'objectlessCarriers': objectless, 'streamingFilesSha256': loose_hashes,
                'fonts': fonts, 'issues': issues, 'unityPyVersion': UNITYPY_VERSION, 'typeTreeVersion': TYPE_TREE_VERSION}
    metadata['textAssetReaderEvidence'] = reader_report
    managed = unity_semantics.code_groups(source, metadata, helpers)
    metadata['issues'] = unity_semantics.code_issues(metadata, managed)
    collect_code_display_entries(collector, metadata, managed, helpers)
    metadata['nativeReviewCatalog'] = copy.deepcopy(metadata['issues'])
    import native_review
    metadata['issues'] = native_review.coverage_issues(metadata, managed)
    issues = metadata['issues']
    if not collector.units and args.get('allowEmpty') is not True:
        raise helpers.WorkerError('NATIVE_TEXT_UNAVAILABLE', 'Unity resources need a display-data schema; inspect TextAsset formats and typetree fields')
    collector.review.extend(issues)
    report = collector.finish(work, allow_empty=args.get('allowEmpty') is True)
    report['review_items'] = len(issues)
    helpers.json_write(work / 'review-required.json', issues)
    helpers.json_write(work / 'extraction-report.json', report)
    helpers.json_write(work / 'technical/product-source.json', metadata)
    helpers.json_write(work / 'image-inventory.json', [])
    helpers.json_write(work / 'dynamic-candidates.json', [])
    manifest, sheets = core.load_work(work)
    rows = [{**row, 'legacyId': row['id'], 'file': manifest['units'][row['id']]['file']} for sheet in sheets.values() for row in sheet['units']]
    return {**report, 'engine': ENGINE, 'workDir': str(work), 'workspaceDir': str(work), 'manifestPath': str(work / 'manifest.json'),
            'sourceFingerprint': fingerprint, 'units': rows, 'reviewItems': issues, 'dynamicCandidates': [], 'images': [],
            'capabilities': helpers.capabilities(ENGINE)}


def source_dependency(source, metadata, relative, expected=None):
    frozen = metadata['sourceFiles'].get(relative)
    if not frozen or expected is not None and expected != frozen:
        return None
    return destination(source, relative), frozen


def encoder_dependencies(executable, libraries):
    # Tool installations may be reached through a dependency-directory junction.
    result = {'encoder:' + executable.name: executable.resolve()}
    for name in libraries:
        result['encoder:' + name] = executable.with_name(name).resolve()
    config = executable.with_name(executable.name + '.config')
    if config.exists():
        result['encoder:' + config.name] = config.resolve()
    return result


def physical_proof(top, readback, indexed, changed):
    modified = {key.rsplit(':', 1)[0] for key in changed}
    decoded = dict(serialized_files(readback))
    for name, file in serialized_files(top):
        if name not in modified and file.reader.bytes != decoded[name].reader.bytes:
            return None
    members = {name: serialized_layout(file) for name, file in serialized_files(top)}
    opaque = {name: core.sha(raw) for name, raw in opaque_members(top).items()}
    protected = {name: core.sha(obj.get_raw_data()) for name, obj in indexed.items() if name not in changed}
    return {'format': 'unity-physical', 'memberNamesSha256': core.sha(core.serialized([sorted(members), sorted(opaque)])),
            'protectedSha256': core.sha(core.serialized([members, opaque, protected])), 'updatedObjects': sorted(changed)}


def physical_encoder(top, sources):
    if not hasattr(top, 'dataflags'):
        return UNITYPY_VERSION
    switches = {top.dataflags & 0x3f, top._block_info_flags & 0x3f}
    if switches - {0, 1, 2, 3} or any(hasattr(item, 'dataflags') for item in top.files.values()):
        return None
    if switches & {2, 3}:
        from lz4.block import _block
        sources['encoder:lz4'] = Path(_block.__file__).resolve()
    if 1 in switches:
        import _lzma
        sources['encoder:lzma'] = Path(_lzma.__file__).resolve()
    return UNITYPY_VERSION


def build_physical(relative, target, updates, metadata, source, load, loaded, schema_context, cache):
    _, top = load(relative)
    indexed, expected, nodes_map = objects(top), {}, {}
    sources = {relative: source_dependency(source, metadata, relative, metadata['nativeFilesSha256'][relative])}
    prepared = []

    def script_resolver(obj, tree, carrier, loaded):
        pointer = tree.get('m_Script')
        if isinstance(pointer, dict) and pointer.get('m_FileID'):
            for name in metadata['nativeFilesSha256']:
                load(name)
        target = referenced_object(obj, pointer, carrier, loaded, 'MonoScript')
        if not target:
            return None
        rel, script = target
        if cache.enabled:
            sources[rel] = source_dependency(source, metadata, rel, metadata['nativeFilesSha256'][rel])
            for path in schema_files(source, carrier, schema_context):
                name = path.relative_to(source).as_posix()
                sources[name] = source_dependency(source, metadata, name, metadata.get('assemblyFilesSha256', {}).get(name))
            try:
                sources.update(encoder_dependencies(schema_executable(), ('AssetsTools.NET.dll', 'AssetsTools.NET.MonoCecil.dll',
                                                                          'Mono.Cecil.dll', 'Mono.Cecil.Rocks.dll')))
            except ValueError:
                sources['encoder:schema'] = None
        return script.parse_as_dict()

    for _, record, translations in updates:
        obj = indexed[record['object']]
        if record.get('reviewSchema'):
            from UnityPy.helpers.TypeTreeNode import TypeTreeNode
            schema = metadata.get('nativeReviewSchemas', {}).get(record['reviewSchema'])
            if not schema or core.sha(core.serialized(schema)) != record['reviewSchema']:
                raise ValueError('Native review type tree identity changed')
            nodes = TypeTreeNode.from_list(schema)
            tree = obj.read_typetree(nodes)
        else:
            tree, nodes = typed_tree(obj, relative, loaded, source, schema_context=schema_context,
                                     script_resolver=script_resolver)
        binding = record['binding']
        reader = binding.get('readerEvidence')
        if reader:
            name = reader.get('assemblyFile')
            digest = reader.get('assemblySha256')
            contracts = metadata.get('textAssetReaderEvidence', {}).get('contracts', [])
            qualified = any(contract.get('displayQualified') is True and contract.get('builderQualified') is True
                            and all(contract.get(key) == value for key, value in reader.items()) for contract in contracts)
            sources[name] = source_dependency(source, metadata, name, digest) if qualified and digest else None
        prepared.append((record, translations, obj, tree, nodes))
    encoder = physical_encoder(top, sources) if cache.enabled else None
    cache_entry = cache.entry('asset:' + relative, sources=sources if encoder and all(sources.values()) else {},
                              inputs=[CARRIER_VERSION, encoder, TYPE_TREE_VERSION, updates])
    if cache_entry.restore(target) is not None:
        return
    for record, translations, obj, tree, nodes in prepared:
        key = record['object']
        binding = record['binding']
        updated = copy.deepcopy(tree)
        if record['type'] == 'TextAsset':
            updated['m_Script'] = render_text_asset(tree['m_Script'], binding, translations)
        elif binding['format'] == 'unity-string-table':
            unity_localization.apply(updated, translations)
        else:
            for entry, text in translations:
                put(updated, entry['path'], text)
        obj.save_typetree(updated, nodes)
        expected[key] = updated
        nodes_map[key] = nodes
    proof = None

    def prove(readback):
        nonlocal proof
        proof = physical_proof(top, readback, indexed, expected)

    raw = save_checked(top, expected, nodes_map, on_verified=prove if cache_entry.key is not None else None)
    filesystem_path(target).write_bytes(raw)
    if proof:
        cache_entry.seal(target, proof, expected_sha256=core.sha(raw))


def streaming_proof(original, readback, binding, updates):
    text, encoding, bom = unity_loose_chapters.decode(original)
    marker = bytes.fromhex(bom)
    # A legacy code page can decode multiple byte forms to one character.
    if marker + text.encode(encoding) != original:
        return None
    protected = hashlib.sha256(marker)
    source_cursor, output_cursor = 0, len(marker)
    if not readback.startswith(marker) or (encoding, bom) != (binding['encoding'], binding['bom']):
        raise ValueError('Unity streaming table encoding changed during build')
    for entry, translated in sorted(updates, key=lambda item: item[0]['span'][0]):
        start, end = entry['span']
        gap = text[source_cursor:start].encode(encoding)
        value = translated.encode(encoding)
        if not readback.startswith(gap + value, output_cursor):
            raise ValueError('Unity streaming table text or protected bytes changed during build')
        protected.update(gap)
        source_cursor, output_cursor = end, output_cursor + len(gap) + len(value)
    tail = text[source_cursor:].encode(encoding)
    if readback[output_cursor:] != tail:
        raise ValueError('Unity streaming table protected tail changed during build')
    protected.update(tail)
    return {'format': 'unity-streaming-table', 'protectedSha256': protected.hexdigest(),
            'updatedCells': [entry['path'] for entry, _ in updates]}


def build_streaming(relative, target, edit, metadata, source, cache):
    virtual, record, updates = edit
    evidence = metadata.get('textAssetReaderEvidence', {})
    readers = [item for item in evidence.get('streamingTables', [])
               if f"{item.get('dataRoot')}/StreamingAssets/{item.get('relativePath')}".casefold() == relative.casefold()]
    original = destination(source, relative)
    sources = {relative: source_dependency(source, metadata, relative, metadata['streamingFilesSha256'][relative])}
    for item in readers:
        name = item.get('assemblyFile')
        sources[name] = source_dependency(source, metadata, name, item.get('assemblySha256'))
    qualified = readers and all(item.get('displayQualified') is True and item.get('assemblySha256') for item in readers)
    cache_entry = cache.entry('streaming:' + relative, sources=sources if qualified and all(sources.values()) else {},
                              inputs=[CARRIER_VERSION, evidence.get('schema'), readers, virtual, record, updates])
    if cache_entry.restore(target) is not None:
        return
    raw = filesystem_path(original).read_bytes()
    if core.sha(raw) != metadata['streamingFilesSha256'][relative]:
        raise ValueError('Unity streaming table changed during build: ' + relative)
    filesystem_path(target).write_bytes(unity_loose_chapters.write_table(raw, record, updates))
    if cache_entry.key is not None:
        readback = filesystem_path(target).read_bytes()
        proof = streaming_proof(raw, readback, record['binding'], updates)
        if proof:
            cache_entry.seal(target, proof, expected_sha256=core.sha(readback))


def build_display(source, output, updates, bindings, metadata, helpers, cache):
    if not cache.enabled:
        return unity_semantics.build(source, output, updates, helpers)
    by_assembly = {}
    for entry, translation in updates:
        binding = entry.get('displayBinding')
        if not binding or binding.get('format') != 'unity-display-site' or binding.get('version') != unity_semantics.VERSION:
            return unity_semantics.build(source, output, updates, helpers)
        by_assembly.setdefault(binding['assemblyFile'], []).append((entry, translation))
    reports = []
    for relative, edits in sorted(by_assembly.items()):
        target = destination(output, relative)
        evidence = bindings[relative]
        assemblies = metadata.get('assemblyFilesSha256', {})
        # The display reader resolves managed references beside its source assembly.
        sources = {name: source_dependency(source, metadata, name, digest) for name, digest in assemblies.items()
                   if posixpath.dirname(name) == posixpath.dirname(relative)}
        try:
            sources.update(encoder_dependencies(unity_semantics.executable(), ('Mono.Cecil.dll',)))
        except ValueError:
            sources = {}
        known = (relative in assemblies and relative in sources and all(sources.values())
                 and all(entry['displayBinding'].get('assemblySha256') == assemblies[relative] for entry, _ in edits)
                 and all(not record.get('reviewGroup') or (decision or {}).get('disposition') == 'display'
                         for record, decision in evidence.values()))
        cache_entry = cache.entry('assembly:' + relative, sources=sources if known else {},
                                  inputs=[CARRIER_VERSION, unity_semantics.VERSION, unity_semantics.CODE_VERSION, evidence, edits])
        proof = cache_entry.restore(target)
        if proof is not None:
            # Keep the managed encoder's report key order in the published artifact.
            try:
                report = json.loads(proof.get('displayValidation', 'null'))
            except (TypeError, ValueError):
                report = None
            if (isinstance(report, dict) and report.get('file') == relative
                    and report.get('originalBusinessIlUnchanged') is True
                    and report.get('sourceAssemblySha256') == assemblies[relative]
                    and report.get('outputSha256') == cache.receipts[-1]['sha256']):
                reports.append(report)
                continue
            cache.receipts.pop()
        report, = unity_semantics.build(source, output, edits, helpers)
        reports.append(report)
        proof = {'format': 'unity-display-assembly', 'displayValidation': core.serialized(report).decode('utf-8')}
        cache_entry.seal(target, proof,
                         expected_sha256=report['outputSha256'])
    return reports


def build(work, editable, output, helpers, *, carrier_cache=None):
    cache = CarrierCache(carrier_cache, 'unity')
    report = core.build(work, editable, output)
    core.verify(work, editable, output)
    metadata = core.read(work / 'technical/product-source.json')
    source = Path(metadata['nativeSource'])
    for rel, digest in metadata['sourceFiles'].items():
        if helpers.digest_file(destination(source, rel)) != digest:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Unity source snapshot changed; extract a new workbench: ' + rel)
    changed, display_updates, display_bindings, loose_updates = {}, [], {}, {}
    for virtual, record in metadata['recordMap'].items():
        before = core.read(work / 'baseline' / virtual)['entries']
        after = core.read(output / virtual)['entries']
        updates = [(entry, translated['source']) for entry, translated in zip(before, after) if entry['source'] != translated['source']]
        if updates:
            if record['type'] == 'StreamingTable':
                loose_updates[record['carrier']] = (virtual, record, updates)
            elif record.get('reviewGroup') or record.get('binding', {}).get('format') == 'unity-display-site':
                display_updates.extend(updates)
                if cache.enabled:
                    decision = metadata.get('nativeReviewDecisions', {}).get(record.get('reviewGroup'))
                    for entry, _ in updates:
                        relative = (entry.get('displayBinding') or {}).get('assemblyFile')
                        display_bindings.setdefault(relative, {})[virtual] = (record, decision)
            else:
                changed.setdefault(record['carrier'], []).append((virtual, record, updates))
    loaded = {}

    def load(relative):
        if relative not in loaded:
            loaded[relative] = load_carrier(destination(source, relative), expected_digest=metadata['nativeFilesSha256'][relative])
        return loaded[relative]

    schema_context = {'dataRoots': metadata.get('dataRoots', []), 'bundleDataRoots': metadata.get('bundleDataRoots', {})}
    for rel in metadata['nativeFilesSha256']:
        original = destination(source, rel)
        target = destination(output, rel)
        filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
        if rel not in changed:
            shutil.copyfile(filesystem_path(original), filesystem_path(target))
            continue
        build_physical(rel, target, changed[rel], metadata, source, load, loaded, schema_context, cache)
    display_reports = build_display(source, output, display_updates, display_bindings, metadata, helpers, cache)
    hashes = {rel: helpers.digest_file(destination(output, rel)) for rel in metadata['nativeFilesSha256']}
    for rel in metadata.get('streamingFilesSha256', {}):
        original = filesystem_path(destination(source, rel))
        target = filesystem_path(destination(output, rel))
        target.parent.mkdir(parents=True, exist_ok=True)
        if rel in loose_updates:
            build_streaming(rel, destination(output, rel), loose_updates[rel], metadata, source, cache)
        else:
            shutil.copyfile(original, target)
        hashes[rel] = helpers.digest_file(target)
    hashes.update({item['file']: item['outputSha256'] for item in display_reports})
    report['files_sha256'].update(hashes)
    report.update(nativeFiles=len(metadata['nativeFilesSha256']) + len(metadata.get('streamingFilesSha256', {})),
                  nativeChangedFiles=len(changed) + len(loose_updates),
                  displayFiles=[item['file'] for item in display_reports], displayValidation=display_reports)
    helpers.json_write(output / 'build-report.json', report)
    return {**report, 'engine': ENGINE, 'buildDir': str(output), 'outputDir': str(output), 'runtimeVerified': False,
            'carrierCacheReceipts': cache.receipts}


def roundtrip(work, helpers):
    metadata = core.read(work / 'technical/product-source.json')
    manifest, _ = core.load_work(work)
    with tempfile.TemporaryDirectory(prefix='pinhao-unity-roundtrip-', dir=work.parent) as temporary:
        output = Path(temporary) / 'data'
        build(work, work / 'technical/row-baseline', output, helpers)
        objectless = set(metadata.get('objectlessCarriers', []))
        for rel, expected in metadata['nativeFilesSha256'].items():
            if helpers.digest_file(destination(output, rel)) != expected:
                raise helpers.WorkerError('ROUNDTRIP_MISMATCH', 'Unity no-change resource readback differs: ' + rel)
            _, top = load_carrier(destination(output, rel))
            # A media-only bundle may be empty at both reads; every carrier must still match its own baseline.
            if bool(objects(top)) != (rel not in objectless):
                raise helpers.WorkerError('ROUNDTRIP_MISMATCH', 'Unity serialized object presence changed: ' + rel)
        for rel, expected in metadata.get('streamingFilesSha256', {}).items():
            if helpers.digest_file(destination(output, rel)) != expected:
                raise helpers.WorkerError('ROUNDTRIP_MISMATCH', 'Unity chapter no-change readback differs: ' + rel)
    return {'engine': ENGINE, 'files': len(metadata['nativeFilesSha256']) + len(metadata.get('streamingFilesSha256', {})),
            'units': len(manifest['units']),
            'byteIdentical': True, 'status': 'nochange_byte_identical', 'runtimeVerified': False}


def apply_font(path, records, font, family, *, max_embedded=1):
    """Embed at most max_embedded copies; a 25MB font must never multiply per object."""
    _, top = load_carrier(path)
    indexed, expected = objects(top), {}
    embedded, skipped = 0, []
    for record in records:
        if embedded >= max_embedded:
            skipped.append(record['object'])
            continue
        obj = indexed[record['object']]
        tree = obj.parse_as_dict()
        if not tree.get('m_FontData') or tree.get('m_FontSize') != 0:
            raise ValueError('Choose a Unity dynamic font with embedded font data')
        updated = copy.deepcopy(tree)
        updated['m_FontData'] = font if isinstance(tree['m_FontData'], bytes) else list(font)
        if 'm_FontNames' in updated:
            updated['m_FontNames'] = [family]
        obj.save_typetree(updated)
        expected[record['object']] = updated
        embedded += 1
    if expected:
        filesystem_path(path).write_bytes(save_checked(top, expected))
    return {'embedded': embedded, 'skipped': skipped}


def font_license_source(font, explicit=None):
    if explicit:
        path = Path(explicit)
        if path.is_file():
            return path
    parent = Path(font).parent
    stem = Path(font).stem
    if stem.startswith('LXGWWenKai'):
        names = ['OFL.txt', 'LXGWWenKai-OFL.txt']
    elif stem.startswith('SourceHanSerif'):
        names = ['SourceHanSerif-OFL.txt']
    elif stem.startswith('SourceHanSans'):
        names = ['SourceHanSans-OFL.txt']
    else:
        names = [stem + '-OFL.txt', stem + '.OFL.txt', stem + '-LICENSE.txt', 'OFL.txt', 'LICENSE.txt', 'LICENSE']
    for name in names:
        candidate = parent / name
        if candidate.is_file():
            return candidate
    return None


def copy_runtime_font(output, data_root, font, args):
    suffix = Path(font).suffix.lower()
    if suffix not in ('.ttf', '.otf'):
        suffix = '.ttf'
    relative = data_root + '/PinHaoFont/PinHaoChinese' + suffix
    target = destination(output, relative)
    filesystem_path(target.parent).mkdir(parents=True, exist_ok=True)
    shutil.copyfile(filesystem_path(font), filesystem_path(target))
    license_relative = None
    license = font_license_source(args.get('fontPath') or font, args.get('fontLicensePath'))
    if license is not None:
        license_relative = data_root + '/PinHaoFont/' + license.name
        shutil.copyfile(filesystem_path(license), filesystem_path(destination(output, license_relative)))
    return relative, license_relative


def mono_assembly_targets(output, metadata):
    targets = []
    for root in metadata.get('dataRoots', []):
        relative = root + '/Managed/Assembly-CSharp.dll'
        path = destination(output, relative)
        if path.is_file():
            targets.append({'root': root, 'relative': relative, 'path': path})
    return targets


RUNTIME_INITIALIZE_FILE = 'RuntimeInitializeOnLoads.json'
RUNTIME_INITIALIZE_IDENTITY = ('assemblyName', 'nameSpace', 'className', 'methodName')
RUNTIME_INITIALIZE_ENTRIES = (
    {'assemblyName': 'Assembly-CSharp', 'nameSpace': 'Pinhao', 'className': 'GeneratedFontFallback',
     'methodName': 'BootstrapBeforeSceneLoad', 'loadTypes': 1, 'isUnityClass': False},
    {'assemblyName': 'Assembly-CSharp', 'nameSpace': 'Pinhao', 'className': 'GeneratedFontFallback',
     'methodName': 'BootstrapAfterSceneLoad', 'loadTypes': 0, 'isUnityClass': False},
)


def register_runtime_initialize_loads(data_root):
    """Register the injected fallback in the player's startup method list.

    Unity 2020+ players only invoke managed [RuntimeInitializeOnLoadMethod] methods
    listed here, even when the attribute is present in Assembly-CSharp.dll. Older
    players have no such file, so absence is skipped without creating one.
    """
    path = Path(data_root) / RUNTIME_INITIALIZE_FILE
    if not filesystem_path(path).is_file():
        return {'status': 'absent', 'file': RUNTIME_INITIALIZE_FILE}
    raw = filesystem_path(path).read_bytes()
    try:
        document = json.loads(raw.decode('utf-8-sig'))
    except (UnicodeError, ValueError) as error:
        return {'status': 'unreadable', 'file': RUNTIME_INITIALIZE_FILE, 'detail': str(error)[:200]}
    entries = document.get('root') if isinstance(document, dict) else None
    if not isinstance(entries, list):
        return {'status': 'unsupported', 'file': RUNTIME_INITIALIZE_FILE}
    known = {tuple(entry.get(key) for key in RUNTIME_INITIALIZE_IDENTITY)
             for entry in entries if isinstance(entry, dict)}
    added = []
    for entry in RUNTIME_INITIALIZE_ENTRIES:
        identity = tuple(entry[key] for key in RUNTIME_INITIALIZE_IDENTITY)
        if identity not in known:
            entries.append(dict(entry))
            known.add(identity)
            added.append(entry['methodName'])
    if added:
        ending = '\r\n' if raw.endswith(b'\r\n') else '\n' if raw.endswith(b'\n') else ''
        text = json.dumps(document, ensure_ascii=False, indent=2) + ending
        filesystem_path(path).write_bytes(text.encode('utf-8-sig' if raw.startswith(b'\xef\xbb\xbf') else 'utf-8'))
    return {'status': 'registered' if added else 'alreadyRegistered', 'file': RUNTIME_INITIALIZE_FILE,
            'entries': len(entries), 'added': added}


def inject_font_fallback(target, helpers):
    assembly = target['path']
    with tempfile.TemporaryDirectory(prefix='.pinhao-font-', dir=filesystem_path(assembly.parent)) as folder:
        patched = assembly.parent / Path(folder).name / assembly.name
        try:
            report = unity_semantics.run(['inject-font-fallback', assembly, patched, assembly.parent])
            if report.get('originalBusinessIlUnchanged') is not True or report.get('typeCount') != 1:
                raise ValueError('Unity 中文回退注入未保持原始业务方法 IL')
            entries = report.get('runtimeInitialize') or []
            if not report.get('runtimeInitializeModule') or not entries or any(entry.get('hasAttribute') is not True for entry in entries):
                raise ValueError('Unity 中文回退注入未写入 RuntimeInitializeOnLoadMethod 特性')
            if helpers.digest_file(patched) != report.get('outputSha256'):
                raise ValueError('Unity 中文回退注入程序集回读不一致')
        except Exception as error:
            return {'status': 'failed', 'detail': str(error)[:300]}
        report['runtimeInitializeRegistry'] = register_runtime_initialize_loads(assembly.parent.parent)
        filesystem_path(patched).replace(filesystem_path(assembly))
        return report


def assembly_replacements(game, built, metadata, report, helpers):
    assemblies = metadata.get('assemblyFilesSha256', {})
    display = report.get('displayFiles', [])
    if not isinstance(display, list) or any(not isinstance(rel, str) or rel not in assemblies for rel in display):
        raise helpers.WorkerError('WRONG_BUILD', 'Display output does not belong to the source managed assemblies')
    build_hashes = report['files_sha256']
    replacements, seen = {}, set()
    for group in (metadata['nativeFilesSha256'], {rel: assemblies[rel] for rel in display},
                  metadata.get('streamingFilesSha256', {})):
        for rel, digest in group.items():
            if rel not in build_hashes or metadata['sourceFiles'].get(rel) != digest or helpers.safe_member(rel) != rel:
                raise helpers.WorkerError('WRONG_BUILD', 'Unity replacement does not belong to the verified source and build: ' + rel)
            if rel in replacements:
                continue
            if rel.casefold() in seen:
                raise helpers.WorkerError('PATH_COLLISION', 'Unity replacements collide on Windows: ' + rel)
            seen.add(rel.casefold())
            original = helpers.clean_path(destination(game, rel))
            if not filesystem_path(original).is_file() or original.resolve().relative_to(game).as_posix() != rel:
                raise helpers.WorkerError('SOURCE_CHANGED', 'Unity replacement source is not a regular file at: ' + rel)
            replacements[rel] = helpers.clean_path(destination(built, rel))
    for rel, digest in build_hashes.items():
        path = replacements.get(rel) or helpers.clean_path(destination(built, rel))
        if not filesystem_path(path).is_file() or helpers.digest_file(path) != digest:
            raise helpers.WorkerError('BUILD_CHANGED', 'Unity build changed; rebuild this revision: ' + rel)
    return replacements


def assemble(args, helpers):
    game = helpers.path_arg(args, 'gameDir')
    work = helpers.path_arg(args, 'workspaceDir', 'workDir')
    built = helpers.path_arg(args, 'buildDir')
    output = helpers.fresh(helpers.path_arg(args, 'outputDir', 'outDir'), (game, work, built))
    metadata = core.read(work / 'technical/product-source.json')
    helpers.source_unchanged(game, metadata)
    report = core.read(built / 'build-report.json')
    if report['manifest_sha256'] != helpers.digest_file(work / 'manifest.json'):
        raise helpers.WorkerError('WRONG_BUILD', 'Choose the Unity build from this workbench revision')
    replacements = assembly_replacements(game, built, metadata, report, helpers)
    filesystem_path(output.parent).mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.pinhao-unity-', dir=filesystem_path(output.parent)) as folder:
        staging = output.parent / Path(folder).name / 'game'
        inventory = assemble_staged(args, helpers, game, built, staging, metadata, report, replacements)
        helpers.fresh(output, (game, work, built))
        try:
            filesystem_path(staging).rename(filesystem_path(output))
        except FileExistsError as error:
            raise helpers.WorkerError('OUTPUT_EXISTS', 'Choose a new output directory') from error
    launchers = inventory['launchers']
    return {**inventory, 'outputDir': str(output), 'reportPath': str(output / 'PinHao-build-report.json'),
            'launchPath': str(output / launchers[0]) if launchers else None}


def assemble_staged(args, helpers, game, built, output, metadata, report, replacements):
    inventory = {'engine': ENGINE, 'copied': 0, 'excluded': [], 'warnings': [], 'runtimeVerified': False,
                 'sourceFingerprint': metadata['sourceFingerprint'],
                 'nativeFiles': len(metadata['nativeFilesSha256']) + len(metadata.get('streamingFilesSha256', {}))}
    reserve_bytes = sum(filesystem_path(source).stat().st_size for source in replacements.values())
    helpers.copy_tree(game, output, inventory, hardlink=False, reserve_bytes=reserve_bytes,
                      replacement_files=replacements if args.get('skipUnityPrecopy', True) else ())
    # The delivery report counts source paths represented in the product, independent of how they were copied.
    inventory['copied'] += inventory['skipped']
    inventory['skipped'] = 0
    for rel, source in replacements.items():
        target = filesystem_path(destination(output, rel))
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(filesystem_path(source), target)
        if helpers.digest_file(target) != report['files_sha256'][rel]:
            raise helpers.WorkerError('BUILD_CHANGED', 'Unity build changed during assembly: ' + rel)
    if report.get('displayValidation'):
        inventory['displayValidation'] = report['displayValidation']
    font = helpers.path_arg(args, 'fontSnapshotPath', 'fontPath') if args.get('fontPath') else None
    if font:
        family = helpers.font_family(font)
        font_bytes = filesystem_path(font).read_bytes()
        mono = mono_assembly_targets(output, metadata)
        font_runtime = False
        injection = None
        font_relative = None
        license_relative = None
        skipped_font_objects = []
        embedded_fonts = 0
        if mono:
            if len(mono) > 1:
                inventory['warnings'].append('Unity 检测到多个 Data 目录，中文回退仅注入第一个 Managed/Assembly-CSharp.dll')
            injection = inject_font_fallback(mono[0], helpers)
            font_runtime = injection.get('status') != 'failed'
            if not font_runtime:
                inventory['warnings'].append('Unity 中文回退注入失败，改用单份静态字体兜底：' + injection['detail'])
        if font_runtime:
            font_relative, license_relative = copy_runtime_font(output, mono[0]['root'], font, args)
            skipped_font_objects = [item['object'] for item in metadata['fonts']]
            if license_relative is None:
                inventory['warnings'].append('Unity 中文字体未找到同级许可证文件')
            inventory['font'] = {'family': family, 'objects': len(metadata['fonts']), 'sha256': helpers.digest_file(font),
                                 'mode': 'runtime-single-external', 'file': font_relative, 'embedded': 0,
                                 'skipped': skipped_font_objects, 'injection': injection, 'license': license_relative}
        else:
            remaining = 1
            for rel in metadata['nativeFilesSha256']:
                records = [item for item in metadata['fonts'] if item['carrier'] == rel]
                if not records:
                    continue
                if remaining <= 0:
                    skipped_font_objects.extend(item['object'] for item in records)
                    continue
                applied = apply_font(destination(output, rel), records, font_bytes, family, max_embedded=remaining)
                embedded_fonts += applied['embedded']
                remaining -= applied['embedded']
                skipped_font_objects.extend(applied['skipped'])
            if not mono:
                inventory['warnings'].append('Unity TMP 中文回退需要 Mono 的 Managed/Assembly-CSharp.dll；当前成品按单份静态字体兜底，TMP 文字可能缺字，请人工处理')
            if metadata['fonts']:
                inventory['font'] = {'family': family, 'objects': len(metadata['fonts']), 'sha256': helpers.digest_file(font),
                                     'mode': 'embedded-static', 'embedded': embedded_fonts, 'skipped': skipped_font_objects}
            else:
                inventory['warnings'].append('Unity font selection requires an embedded dynamic Font; TMP SDF atlases need a Mono runtime font fallback')
    asset_overlay.apply(output, args, helpers, inventory)
    adapter_overlay.apply(output, args, helpers, inventory, baseline_root=built)
    inventory['warnings'].extend(sorted({item['kind'] for item in metadata['issues']}))
    launchers = [rel for rel, _ in helpers.files_in(output) if rel.lower().endswith('.exe') and '/' not in rel
                 and not any(word in rel.lower() for word in ('crash', 'unity', 'install', 'setup'))]
    inventory.update(status='assembled_structurally_checked', launchers=launchers)
    helpers.json_write(output / 'PinHao-build-report.json', inventory)
    if args.get('share', True):
        release_notes.write_instructions(filesystem_path(output), release_notes.SHARING_NOTICE,
                                         '启动原游戏程序即可游玩，汉化文字已回写 Unity 原生资源。', release_notes.NATIVE_CREDITS)
    return inventory
