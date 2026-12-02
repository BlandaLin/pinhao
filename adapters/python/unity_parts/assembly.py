"""Assemble the standalone Unity player, fonts, overlays and sharing instructions."""
from __future__ import annotations

import copy
import json
from pathlib import Path
import shutil
import tempfile
import rpgmaker as core
from rgss_archive import destination
import asset_overlay
import adapter_overlay
import release_notes
import unity_semantics
from native_attempt import filesystem_path

from .carriers import ENGINE, load_carrier, objects, save_checked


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
