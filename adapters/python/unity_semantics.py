"""Bound native fields to evidence-backed display consumers without changing identity values."""
from __future__ import annotations

from collections import Counter
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import subprocess

from unity_managed_tool import run_json

VERSION = 'pinhao-unity-display-sites-v2'
_REPORTS = {}
CODE_VERSION = 'pinhao-unity-code-text-v1'
CODE_REVIEW_KIND = 'managed_code_display_schema_required'
_CODE_REPORTS = {}
METADATA_VERSION = 'pinhao-unity-event-metadata-v1'
_METADATA_REPORTS = {}
# Framework modules ship managed code, but their strings are engine/runtime metadata, not story text.
FRAMEWORK_ASSEMBLY = re.compile(r'^(?:UnityEngine(?:\.[^.]+)*|Unity\.(?:TextMeshPro|InputSystem|Localization|'
                                r'Services(?:\.[^.]+)?|VisualScripting(?:\.[^.]+)?)|System(?:\.[^.]+)?|mscorlib|'
                                r'Mono(?:\.[^.]+)?|netstandard)$', re.I)


def business_assembly(name):
    if not isinstance(name, str) or not name:
        return False
    base = PurePosixPath(name.replace('\\', '/')).name
    if base.lower().endswith('.dll'):
        base = base[:-4]
    return bool(base) and not FRAMEWORK_ASSEMBLY.match(base)


def fragment_group(relative, expected, fragment, decisions):
    """Project one proven dynamic display literal into the managed-code review shape."""
    import rpgmaker as core
    from unity_native import readable
    source = fragment.get('source')
    if fragment.get('displayOnly') is not True or not isinstance(source, str) or not readable(source):
        return None
    identity = {'candidateType': 'managed-code', 'producerKind': 'dynamic-fragment',
                'method': fragment.get('method'), 'siteId': fragment.get('siteId'),
                'codeSemanticsVersion': CODE_VERSION}
    group_id = 'native-review-v1:' + core.sha(relative.encode())[:16] + ':' + core.sha(core.serialized(identity))[:24]
    method = fragment.get('method') or ''
    token, offset = fragment.get('methodToken'), fragment.get('offset')
    object_key = 'method:' + str(token) + ':fragment:' + str(offset)
    site = {'siteId': fragment['siteId'], 'siteKind': fragment.get('siteKind'), 'method': method,
            'offset': offset, 'display': True, 'displayOnly': True, 'unresolvedOrBusinessUse': False,
            'calls': fragment.get('calls', []), 'receivers': fragment.get('receivers', [])}
    objects = {object_key: {'tree': {'m_Name': method, 'sentences': [source]}, 'nodes': None,
                            'rawHash': core.sha(core.serialized(fragment)), 'method': method,
                            'methodToken': token, 'allocationOffset': offset,
                            'sourceOffsets': {0: [offset]}, 'fragment': True, 'siteKind': site['siteKind']}}
    evidence = {'protocol': CODE_VERSION, 'file': relative, 'assemblySha256': expected,
                'identity': identity, 'objects': {name: item['rawHash'] for name, item in objects.items()}}
    declaring = method.rsplit('::', 1)[0].rsplit(' ', 1)[-1]
    group = {'id': group_id, 'groupId': group_id, 'file': relative, 'candidateType': 'managed-code',
             'producerKind': 'dynamic-fragment', 'codeSemanticsVersion': CODE_VERSION,
             'methodCount': 1, 'arrayField': None,
             'script': {'assembly': PurePosixPath(relative).name, 'namespace': '',
                        'className': declaring.rsplit('.', 1)[-1]},
             'methods': [{'method': method, 'methodToken': token, 'allocationOffset': offset, 'elementCount': 1}],
             '_objects': objects, '_fieldMap': {}, '_errors': [], 'objectCount': 1,
             'fields': [{'path': ['sentences', '*'], 'count': 1,
                         'examples': [{'object': object_key, 'path': ['sentences', 0],
                                       'value': source[:240], 'truncated': len(source) > 240}]}],
             'unsupportedTemplates': 0, 'evidenceHash': core.sha(core.serialized(evidence)),
             'verifiedDisplayInputs': True, 'hasDisplayEvidence': True,
             'fieldUses': {'available': True, 'assemblyFile': relative, 'assemblySha256': expected,
                           'fields': [{'path': ['sentences', '*'], 'uses': [site]}]},
             'status': 'pending',
             'detail': 'A proven dynamic display fragment maps only its static literal; dynamic values keep their identity'}
    decision = decisions.get(group_id)
    if decision and decision['evidenceHash'] == group['evidenceHash']:
        group.update(status='accepted', decision=decision)
    return group


def code_report(assembly, expected):
    key = (expected, CODE_VERSION)
    if key not in _CODE_REPORTS:
        report = run(['inspect-code', assembly])
        if report.get('schema') != CODE_VERSION or report.get('assemblySha256') != expected:
            raise ValueError('Managed dialogue evidence differs from its source assembly')
        _CODE_REPORTS[key] = report
    return _CODE_REPORTS[key]


def code_groups(source, metadata, helpers, file=None):
    """Discover complete runtime-produced strings, never isolated ldstr fragments."""
    import rpgmaker as core
    from unity_native import readable
    assemblies = metadata.get('assemblyFilesSha256', {})
    referenced = {(item.get('script') or {}).get('assembly') for item in
                  (metadata.get('nativeReviewCatalog') or metadata.get('issues', []))}
    referenced.discard(None)
    # Assembly-CSharp is the game's own code even when no serialized component references it.
    referenced.add('Assembly-CSharp.dll')
    if file is not None:
        files = [file] if file in assemblies and business_assembly(file) else []
    else:
        files = [name for name in assemblies if PurePosixPath(name).name in referenced and business_assembly(name)]
    groups = []
    for relative in sorted(files):
        expected = assemblies[relative]
        assembly = Path(source).joinpath(*PurePosixPath(relative).parts)
        if helpers.digest_file(assembly) != expected:
            raise helpers.WorkerError('SOURCE_CHANGED', 'Managed dialogue source assembly changed: ' + relative)
        report = code_report(assembly, expected)
        buckets = {}
        for method in report.get('groups', []):
            sites = [dict(site) for site in method.get('displaySites', [])]
            identity = (method['arrayField'], tuple(sorted(site['siteId'] for site in sites)))
            bucket = buckets.setdefault(identity, {'methods': [], 'sites': sites})
            bucket['methods'].append(method)
        for (array_field, site_ids), bucket in buckets.items():
            identity = {'candidateType': 'managed-code', 'arrayField': array_field,
                        'displaySites': list(site_ids), 'codeSemanticsVersion': CODE_VERSION}
            group_id = 'native-review-v1:' + core.sha(relative.encode())[:16] + ':' + core.sha(core.serialized(identity))[:24]
            objects, examples, count, unsupported = {}, [], 0, 0
            for method in bucket['methods']:
                object_key = 'method:' + str(method['methodToken']) + ':array:' + str(method['allocationOffset'])
                elements = method.get('elements', [])
                values = [''] * (max((item['index'] for item in elements), default=-1) + 1)
                for item in elements:
                    if item.get('supported') is True and isinstance(item.get('source'), str):
                        values[item['index']] = item['source']
                        if readable(item['source']):
                            count += 1
                            if len(examples) < 3:
                                examples.append({'object': object_key,
                                                 'path': ['sentences', item['index']], 'value': item['source'][:240],
                                                 'truncated': len(item['source']) > 240})
                    else:
                        unsupported += 1
                objects[object_key] = {
                    'tree': {'m_Name': method['method'], 'sentences': values}, 'nodes': None,
                    'rawHash': core.sha(core.serialized(method)),
                    'method': method['method'], 'methodToken': method['methodToken'],
                    'allocationOffset': method['allocationOffset'],
                    'sourceOffsets': {item['index']: item.get('sourceOffsets', []) for item in elements}}
            evidence = {'protocol': CODE_VERSION, 'file': relative, 'assemblySha256': expected,
                        'identity': identity, 'objects': {name: obj['rawHash'] for name, obj in objects.items()}}
            group = {'id': group_id, 'groupId': group_id, 'file': relative, 'candidateType': 'managed-code',
                     'codeSemanticsVersion': CODE_VERSION, 'methodCount': len(objects), 'arrayField': array_field,
                     'script': {'assembly': PurePosixPath(relative).name, 'namespace': '',
                                'className': array_field.rsplit('::', 1)[0].rsplit(' ', 1)[-1]},
                     'methods': [{'method': item['method'], 'methodToken': item['methodToken'],
                                  'allocationOffset': item['allocationOffset'],
                                  'elementCount': len(item.get('elements', []))} for item in bucket['methods']],
                     '_objects': objects, '_fieldMap': {}, '_errors': [], 'objectCount': len(objects),
                     'fields': [{'path': ['sentences', '*'], 'count': count, 'examples': examples}] if count else [],
                     'unsupportedTemplates': unsupported, 'evidenceHash': core.sha(core.serialized(evidence)),
                     'verifiedDisplayInputs': bool(count and any(site.get('displayOnly') is True for site in bucket['sites'])),
                     'hasDisplayEvidence': any(site.get('display') is True for site in bucket['sites']),
                     'fieldUses': {'available': True, 'assemblyFile': relative, 'assemblySha256': expected,
                                   'fields': [{'path': ['sentences', '*'], 'uses': bucket['sites']}]},
                     'status': 'pending' if count or unsupported else 'no-text',
                     'detail': 'Runtime-produced complete sentences require proven presentation-store bindings; unsupported templates remain pending'}
            decision = metadata.get('nativeReviewDecisions', {}).get(group_id)
            if decision and decision['evidenceHash'] == group['evidenceHash']:
                group.update(status='accepted', decision=decision)
            groups.append(group)
        for fragment in report.get('fragments', []):
            group = fragment_group(relative, expected, fragment, metadata.get('nativeReviewDecisions', {}))
            if group is not None:
                groups.append(group)
    return groups


def code_issues(metadata, groups):
    ids = {group['groupId'] for group in groups}
    # Framework modules no longer produce groups, so their stale review items must not survive.
    issues = [item for item in metadata.get('issues', [])
              if item.get('kind') != CODE_REVIEW_KIND
              or (item.get('groupId') not in ids and business_assembly(item.get('file', '')))]
    issues.extend({'file': group['file'], 'object': next(iter(group['_objects'])), 'groupId': group['groupId'],
                   'group': group['groupId'], 'script': group['script'], 'kind': CODE_REVIEW_KIND,
                   'category': 'native-schema', 'count': group['objectCount'], 'detail': group['detail']}
                  for group in groups)
    return issues


def executable():
    root = Path(__file__).resolve().parents[2]
    candidates = [Path(os.environ['PINHAO_UNITY_DISPLAY'])] if os.environ.get('PINHAO_UNITY_DISPLAY') else []
    if os.environ.get('PINHAO_MANAGED_TOOLS'):
        candidates.append(Path(os.environ['PINHAO_MANAGED_TOOLS']) / 'Pinhao.UnityDisplay.exe')
    candidates.extend((root / 'local/dependencies/managed/Pinhao.UnityDisplay.exe',
                       Path(__file__).parent.parent / 'dependencies/managed/Pinhao.UnityDisplay.exe'))
    found = next((path for path in candidates if path.is_file()), None)
    if found is None:
        raise ValueError('Prepare the fixed Pinhao managed display tools before reviewing field semantics')
    return found


def run(arguments):
    return run_json(executable(), arguments)


def managed_root(carrier, metadata=None):
    root = PurePosixPath(carrier).parts[0]
    if root.casefold().endswith('_data'):
        return root
    roots = (metadata or {}).get('dataRoots', [])
    owners = (metadata or {}).get('bundleDataRoots', {}).get(carrier)
    if owners is not None:
        return owners[0] if len(owners) == 1 and owners[0] in roots else None
    if root.casefold() == 'assetbundles' and len(roots) == 1:
        candidate = roots[0]
        if Path(candidate).name == candidate and candidate.casefold().endswith('_data'):
            return candidate
    return None


def inspect_fields(source, metadata, carrier, script):
    name = script.get('assembly', '')
    if name and not name.lower().endswith('.dll'):
        name += '.dll'
    root = managed_root(carrier, metadata)
    relative = root + '/Managed/' + name if root and name and Path(name).name == name else ''
    expected = metadata.get('assemblyFilesSha256', {}).get(relative)
    if not expected:
        return {'available': False, 'detail': 'Field-use evidence requires the source managed assembly', 'fields': []}
    assembly = Path(source).joinpath(*PurePosixPath(relative).parts)
    if hashlib.sha256(assembly.read_bytes()).hexdigest() != expected:
        raise ValueError('Unity display source assembly changed')
    type_name = '.'.join(part for part in (script.get('namespace'), script.get('className')) if part)
    key = (expected, type_name, VERSION)
    if key not in _REPORTS:
        try:
            report = run(['inspect', assembly, type_name])
            if report.get('assemblySha256') != expected:
                raise ValueError('Field-use evidence differs from the source assembly')
            _REPORTS[key] = {**report, 'available': True, 'assemblyFile': relative, 'version': VERSION}
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            return {'available': False, 'detail': str(error), 'fields': []}
    return _REPORTS[key]


def metadata_fields(source, metadata, carrier, script):
    """Prove exact engine metadata paths; unresolved declarations remain readable candidates."""
    name = script.get('assembly', script.get('m_AssemblyName', ''))
    if name and not name.lower().endswith('.dll'):
        name += '.dll'
    root = managed_root(carrier, metadata)
    relative = root + '/Managed/' + name if root and name and Path(name).name == name else ''
    hashes = metadata.get('assemblyFilesSha256', {})
    expected = hashes.get(relative)
    if not expected:
        return []
    type_name = '.'.join(part for part in (script.get('namespace', script.get('m_Namespace')),
                                          script.get('className', script.get('m_ClassName'))) if part)
    dependencies = {PurePosixPath(path).name: digest for path, digest in hashes.items()
                    if PurePosixPath(path).parts[0] == root}
    key = (expected, type_name, METADATA_VERSION, tuple(sorted(dependencies.items())))
    if key not in _METADATA_REPORTS:
        try:
            assembly = Path(source).joinpath(*PurePosixPath(relative).parts)
            if hashlib.sha256(assembly.read_bytes()).hexdigest() != expected:
                raise ValueError('Unity metadata source assembly changed')
            report = run(['inspect-metadata', assembly, type_name])
            if report.get('schema') != METADATA_VERSION or report.get('assemblySha256') != expected or report.get('typeName') != type_name:
                raise ValueError('Unity metadata declaration differs from its source assembly')
            if any(dependencies.get(name) != digest for name, digest in report.get('dependencyAssemblies', {}).items()):
                raise ValueError('Unity metadata dependency declarations differ from the source snapshot')
            fields = report.get('metadataFields', [])
            _METADATA_REPORTS[key] = [dict(field, version=METADATA_VERSION, assemblyFile=relative,
                                          assemblySha256=expected, dependencyAssemblies=report['dependencyAssemblies'])
                                      for field in fields if isinstance(field.get('path'), list)
                                      and field.get('rule') == 'unity-event-serialized-type-identity'
                                      and field['path'] and field['path'][-1] == 'm_TypeName']
        except (OSError, ValueError, subprocess.SubprocessError):
            _METADATA_REPORTS[key] = []
    return _METADATA_REPORTS[key]


def bind_field(group, field, helpers):
    report = group.get('fieldUses', {})
    usage = next((item for item in report.get('fields', []) if item.get('path') == field['path']), None)
    sites = field.get('displaySites', [])
    if not report.get('available') or usage is None:
        raise helpers.WorkerError('NATIVE_FIELD_SEMANTICS_PENDING', 'Field use is not established; inspect the managed field references or create a display adapter')
    allowed = {item['siteId'] for item in usage.get('uses', []) if item.get('displayOnly') is True}
    if not sites or any(site not in allowed for site in sites):
        raise helpers.WorkerError('NATIVE_DISPLAY_SITES_REQUIRED', 'Choose displaySites from this field use report with displayOnly:true; source identity fields cannot be rewritten')
    return {**field, 'displayBinding': {'format': 'unity-display-site', 'assemblyFile': report['assemblyFile'],
            'assemblySha256': report['assemblySha256'], 'sites': sites, 'version': VERSION}}


_FORMAT_PART = re.compile(r'[^{}]+|\{\{|\}\}|\{([0-9]+) *(?:, *(-?[0-9]+) *)?(?::([^{}]*))?\}')
_CLOSING_BRACES = re.compile(r'}*')


def _format_number(value):
    digits = value.lstrip('-').lstrip('0') or '0'
    return '-' + digits if value.startswith('-') and digits != '0' else digits


def _format_slots(text, site):
    slots = Counter()
    offset = 0
    while offset < len(text):
        part = _FORMAT_PART.match(text, offset)
        if part is None:
            raise ValueError('Invalid display format template syntax: ' + site)
        index, alignment, specifier = part.groups()
        if index is not None:
            index = _format_number(index)
            alignment = _format_number(alignment) if alignment is not None else None
            if len(index) > 7 or alignment is not None and len(alignment.lstrip('-')) > 7:
                raise ValueError('Invalid display format template syntax: ' + site)
            # Framework can consume adjacent closing pairs as part of the specifier.
            ending = part.end()
            closing_braces = _CLOSING_BRACES.match(text, ending).end() - ending if specifier is not None else 0
            slots[(index, alignment, specifier, closing_braces)] += 1
        offset = part.end()
    return slots


def check_fragment_boundaries(source, translation, site, *, site_kind=None):
    """Keep the literal boundaries and the call site's format parameters."""
    leading = re.match(r'^\s+', source)
    trailing = re.search(r'\s+$', source)
    if leading and not translation.startswith(leading.group(0)):
        raise ValueError('Display fragment translation must preserve leading whitespace: ' + site)
    if trailing and not translation.endswith(trailing.group(0)):
        raise ValueError('Display fragment translation must preserve trailing whitespace: ' + site)
    if site_kind == 'format-template':
        expected = _format_slots(source, site)
        actual = _format_slots(translation, site)
        if actual.keys() != expected.keys() or expected - actual:
            raise ValueError('Display format template translation must preserve its placeholders and formatting: ' + site)


def build(source, output, updates, helpers):
    by_assembly = {}
    legacy_sites = {}
    for entry, translation in updates:
        binding = entry.get('displayBinding')
        if not binding or binding.get('format') != 'unity-display-site' or binding.get('version') != VERSION:
            raise helpers.WorkerError('NATIVE_FIELD_SEMANTICS_PENDING', 'Reviewed custom fields require verified display-site bindings; preserve source identity and adapt their display consumer')
        relative = binding['assemblyFile']
        bucket = by_assembly.setdefault(relative, {'assemblySha256': binding['assemblySha256'], 'bindings': {}})
        if bucket['assemblySha256'] != binding['assemblySha256']:
            raise ValueError('Display bindings disagree on their source assembly')
        origin = entry.get('codeOrigin') or {}
        fragment = origin.get('fragment') is True
        site_kind = origin.get('siteKind')
        if fragment and site_kind is None and relative not in legacy_sites:
            # Older baselines retain the exact site ID even though they lack the type.
            assembly = Path(source).joinpath(*PurePosixPath(relative).parts)
            legacy_sites[relative] = {(row['siteId'], row['source']): row['siteKind']
                                      for row in code_report(assembly, binding['assemblySha256']).get('fragments', [])
                                      if row.get('displayOnly') is True}
        for site in binding['sites']:
            if fragment:
                kind = site_kind if site_kind is not None else legacy_sites[relative].get((site, entry['source']))
                check_fragment_boundaries(entry['source'], translation, site, site_kind=kind)
            key = (site, entry['source'])
            item = {'siteId': site, 'source': entry['source'], 'translation': translation}
            if key in bucket['bindings'] and bucket['bindings'][key] != item:
                raise ValueError('Conflicting translations for the same display site and original identity')
            bucket['bindings'][key] = item
    reports = []
    for relative, plan in sorted(by_assembly.items()):
        original = Path(source).joinpath(*PurePosixPath(relative).parts)
        if helpers.digest_file(original) != plan['assemblySha256']:
            raise ValueError('Display source assembly changed before build')
        target = Path(output).joinpath(*PurePosixPath(relative).parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        plan_file = Path(output) / ('display-plan-' + hashlib.sha256(relative.encode()).hexdigest()[:20] + '.json')
        helpers.json_write(plan_file, {**plan, 'bindings': list(plan['bindings'].values())})
        report = run(['patch', original, plan_file, target])
        if report.get('originalBusinessIlUnchanged') is not True or report.get('outputSha256') != helpers.digest_file(target):
            raise ValueError('Managed display patch readback did not preserve original business instructions')
        reports.append({**report, 'file': relative, 'sourceIdentifiersUnchanged': True})
        plan_file.unlink()
    return reports
