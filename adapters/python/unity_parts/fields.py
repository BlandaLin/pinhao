"""Identify display fields in Unity objects and expand reviewed field paths."""
from __future__ import annotations

import posixpath
import re

import unity_semantics
import unity_localization
from unity_textasset_policy import visible_text
import unity_textasset_delimited
import unity_uitoolkit

from .carriers import behaviour_header, referenced_object
from .text_assets import readable, text_asset_entries

UI_CLASSES = {('UnityEngine.UI', 'Text'), ('TMPro', 'TMP_Text'), ('TMPro', 'TextMeshPro'), ('TMPro', 'TextMeshProUGUI')}
UI_ASSEMBLIES = {'UnityEngine.UI': 'UnityEngine.UI', 'TMPro': 'Unity.TextMeshPro'}
DROPDOWN_CLASSES = {('UnityEngine.UI', 'Dropdown'), ('TMPro', 'TMP_Dropdown')}
INPUT_FIELD_CLASSES = {('UnityEngine.UI', 'InputField'), ('TMPro', 'TMP_InputField')}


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


def input_field_body(obj, tree, carrier, loaded, identity, *,
                     resolve_script):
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


def native_entries(obj, carrier, loaded, game=None, schema_context=None, *, location=None, element_contexts=None,
                   typed_tree, resolve_script, input_field_body):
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
