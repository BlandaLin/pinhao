"""Span bindings for previously unrecognized, marker-led Unity text documents."""
import re

import text_formats as formats


IDENT = r'[A-Za-z_][\w:.-]*'
QUOTED = r'''(?:"[^"\r\n]*"|'[^'\r\n]*')'''
TAG = re.compile(
    rf'\[/?{IDENT}(?:[ \t]*=[ \t]*(?:{QUOTED}|[^\[\]\r\n"\'=]+))?[ \t]*\]'
    rf'|</{IDENT}[ \t]*>|<{IDENT}(?:[ \t]+{IDENT}[ \t]*=[ \t]*{QUOTED})*[ \t]*/?>')
DIRECTIVE = re.compile(rf'@{IDENT}(?:[ \t]+{IDENT}=(?:{QUOTED}|[\w.-]+))*')
CONTROLS = formats.control_pattern('unity_markup')
WORD = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)*")
UNSPACED = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]')
FIELD = re.compile(r'\$?\{\{[^{}\r\n]+\}\}|\$?\{[^{}\r\n]+\}')


def prose(value):
    # Markup tokens are consumed by the outer grammar. Unmatched delimiters,
    # resource paths, assignments and function calls never form a text span.
    if re.search(r'[\[\]<>/\\{}\t]', FIELD.sub(' ', value)):
        return False
    plain = CONTROLS.sub(' ', value).strip()
    if (not plain or re.search(r'[=&_|#@+$*^~\x60]|::|^\w+\s*:|[^\W\d_]\w*\(|(?:^|\s)-(?=\s)', plain)
            or re.search(r'\b[a-z]+[A-Z]\w*\b|\b\w+\.[a-z]{2,}\b', plain)
            or re.match(r'(?:using|import|class|function|return|var|let|const|Shader)\s', plain)):
        return False
    words = WORD.findall(plain)
    if not words:
        return False
    if re.fullmatch(r'\w+(?:\s*,\s*\w+)+', plain):
        return False
    # A lone Latin identifier is ambiguous, even when it follows a valid tag.
    return bool(UNSPACED.search(plain) or re.search(r'[.!?…。！？][”’"\')]*$', plain)
                or len(words) > 1 and re.search(r'\s', plain))


def parse(text):
    head = text.lstrip()
    if not (TAG.match(head) or DIRECTIVE.fullmatch(re.match(r'[^\r\n]*', head)[0].rstrip())):
        return []
    entries = []
    in_block = True
    for line_index, line in enumerate(re.finditer(r'[^\r\n]+', text)):
        body = line[0].strip()
        if DIRECTIVE.fullmatch(body):
            in_block = True
            continue
        if body.startswith(('@', '#', ';', '//')):
            in_block = False
            continue
        if not in_block and not TAG.match(body):
            continue
        if re.search(r'[\[\]<>]', TAG.sub('', body)):
            in_block = False
            continue
        cursor = 0
        # Gaps have structural identities independent of the encoded text length.
        boundaries = [match.span() for match in TAG.finditer(line[0])]
        in_block = bool(boundaries)
        for gap, (end, next_cursor) in enumerate([*boundaries, (len(line[0]), len(line[0]))]):
            gap_text = line[0][cursor:end]
            value = gap_text.strip()
            if prose(value):
                start = line.start() + cursor + len(gap_text) - len(gap_text.lstrip())
                entries.append({'path': [line_index, gap], 'span': [start, start + len(value)],
                                'source': value, 'kind': 'dialogue', 'syntax': 'unity_markup'})
                in_block = True
            cursor = next_cursor
    return entries


def locked_gaps(start, end, bodies):
    gaps = []
    cursor = start
    for left, right in bodies:
        if left > cursor:
            gaps.append((cursor - start, left - start))
        cursor = right
    if cursor < end:
        gaps.append((cursor - start, end - start))
    return gaps


def protect_paragraphs(text, paragraphs):
    # Retain existing paragraph targets, ordinals and raw source. Within each
    # legacy unit expose only the independently recognized prose to translation.
    spans = iter(entry['span'] for entry in parse(text))
    span = next(spans, None)
    for paragraph in paragraphs:
        start, end = paragraph['path']
        contained = []
        while span and span[1] <= end:
            if span[0] >= start:
                contained.append(span)
            span = next(spans, None)
        if contained:
            paragraph.update(syntax='unity_markup', lockedSpans=locked_gaps(start, end, contained))


def paragraph_structure(text):
    entries = parse(text)
    gaps = locked_gaps(0, len(text), (entry['span'] for entry in entries))
    return ([text[left:right] for left, right in gaps],
            [(entry['path'], CONTROLS.findall(entry['source'])) for entry in entries])


def render(original, updates):
    chunks, cursor = [], 0
    expected = {tuple(entry['path']): entry['source'] for entry in parse(original)}
    for entry, value in sorted(updates, key=lambda pair: pair[0]['span'][0]):
        start, end = entry['span']
        if not cursor <= start < end <= len(original) or original[start:end] != entry['source']:
            raise ValueError('Unity markup source span changed')
        if (re.search(r'[\r\n\[\]<>]', value)
                or CONTROLS.findall(value) != CONTROLS.findall(entry['source'])):
            raise ValueError('Unity markup translation changed protected syntax')
        chunks.extend((original[cursor:start], value))
        expected[tuple(entry['path'])] = value
        cursor = end
    chunks.append(original[cursor:])
    result = ''.join(chunks)
    if {tuple(entry['path']): entry['source'] for entry in parse(result)} != expected:
        raise ValueError('Unity markup translation failed structural readback')
    return result
