"""Group native review evidence and bind accepted fields to display entries."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination
import unity_semantics

from .carriers import UNITYPY_VERSION, serialized_files
from .fields import REVIEW_BASE_FIELDS, REVIEW_ENGINE_LOGIC_FIELDS, review_expand, review_string_fields
from .schema import TYPE_TREE_VERSION
from .text_assets import RESOURCE_KEYS

REVIEW_KINDS = {'custom_monobehaviour_display_schema_required', 'unity_typetree_adapter_required',
                unity_semantics.CODE_REVIEW_KIND}


def review_related(source, metadata, file, loaded, helpers, *,
                   load_carrier):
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


def review_groups(source, metadata, helpers, file=None, *,
                  objects, typed_tree, resolve_script, review_related):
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
