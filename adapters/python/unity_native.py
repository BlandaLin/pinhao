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

from unity_parts.carriers import (
    ENGINE, READY, UNITYPY_VERSION, available, behaviour_header, carrier_kind, load_carrier,
    load_carrier_bytes, object_key, objects, opaque_members, probe, referenced_object,
    resolve_script, save_checked, serialized_files, serialized_layout, unitypy, verify_carrier,
)
from unity_parts.schema import (
    MissingMonoScript, TYPE_TREE_VERSION, _GENERATED_NODES, _SCHEMA_IDENTITIES, schema_executable,
    schema_files,
)
from unity_parts.text_assets import (
    CODE_LINE, CODE_NAME, DISPLAY_KEYS, LOCALIZATION_NAME, RESOURCE_KEYS, at, decoded_text_entries,
    json_entries, put, readable, render_decoded_text, render_text_asset, text_asset_entries,
)
from unity_parts.fields import (
    DROPDOWN_CLASSES, EVENT_CONTAINER_FIELDS, FRAMEWORK_ASSEMBLY, FRAMEWORK_SHELL_CLASSES,
    INPUT_FIELD_CLASSES, INPUT_STATE_CLASSES, PREFILTERED_NO_TEXT, PREFILTER_IGNORED_FIELDS,
    REVIEW_BASE_FIELDS, REVIEW_ENGINE_LOGIC_FIELDS, REVIEW_RECURSIVE_ENGINE_FIELDS, UI_ASSEMBLIES,
    UI_CLASSES, automatic_display_entries, engine_metadata_field, framework_assembly,
    framework_shell, metadata_path, mono_runtime_available, prefilter_no_text,
    prefilter_string_leaves, review_expand, review_string_fields, standard_ui_script,
)
from unity_parts.review import (
    REVIEW_KINDS, collect_code_display_entries, collect_display_entry, review_entries,
    review_public, source_context,
)
from unity_parts.extraction import bundled_chapters
from unity_parts.writeback import (
    CARRIER_VERSION, build_display, build_streaming, encoder_dependencies, physical_encoder,
    physical_proof, source_dependency, streaming_proof,
)
from unity_parts.assembly import (
    RUNTIME_INITIALIZE_ENTRIES, RUNTIME_INITIALIZE_FILE, RUNTIME_INITIALIZE_IDENTITY, apply_font,
    assemble, assemble_staged, assembly_replacements, copy_runtime_font, font_license_source,
    inject_font_fallback, mono_assembly_targets, register_runtime_initialize_loads,
)
from unity_parts import extraction as _extraction, fields as _fields, review as _review
from unity_parts import schema as _schema, writeback as _writeback

# Bind worker-overridable operations here so extraction, review and writeback use the same hooks.


def generated_nodes(obj, script, game, carrier, schema_context=None):
    return _schema.generated_nodes(obj, script, game, carrier, schema_context, schema_files=schema_files,
                                   schema_executable=schema_executable)


def typed_tree(obj, carrier, loaded, game, schema_context=None, *, script_resolver=None):
    return _schema.typed_tree(obj, carrier, loaded, game, schema_context, script_resolver=script_resolver,
                              generated_nodes=generated_nodes, resolve_script=resolve_script)


def input_field_body(obj, tree, carrier, loaded, identity):
    return _fields.input_field_body(obj, tree, carrier, loaded, identity, resolve_script=resolve_script)


def native_entries(obj, carrier, loaded, game=None, schema_context=None, *, location=None, element_contexts=None):
    return _fields.native_entries(obj, carrier, loaded, game, schema_context, location=location,
                                  element_contexts=element_contexts, typed_tree=typed_tree,
                                  resolve_script=resolve_script, input_field_body=input_field_body)


def review_related(source, metadata, file, loaded, helpers):
    return _review.review_related(source, metadata, file, loaded, helpers, load_carrier=load_carrier)


def review_groups(source, metadata, helpers, file=None):
    return _review.review_groups(source, metadata, helpers, file, objects=objects, typed_tree=typed_tree,
                                 resolve_script=resolve_script, review_related=review_related)


def _extract(game, work, info, helpers, args, attempt):
    return _extraction._extract(game, work, info, helpers, args, attempt, schema_files=schema_files,
                                load_carrier=load_carrier, objects=objects, native_entries=native_entries,
                                resolve_script=resolve_script)


def build_physical(relative, target, updates, metadata, source, load, loaded, schema_context, cache):
    return _writeback.build_physical(relative, target, updates, metadata, source, load, loaded,
                                     schema_context, cache, objects=objects, schema_files=schema_files,
                                     schema_executable=schema_executable, typed_tree=typed_tree,
                                     save_checked=save_checked)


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
