"""Ownership and final publication of a VX Ace product assembled from an RGSS3A."""
import os
from pathlib import Path
import shutil

import archive_tools
import release_notes
from native_attempt import filesystem_path
from native_cleanup import temporary_directory
from rgss_archive import archive_entries, destination


def source_files(game, host):
    return {name: host.digest_file(path) for name, path in host.files_in(game) if not host.excluded(name)}


def loose_database(name):
    return name.casefold().startswith('data/') and Path(name).suffix.lower() in ('.rxdata', '.rvdata', '.rvdata2')


def record(game, archive, archive_hash, expanded, startup, host):
    sources = source_files(game, host)
    if sources.get(archive) != archive_hash:
        raise host.WorkerError('RGSS_ARCHIVE_SOURCE_CHANGED', 'RGSS3A 在导入期间已变化，请重新导入。')
    loose = {name.casefold(): name for name in sources}
    if sources.get(loose.get('game.ini')) != startup['iniSha256']:
        raise host.WorkerError('RGSS_ARCHIVE_SOURCE_CHANGED', 'Game.ini 在导入期间已变化，请重新导入。')
    shadowed = {name.casefold() for name in startup.get('shadowedLooseFiles', [])}
    members = []
    for name, *_ in archive_entries(filesystem_path(game / archive))[1]:
        row = {'file': name, 'sha256': host.digest_file(destination(expanded, name)), 'origin': 'archive'}
        other = loose.get(name.casefold())
        if other:
            row.update(origin='shadowed-script' if name.casefold() in shadowed and startup['file']
                       and startup['file'].casefold() == name.casefold() else 'loose-override',
                       looseFile=other, looseSha256=sources[other])
        members.append(row)
    return {'file': archive, 'sha256': archive_hash, 'members': members}, sources


def verify_sources(game, metadata, host):
    layout = metadata.get('rgssArchive')
    if not layout or metadata.get('rgssArchiveVersion') != 3:
        raise host.WorkerError('RGSS_ARCHIVE_PROVENANCE', '此工作台缺少 RGSS3A 成员来源记录，请重新导入或选择松散交付。')
    current = source_files(game, host)
    if current != metadata['sourceFiles'] or current.get(layout['file']) != layout['sha256']:
        names = sorted(set(current) | set(metadata['sourceFiles']))
        first = next((name for name in names if current.get(name) != metadata['sourceFiles'].get(name)), layout['file'])
        raise host.WorkerError('RGSS_ARCHIVE_SOURCE_CHANGED', '原包或松散文件与导入时不同，请重新导入：' + first)
    return layout


def check_ownership(layout, metadata, host):
    reserved = {layout['file'].casefold(), 'pinhao-build-report.json', release_notes.FILENAME.casefold()}
    loose_files = {name.casefold() for name in metadata['sourceFiles']}
    loose_dirs = {parent.as_posix() for name in loose_files for parent in Path(name).parents}
    for row in layout['members']:
        name = row['file']
        folded = name.casefold()
        if (row['origin'] not in ('archive', 'shadowed-script') or folded in reserved or folded in loose_dirs
                or any(parent.as_posix() in loose_files for parent in Path(folded).parents)):
            raise host.WorkerError('RGSS_ARCHIVE_CONFLICT', 'RGSS3A 成员与松散文件的交付位置冲突，请选择松散交付：' + name)
        if host.excluded(name):
            raise host.WorkerError('RGSS_ARCHIVE_CONFLICT', '原包包含成品应排除的私有文件，请选择松散交付：' + name)


def check_expanded(layout, metadata, host):
    root = host.clean_path(Path(metadata['nativeSource']))
    expected = {row['file'].casefold(): row['sha256'] for row in layout['members']}
    shadowed = {name.casefold() for name in metadata['rgssStartupScript'].get('shadowedLooseFiles', [])}
    for name, digest in metadata['sourceFiles'].items():
        if loose_database(name) and name.casefold() not in shadowed:
            expected[name.casefold()] = digest
    remaining = set(expected)
    for name, file in host.files_in(root):
        if host.excluded(name):
            continue
        key = name.casefold()
        if key not in remaining or host.digest_file(file) != expected[key]:
            raise host.WorkerError('RGSS_ARCHIVE_SOURCE_CHANGED', '工作台展开文件与导入记录不一致，请重新导入：' + name)
        remaining.remove(key)
    if any(not host.excluded(name) for name in remaining):
        raise host.WorkerError('RGSS_ARCHIVE_SOURCE_CHANGED', '工作台展开资源缺失，请重新导入。')


def finalize(args, host):
    game = host.path_arg(args, 'gameDir')
    work = host.path_arg(args, 'workspaceDir', 'workDir')
    product = host.path_arg(args, 'outputDir', 'outDir')
    metadata = host.native.read(work / 'technical/product-source.json')
    layout = verify_sources(game, metadata, host)
    check_ownership(layout, metadata, host)
    for protected in (game, work, Path(metadata['nativeSource']).resolve()):
        if product.is_relative_to(protected) or protected.is_relative_to(product):
            raise host.WorkerError('OUTPUT_OVERLAP', 'RGSS3A 暂存目录必须独立于原版与工作台。')
    report_path = host.clean_path(product / 'PinHao-build-report.json')
    report = host.native.read(report_path)
    if (not report.get('rgssFinalizePending') or report.get('sourceFingerprint') != metadata['sourceFingerprint']
            or report.get('rgssStaging') != {'file': layout['file'], 'sha256': layout['sha256']}):
        raise host.WorkerError('RGSS_ARCHIVE_STAGING', '成品暂存记录与原包不匹配，请重新生成。')
    host.assist_install_rgss.require_packable(product, host)
    target = host.clean_path(destination(product, layout['file']))
    if target.exists():
        raise host.WorkerError('RGSS_ARCHIVE_CONFLICT', '暂存目录已有同名归档，请选择松散交付或重新生成。')
    original = destination(game, layout['file'])
    # Keep the tool receipt (which contains local paths) out of the distributed product.
    with temporary_directory(prefix='.pinhao-rgss-', dir=filesystem_path(product.parent)) as temp:
        scratch = Path(temp)
        edits = scratch / 'edits'
        edits.mkdir()
        staged_files = {}
        for row in layout['members']:
            name = row['file']
            staged = host.clean_path(destination(product, name))
            if not filesystem_path(staged).is_file():
                raise host.WorkerError('RGSS_ARCHIVE_STAGING', '暂存成员缺失，请重新生成：' + name)
            digest = host.digest_file(staged)
            staged_files[name] = digest
            if digest != row['sha256']:
                edit = destination(edits, name)
                edit.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(filesystem_path(staged), edit)
        packed = scratch / 'sealed.rgss3a'
        result = archive_tools.repack({'format': 'rgss', 'originalArchive': str(original),
            'originalSha256': layout['sha256'], 'inputDir': str(edits), 'outputFile': str(packed)}, host)
        verified = {row['path']: row['sha256'] for row in result['members']}
        if verified != staged_files:
            raise host.WorkerError('RGSS_ARCHIVE_STAGING', '原包成员与最终暂存视图回读不一致，请重新生成。')
        summary = {key: result[key] for key in ('archiveVersion', 'originalSha256', 'sha256', 'changedMembers', 'memberReadback')}
        summary['file'] = layout['file']
        finished = {'rgssArchive': summary, 'rgssFinalizePending': False}
        new_report = scratch / 'report.json'
        host.json_write(new_report, {**report, **finished})
        # Remove only verified member paths. Roll back this unpublished staging view on failure.
        moved = []
        published = False
        try:
            for name in staged_files:
                old = filesystem_path(host.clean_path(destination(product, name)))
                backup = destination(scratch / 'members', name)
                backup.parent.mkdir(parents=True, exist_ok=True)
                os.replace(old, backup)
                moved.append((old, backup))
                if host.digest_file(backup) != staged_files[name]:
                    raise host.WorkerError('RGSS_ARCHIVE_STAGING', '封包期间暂存成员已变化：' + name)
            verify_sources(game, metadata, host)
            publish = os.rename if os.name == 'nt' else os.link
            publish(packed, filesystem_path(target))
            published = True
            os.replace(new_report, filesystem_path(report_path))
        except BaseException:
            if published:
                filesystem_path(target).unlink()
            for old, backup in reversed(moved):
                os.replace(backup, old)
            raise
    return finished
