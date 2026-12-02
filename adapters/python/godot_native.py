"""Godot worker entry points and compatibility exports for pack and text tooling.

The facade owns GDRE discovery and execution. It supplies those operations to
the extraction and assembly workflows so callers can substitute the tool.
"""
from __future__ import annotations

import ast
from contextlib import contextmanager
import csv
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import struct
import subprocess
import tempfile
from time import perf_counter_ns

import rpgmaker as core
import text_formats as formats
from rgss_archive import destination, safe_relative
import asset_overlay
import adapter_overlay
import release_notes
import godot_canvas_lines
import godot_canvas_text
import godot_chapter_scene_build
import godot_csv_chapters
import godot_direct_scene
import godot_dialogue_context as source_context
import godot_gettext
import godot_spreadsheet
from godot_scene_bindings import (ATTRIBUTES, CHAPTER_CALL, HEADER_FIELDS, QUOTED, SECTIONS,
                                  _attributes, _resource_path, _scene_structure, nested_pack_name,
                                  translation_scenes)
import godot_source_trace
import godot_csv_sources
from carrier_cache import CarrierCache
from assist_transaction import InstallTransaction
from native_attempt import NativeAttempt

from godot_parts import assembly as _assembly, chapters as _chapters, extraction as _extraction
from godot_parts.assembly import AssemblyTiming, assist_readback, copy_bypass, pack_with_assist
from godot_parts.carriers import (
    carrier_codec, carrier_pack_layout, carrier_text_plan, copy_pack_edits, install_chapter_packs,
    main_carrier_entry, pack_preserves_members,
)
from godot_parts.chapters import (
    chapter_loads, chapter_scene_target, check_chapter_remap, final_direct_scene, take_chapter_edits,
)
from godot_parts.dialogue import (
    DIALOGUE_LINE_TYPES, DIALOGUE_RESOURCE_SECTIONS, IMPORTED_DIALOGUE_RESOURCE,
    _dialogue_lines_open, _dialogue_tag_strings, _dialogue_tag_target, _display_tag_value, _resource_dict_entries,
    _resource_matching, _resource_scalar, _resource_section_header, _resource_string_end, _resource_tokens,
    _resource_value_end, _tag_control_literals, dialogue_resource_candidate, dialogue_resource_entries,
    dialogue_resource_header, dialogue_resource_reference, native_text_document,
)
from godot_parts.literals import (
    DISPLAY, DISPLAY_CALLS, DISPLAY_FIELDS, call_arguments, display_value, prose_value, script_literals, value_at,
)
from godot_parts.localization import (
    config_setting, message_catalog, runtime_script, stage_fallback_messages, translation_tables,
)
from godot_parts.pack import (
    MAGIC, embed_pack, exact, integer, is_managed, legacy_remaps, pack_index, pack_start, packed_sha256, unpack,
    unpack_entry, verify_staged_pack,
)
from godot_parts.scenes import (
    CONFIRMATION_FLAGS, CONFIRMATION_NODE, CONFIRMATION_PROPERTIES, CONFIRMATION_TEXT,
    GODOT3_ITEM_FIELDS, GODOT3_ITEM_SCALARS, PLAIN_TEXT_NODES, SCENE_ASSIGNMENT_END, SCENE_CONTROL_TEXT,
    configuration_entries, confirmation_nodes, menu_captions, remove_instanced_button_proofs, scene_entries,
    scene_field_key,
)
from godot_parts.scripts import (
    display_wrappers, expression_end, json_display_entries, script_candidate_kind, script_entries,
)

READY = 'native_godot_pack_roundtrip'
ROOT = Path(__file__).resolve().parents[2]


def executable(root=ROOT):
    configured = os.environ.get('PINHAO_GDRE')
    paths = [Path(configured)] if configured else []
    paths.extend((Path(root) / 'local/dependencies/gdre/gdre_tools.exe',
                  Path(__file__).parent / 'vendor/gdre/gdre_tools.exe',
                  Path(__file__).parents[1] / 'dependencies/gdre/gdre_tools.exe'))
    return next((path.resolve() for path in paths if path.is_file()), None)


def run(exe, args, timeout=600, attempt=None):
    result = subprocess.run([str(exe), '--headless', *args], capture_output=True,
                            timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    output = (result.stdout + result.stderr).decode('utf-8', errors='replace')
    if attempt:
        attempt.log('gdre-stdout.log', result.stdout)
        attempt.log('gdre-stderr.log', result.stderr)
    if result.returncode:
        raise ValueError('GDRETools failed: ' + output[-2400:])
    return output


def probe(game):
    candidates = []
    for path in sorted(game.glob('*.pck')):
        try:
            index = pack_index(path)
            candidates.append((path, index))
        except ValueError:
            continue
    if not any(any(entry['file'] in ('project.binary', 'project.godot', 'engine.cfb', 'engine.cfg')
                   for entry in index['entries']) for _, index in candidates):
        for path in sorted(game.glob('*.exe')):
            try:
                index = pack_index(path)
                candidates.append((path, index))
            except ValueError:
                continue
    if candidates:
        main = [(path, index) for path, index in candidates
                if any(entry['file'] in ('project.binary', 'project.godot', 'engine.cfb', 'engine.cfg') for entry in index['entries'])]
        if len(main) != 1:
            return {'engine': 'Godot', 'root': '.', 'support': 'godot_pack_selection_required'}
        path, index = main[0]
        return {'engine': 'Godot', 'root': '.', 'support': READY if executable() else 'godot_codec_required',
                'archives': [path.name], 'packed': True, 'archiveFormat': 'godot',
                'additionalArchives': [other.name for other in sorted(game.glob('*.pck')) if other != path],
                'embedded': path.suffix.lower() == '.exe', 'version': '.'.join(map(str, index['version']))}
    if (game / 'project.godot').is_file() or (game / 'engine.cfg').is_file():
        return {'engine': 'Godot', 'root': '.', 'support': READY if executable() else 'godot_codec_required',
                'packed': False, 'archives': [], 'archiveFormat': 'godot'}
    if any(game.glob('*.pck')):
        return {'engine': 'Godot', 'root': '.', 'support': 'godot_invalid_or_encrypted_pack'}
    return None


def recover_chapter_scenes(pack, source, index, eligible, unresolved, helpers):
    """Recover only same-pack remap/binary pairs. Keep every other exported asset out of the recovery job."""
    return _chapters.recover_chapter_scenes(pack, source, index, eligible, unresolved, helpers,
                                           executable=executable, run=run, unpack=unpack)


def chapter_sources(game, source, main, archives, helpers, *, game_files=(), direct_members=None, csv_sources=None):
    """Mount directly readable, unambiguous chapter members at their original res:// paths."""
    return _chapters.chapter_sources(game, source, main, archives, helpers, unpack=unpack,
                                    recover_chapter_scenes=recover_chapter_scenes, game_files=game_files,
                                    direct_members=direct_members, csv_sources=csv_sources)


def extract(game, work, info, helpers, args):
    attempt = NativeAttempt(work, 'Godot', helpers, {'name': 'GDRETools', 'expectedVersion': '2.7.4'})
    try:
        result = _extract(game, work, info, helpers, args, attempt)
        partial = any(row.get('category') == 'extraction-failure'
                      or row.get('kind') in ('godot_recovery_partial', 'godot_additional_packs')
                      for row in result['reviewItems'])
        return {**result, 'nativeAttempt': attempt.finish('partial' if partial else 'complete')}
    except Exception as error:
        attempt.fail(error, 'recover')
        raise


def _extract(game, work, info, helpers, args, attempt):
    return _extraction.extract_project(game, work, info, helpers, args, attempt, exe=executable(helpers.ROOT),
                                       run=run, chapter_sources=chapter_sources)


def convert_image(exe, source, target, major, temp):
    script = temp / 'pinhao-texture.gd'
    if not script.is_file():
        shutil.copyfile(Path(__file__).parent / 'templates/godot_texture.gd.txt', script)
    target.parent.mkdir(parents=True, exist_ok=True)
    run(exe, ['--script', str(script), '--', str(source), str(target), str(major)])
    if not target.is_file() or not target.read_bytes().startswith(b'[gd_resource type="ImageTexture"'):
        raise ValueError('Godot image conversion did not produce an ImageTexture')


def pack_stage(stage, candidate, pack, godot, exe, timing, helpers):
    return _assembly.pack_stage(stage, candidate, pack, godot, exe, timing, helpers, run=run)


def assemble(args, helpers):
    game = helpers.clean_path(helpers.path_arg(args, 'gameDir'))
    work = helpers.clean_path(helpers.path_arg(args, 'workspaceDir', 'workDir'))
    built = helpers.clean_path(helpers.path_arg(args, 'buildDir'))
    protected = (game, work, built)
    output = helpers.fresh(helpers.path_arg(args, 'outputDir', 'outDir'), protected)
    output.parent.mkdir(parents=True, exist_ok=True)
    # Stage on the destination volume so a failed pack leaves no partial game.
    with tempfile.TemporaryDirectory(prefix='.pinhao-godot-', dir=output.parent) as pending:
        staged = Path(pending) / 'game'
        result = assemble_staged(args, helpers, game, work, built, staged)
        helpers.fresh(output, protected)
        staged.rename(output)
    return {**result, 'outputDir': str(output), 'reportPath': str(output / 'PinHao-build-report.json'),
            'launchPath': str(output / result['launchers'][0])}


def assemble_staged(args, helpers, game, work, built, output):
    return _assembly.assemble_staged(args, helpers, game, work, built, output, executable=executable, unpack=unpack,
                                     convert_image=convert_image, pack_stage=pack_stage)
