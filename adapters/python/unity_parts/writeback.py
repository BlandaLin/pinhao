"""Rebuild physical carriers, streaming tables and managed display sites with readback proofs."""
from __future__ import annotations

import copy
import hashlib
import json
from pathlib import Path
import posixpath
import rpgmaker as core
from rgss_archive import destination
import unity_semantics
import unity_localization
import unity_loose_chapters
from native_attempt import filesystem_path

from .carriers import (
    UNITYPY_VERSION, opaque_members, referenced_object, serialized_files, serialized_layout,
)
from .schema import TYPE_TREE_VERSION
from .text_assets import put, render_text_asset

CARRIER_VERSION = 'pinhao-unity-carrier-v1'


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


def build_physical(relative, target, updates, metadata, source, load, loaded, schema_context, cache, *,
                   objects, schema_files, schema_executable, typed_tree, save_checked):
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
