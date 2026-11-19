"""Read only the original file explicitly opened by a Godot chapter table reader."""
from collections import defaultdict
import hashlib
from itertools import chain
from pathlib import PurePosixPath
import re

from rgss_archive import destination, safe_relative


ENGINE_FILES = {'.import', '.remap', '.translation', '.mo', '.po', '.gd', '.gdc', '.pck', '.scn', '.res',
                '.tscn', '.tres', '.godot', '.cfg', '.uid', '.dll', '.exe', '.gdshader', '.shader', '.glsl',
                '.ttf', '.otf', '.woff', '.woff2', '.png', '.jpeg', '.jpg', '.webp', '.svg', '.wav', '.ogg', '.mp3'}


class TableSources:
    def __init__(self, game, source, main_pack, main_index, helpers, game_files, read_index):
        self.game, self.source = game, source
        self.helpers, self.read_index = helpers, read_index
        self.main = main_pack.relative_to(game).as_posix() if main_pack else None
        self.archives = {name for name in game_files if name.lower().endswith('.pck') and not helpers.excluded(name)}
        self.indexes = {self.main: main_index} if self.main else {}
        self.mounted, self.possible = set(), set()
        self.unknown_load = False
        self.requested, self.locations = set(), defaultdict(list)
        self.chapter_reviews = []

    def observe(self, archive, index):
        self.indexes[archive] = index

    def mount_hints(self, script, literals, pattern):
        """Separate truly idle packages from known or computed paths in a mounted script."""
        values, code = literals(script)
        at = {start: value for start, _, value in values}
        known = {match.start(): match for match in pattern.finditer(code)}
        for call in re.finditer(r'(?<![\w.])ProjectSettings\s*\.\s*load_resource_pack\s*\(', code):
            match = known.get(call.start())
            if match:
                name = at[match.start('name')].removeprefix('./')
                self.possible.update(archive for archive in self.archives if archive.casefold() == name.casefold())
            else:
                self.unknown_load = True

    def resolve_reviews(self, accepted, owners, issues):
        for issue, members in self.chapter_reviews:
            remaining = members - {name for name in accepted if owners.get(name) == issue['file']}
            if not remaining:
                issues.remove(issue)
            elif len(remaining) != len(members):
                issue.update(memberCount=len(remaining), members=sorted(remaining)[:8])

    def prepare(self, paths):
        paths = {p.casefold(): p for p in paths if p.casefold() not in self.requested}
        if not paths:
            return
        self.requested.update(paths)
        confirmed = self.possible | self.mounted | ({self.main} if self.main else set())
        competing = self.archives if self.unknown_load else confirmed
        self._locate(competing | confirmed, paths)
        # A dormant pack can explain a missing file. Avoid opening its directory
        # when the runtime has an original and no script could mount that pack.
        missing = {key for key, rel in paths.items() if not self.locations.get(key)
                   and (self.main or not destination(self.game, rel).is_file())}
        if missing:
            self._locate(self.archives - competing - confirmed, missing)

    def _locate(self, archives, paths):
        for archive in sorted(archives):
            if archive not in self.indexes:
                try:
                    self.indexes[archive] = self.read_index(destination(self.game, archive), self.helpers.safe_member)
                except (OSError, ValueError):
                    self.indexes[archive] = {}
            index = self.indexes[archive]
            for item in chain(index.get('entries', ()), ({'file': n} for n in index.get('removed', ()))):
                key = item['file'].casefold().removesuffix('.remap').removesuffix('.import')
                if key in paths:
                    self.locations[key].append((archive, item))

    def read(self, rel, compiled, chapters, chapter_by_member):
        rel = safe_relative(rel)
        if (PurePosixPath(rel).suffix.lower() in ENGINE_FILES or rel.startswith('.') or self.helpers.excluded(rel)
                or rel in compiled):
            raise ValueError('需要核对表格是否属于其他原生资源：' + rel)
        self.prepare([rel])
        target = self.helpers.clean_path(destination(self.source, rel))
        matches = self.locations[rel.casefold()]
        copies = [(name, entry) for name, entry in matches
                  if self.unknown_load or name == self.main or name in self.mounted or name in self.possible]
        loose = not self.main and destination(self.game, rel).is_file()
        if (len(copies) + bool(loose)) != 1:
            names = '、'.join(f"{p}::{e['file']}" for p, e in (copies or matches)) or '未列入原始包'
            raise ValueError(f'{rel} 无法唯一定位到已加载的原始表格（{names}）。')
        if loose:
            raw = self.helpers.clean_path(destination(self.game, rel)).read_bytes()
            archive = None
        else:
            archive, entry = copies[0]
            if entry['file'] != rel or 'md5' not in entry or (archive != self.main and archive not in self.mounted):
                raise ValueError(f'{archive}::{entry["file"]} 的实际挂载、文件映射或大小写尚需核对。')
            with self.helpers.clean_path(destination(self.game, archive)).open('rb') as stream:
                stream.seek(entry['offset'])
                raw = stream.read(entry['bytes'])
            if len(raw) != entry['bytes'] or hashlib.md5(raw).hexdigest() != entry['md5']:
                raise ValueError(f'{archive}::{rel} 原始表格校验失败。')
        if target.exists() and target.read_bytes() != raw:
            raise ValueError(f'{archive or "游戏目录"}::{rel} 与恢复副本内容不一致，需核对。')
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
        if archive in self.mounted:
            members = chapters.setdefault(archive, [])
            if rel not in members:
                members.append(rel)
            chapter_by_member[rel] = archive
        return raw
