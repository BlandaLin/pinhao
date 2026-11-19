"""Trace literal macro arguments sent directly to KAG3's message layer."""
from collections import defaultdict
from dataclasses import dataclass, field
import re


IDENT = r'[a-z_][a-z_0-9]*'
NAME = re.compile(IDENT + r'(?=[ \t]|$)', re.I | re.ASCII)
QUOTED = r'"(?:[^"\x60\r\n]|\x60[^\r\n])*"'
SINGLE_QUOTED = r"'(?:[^'\x60\r\n]|\x60[^\r\n])*'"
ATTRIBUTE = re.compile(r'[ \t]+(?P<key>' + IDENT + r')(?:[ \t]*=[ \t]*(?P<raw>' +
                       QUOTED + '|' + SINGLE_QUOTED + r'''|[^ \t"'\x60\[\]]+))?(?=[ \t]|$)''', re.ASCII | re.I)
BRACKET = re.compile(r'\[(?:' + QUOTED + '|' + SINGLE_QUOTED + r'''|[^\[\]"'\x60\r\n]|\x60[^\r\n])*\]''')
MEMBER = re.compile(r'\bmp\.(' + IDENT + r')\b')
FORMAT_TAGS = {'r', 'p', 'l', 'nowait', 'endnowait', 'font', 'resetfont', 'playse', 'wait'}


def command_parts(command):
    """An incomplete syntax never gives ownership of an apparent attribute."""
    name = NAME.match(command)
    if not name:
        return '', None
    position, attrs = name.end(), {}
    end = len(command.rstrip(' \t'))
    while position < end:
        attr = ATTRIBUTE.match(command, position)
        if not attr or attr['key'].lower() in attrs:
            return name[0].lower(), None
        attrs[attr['key'].lower()] = attr
        position = attr.end()
    return name[0].lower(), attrs


def commands(line):
    """Return commands and their inner offsets, never re-scan a quoted or escaped bracket."""
    if line.startswith('@'):
        yield 1, line[1:]
        return
    position = 0
    while (start := line.find('[', position)) >= 0:
        if line.startswith('[[', start):
            position = start + 2
            continue
        tag = BRACKET.match(line, start)
        if not tag:
            return
        yield start + 1, tag[0][1:-1]
        position = tag.end()


def value(attr):
    raw = attr['raw'] or 'true'
    return raw[1:-1] if raw.startswith(('"', "'")) else raw


@dataclass
class Definition:
    file: str
    line: int
    end: int = 0
    display: set = field(default_factory=set)
    shared: set = field(default_factory=set)
    tags: set = field(default_factory=set)
    uncertain: bool = False

    def consume(self, tag, attrs):
        self.tags.add(tag)
        if tag == 'ch' and attrs is not None and 'text' in attrs:
            text = value(attrs['text'])
            forwarded = re.fullmatch('%(' + IDENT + ')', text)
            if forwarded:
                self.display.add(forwarded[1])
                if set(attrs) == {'text'}:
                    return
            elif text.startswith(('%', '&')):
                self.display.update(MEMBER.findall(text) or {'?'})
            elif set(attrs) == {'text'}:
                return
        if tag == 'emb' and attrs is not None and 'exp' in attrs:
            expression = value(attrs['exp'])
            self.display.update(MEMBER.findall(expression))
            if MEMBER.fullmatch(expression) and set(attrs) == {'exp'}:
                return
            if not self.display:
                self.display.add('?')
        if tag in FORMAT_TAGS and attrs is not None:
            for key, attr in attrs.items():
                source = value(attr)
                if source.startswith('%') and re.fullmatch(IDENT, source[1:]):
                    self.shared.add(source[1:])
                elif source.startswith(('%', '&')) or key in ('cond', 'exp'):
                    self.uncertain = True
            return
        self.uncertain = True


def definitions(documents):
    index = defaultdict(list)
    for file, text in documents:
        if not re.search(r'(?:@|\[)(?:erase)?macro\b', text, re.I):
            continue
        current, blocked, conditional = None, '', 0
        for line_no, raw in enumerate(text.splitlines(), 1):
            line = raw.strip()
            if blocked:
                if line.lower() in (blocked, '@' + blocked, '[' + blocked + ']'):
                    blocked = ''
                continue
            if not line or line.startswith((';', '*', '#')):
                continue
            if line == '/*':
                blocked = '*/'
                continue
            end = 0
            for start, command in commands(line):
                end = start + len(command) + (not line.startswith('@'))
                tag, attrs = command_parts(command)
                if tag in ('iscript', 'html'):
                    if current:
                        current.uncertain = True
                    blocked = 'endscript' if tag == 'iscript' else 'endhtml'
                    break
                if tag in ('macro', 'erasemacro'):
                    if current:
                        current.uncertain = True
                    current = None
                    if attrs and 'name' in attrs and re.fullmatch(IDENT, value(attrs['name']), re.ASCII | re.I):
                        name = value(attrs['name']).lower()
                        declaration = Definition(file, line_no, uncertain=bool(conditional) or set(attrs) != {'name'})
                        index[name].append(declaration)
                        if tag == 'macro':
                            current = declaration
                elif tag == 'endmacro':
                    if current:
                        current.end = line_no
                    current = None
                elif current:
                    current.consume(tag, attrs)
                elif tag in ('if', 'ignore'):
                    conditional += 1
                elif tag in ('endif', 'endignore'):
                    conditional = max(conditional - 1, 0)
            if current and ('[' in line[end:] or line.endswith('\\')):
                current.uncertain = True
    return index


def collect_line(index, collector, file, line, label, source, offset, decode, flush):
    """Return True for a command-only line already handled, keeping surrounding prose editable."""
    if not index or not ('[' in source or source.startswith('@')):
        return False
    tags = list(commands(source))
    whole_line = source.startswith('@') or ''.join('[' + command + ']' for _, command in tags) == source
    found = declaration = False
    for start, command in tags:
        name, attrs = command_parts(command)
        if name in ('macro', 'endmacro'):
            declaration = True
        if name not in index:
            continue
        if whole_line and not found:
            flush()
        found = True
        candidates = index[name]
        primary = candidates[0]
        for key in sorted(set().union(*(d.display for d in candidates))):
            reason = ''
            if len(candidates) != 1 or primary.file != file or not 0 < primary.end < line:
                reason = '无法确定该调用使用的宏定义。'
            elif primary.uncertain or primary.tags.intersection(index) or key in primary.shared or key in ('cond', 'tagname', '?'):
                reason = '需核对显示参数是否还用于表达式、资源或跳转。'
            elif not whole_line:
                reason = '宏与正文共用同一文字区间。'
            elif attrs is None or key not in attrs or not (attrs[key]['raw'] or '').startswith('"'):
                reason = '无法确认该参数的双引号文字范围。'
            else:
                attr = attrs[key]
                try:
                    body = decode(value(attr))
                    if body.startswith(('%', '&')):
                        reason = '显示内容取决于运行时表达式。'
                    elif body.strip():
                        begin = offset + start + attr.start('raw') + 1
                        target = {'start': begin, 'end': begin + len(value(attr)), 'render': 'kag_literal', 'quote': '"'}
                        collector.add(file, target, body, 'display_attribute',
                                      {'attribute': key, 'macro': name, 'line': line, 'label': label})
                except ValueError:
                    reason = '参数中的控制字符或占位符无法无损拆分。'
            if reason:
                collector.review.append({'kind': 'kag_macro_display', 'category': 'extraction-failure', 'file': file,
                                         'line': line, 'macro': name, 'attribute': key,
                                         'message': f'{file} 第 {line} 行的宏 {name}，参数 {key}：{reason}'})
    if declaration and whole_line and not found:
        flush()
    return (found or declaration) and whole_line
