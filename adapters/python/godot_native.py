"""Godot worker entry points and compatibility exports for pack and text tooling.

The facade owns GDRE discovery and execution. It supplies those operations to
the extraction and assembly workflows so callers can substitute the tool.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import tempfile

from native_attempt import NativeAttempt
from godot_parts import assembly as _assembly, chapters as _chapters, extraction as _extraction
from godot_parts.chapters import final_direct_scene
from godot_parts.literals import value_at
from godot_parts.localization import config_setting
from godot_parts.pack import embed_pack, pack_index, packed_sha256, unpack, verify_staged_pack

# Compatibility imports used by the adapter tests.
import rpgmaker as core
import text_formats as formats
import godot_canvas_lines
import godot_canvas_text
import godot_source_trace
from godot_scene_bindings import CHAPTER_CALL
from godot_parts.chapters import chapter_loads, chapter_scene_target, take_chapter_edits
from godot_parts.dialogue import dialogue_resource_candidate, dialogue_resource_entries, native_text_document
from godot_parts.literals import DISPLAY, DISPLAY_CALLS, call_arguments, script_literals
from godot_parts.localization import message_catalog, runtime_script, stage_fallback_messages, translation_tables
from godot_parts.pack import unpack_entry
from godot_parts.scenes import scene_entries
from godot_parts.scripts import display_wrappers, json_display_entries, script_entries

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
