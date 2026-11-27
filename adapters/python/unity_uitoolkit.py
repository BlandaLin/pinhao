"""Player scene UIDocument references and legacy UI Toolkit UXML attribute bags."""
from collections import defaultdict
import re

import unity_player_files

NAMESPACE = 'UnityEngine.UIElements'
CLASS_PREFIX = NAMESPACE + '.'
REVIEW = 'custom_monobehaviour_display_schema_required'


def builtin(script, name):
    return bool(script and script.get('m_Namespace') == NAMESPACE and script.get('m_ClassName') == name
                and script.get('m_AssemblyName', '').removesuffix('.dll') == 'UnityEngine.UIElementsModule')


def document_sources(loaded, game, context):
    """Resolve sourceAsset inside one Player data directory or its own compressed Player archive."""
    from unity_native import behaviour_header, typed_tree

    selected = set()
    for data_root in context.get('dataRoots', []):
        files, _ = unity_player_files.files_for_root(loaded, data_root, context.get('playerSourceRoot', game))
        for name, owners in files.items():
            if not re.fullmatch(r'level\d+', name) or len(owners) != 1:
                continue
            scene_owner = owners[0]
            carrier, _, scene = scene_owner
            for doc in scene.objects.values():
                if doc.type.name != 'MonoBehaviour':
                    continue
                try:
                    header = behaviour_header(doc)
                    script = unity_player_files.target(files, scene_owner, header.get('m_Script'))
                    if not script or script[1].type.name != 'MonoScript' or not builtin(script[1].parse_as_dict(), 'UIDocument'):
                        continue
                    tree, _ = typed_tree(doc, carrier, loaded, game, context)
                    target = unity_player_files.target(files, scene_owner, tree.get('sourceAsset'))
                    if target and target[1].type.name == 'MonoBehaviour':
                        tree_owner, tree_obj = target
                        script = unity_player_files.target(files, tree_owner, behaviour_header(tree_obj).get('m_Script'))
                        if script and script[1].type.name == 'MonoScript' and builtin(script[1].parse_as_dict(), 'VisualTreeAsset'):
                            selected.add(id(tree_obj))
                except Exception:
                    # The main extraction pass reports unreadable components individually.
                    continue
    return selected


def text_entries(tree, visible_text, *, element_contexts=None):
    """Follow the clone hierarchy; map only the built-in text trait to its stored value."""
    elements = tree.get('m_VisualElementAssets')
    if not isinstance(elements, list):
        return [], REVIEW
    children = defaultdict(list)
    ids = set()
    for index, element in enumerate(elements):
        if not isinstance(element, dict):
            return [], REVIEW
        key, parent = element.get('m_Id'), element.get('m_ParentId')
        if type(key) is not int or type(parent) is not int or key == 0 or key in ids:
            return [], REVIEW
        ids.add(key)
        children[parent].append(index)
    if len(children[0]) != 1:
        return [], REVIEW
    root = elements[children[0][0]]
    if root.get('m_FullTypeName') != CLASS_PREFIX + 'UXML':
        return [], REVIEW
    entries = []
    issue = REVIEW if tree.get('m_TemplateAssets') else None
    pending = [(index, (root['m_Id'],)) for index in reversed(children[root['m_Id']])]
    while pending:
        index, parents = pending.pop()
        element = elements[index]
        if element.get('m_SkipClone'):
            continue
        if element.get('m_SerializedData'):
            issue = REVIEW
            continue
        kind = element.get('m_FullTypeName')
        if kind not in (CLASS_PREFIX + 'Button', CLASS_PREFIX + 'Label', CLASS_PREFIX + 'TextElement',
                        CLASS_PREFIX + 'VisualElement', CLASS_PREFIX + 'ScrollView'):
            issue = REVIEW
            continue
        chain = (*parents, element['m_Id'])
        pending.extend((child, chain) for child in reversed(children[element['m_Id']]))
        if kind in (CLASS_PREFIX + 'VisualElement', CLASS_PREFIX + 'ScrollView'):
            continue
        props = element.get('m_Properties')
        if not isinstance(props, list) or len(props) % 2 or not all(isinstance(s, str) for s in props):
            issue = REVIEW
            continue
        names = props[::2]
        if len(set(names)) != len(names):
            issue = REVIEW
            continue
        path = ['m_VisualElementAssets', index]
        if 'text' in names:
            value_index = names.index('text') * 2 + 1
            path.extend(['m_Properties', value_index])
            value = props[value_index]
        elif 'text' not in props:
            # VisualElementAsset.OnAfterDeserialize migrates m_Text only when the bag lacks "text".
            path.append('m_Text')
            value = element.get('m_Text')
        else:
            continue
        if visible_text(value):
            entries.append({'path': path, 'source': value, 'kind': 'ui_text'})
            if element_contexts is not None:
                element_contexts[tuple(path)] = {'nodePath': '/' + '/'.join(map(str, chain)),
                                                 'controlType': kind, 'elementIds': list(chain)}
    return entries, issue
