"""Collect translation catalogs and generate localized runtime configuration and startup scripts."""
from __future__ import annotations

import csv
import hashlib
import json
import re

import godot_spreadsheet
import rpgmaker as core
import text_formats as formats


def message_catalog(source, collector, messages, current=None):
    if not messages:
        return
    path = source / '.pinhao/messages.json'
    path.parent.mkdir(parents=True, exist_ok=True)
    lines, targets, cursor = ['[\n'], [], 2
    for index, ((key, context, plural), locations) in enumerate(sorted(messages.items(), key=lambda item: str(item[0]))):
        initial = (current or {}).get(key, key)
        fields = [('source', key), ('context', context), ('translation', initial)]
        if plural is not None:
            fields.extend((('pluralSource', plural), ('plural', plural)))
        prefix = '  {'
        line = prefix
        for field, value in fields:
            if line != prefix:
                line += ', '
            line += json.dumps(field) + ': '
            start = cursor + len(line)
            literal = json.dumps(value, ensure_ascii=False)
            line += literal
            if field in ('translation', 'plural'):
                targets.append((start, start + len(literal), value, field, locations, context))
        line += '}' + (',' if index + 1 < len(messages) else '') + '\n'
        lines.append(line)
        cursor += len(line)
    lines.append(']\n')
    path.write_bytes(''.join(lines).encode('utf-8'))
    file, _ = collector.document(path)
    for start, end, value, field, locations, context in targets:
        collector.add(file, formats.span(start, end, 'quoted'), value, 'translation_message',
                      {'locations': locations, 'message_context': context, 'plural': field == 'plural'}, 'renpy')


def translation_tables(source, messages, collector, native_messages=(), compiled_csv=(), *, excluded=None):
    values = {}
    for path in sorted(source.rglob('*.csv')):
        rel = path.relative_to(source).as_posix()
        if (rel in compiled_csv or excluded and excluded(rel)
                or rel.startswith(('.godot/', '.import/', '.autoconverted/'))):
            continue
        try:
            with path.open(encoding='utf-8-sig', newline='') as stream:
                rows = list(csv.reader(stream))
        except (OSError, UnicodeError, csv.Error):
            continue
        if not rows or len(rows[0]) < 2 or not all(re.fullmatch(r'[a-z]{2,3}(?:[_-][A-Za-z0-9]+)*', locale) for locale in rows[0][1:]):
            continue
        locales = rows[0]
        preferred = next((index for locale in ('zh_CN', 'zh_Hans', 'zh', 'en', 'en_US', 'ja', 'ja_JP')
                          for index, actual in enumerate(locales[1:], 1) if actual.replace('-', '_') == locale), 1)
        for number, row in enumerate(rows[1:], 2):
            if len(row) != len(locales) or not row[0] or not row[preferred].strip():
                continue
            key, current = row[0], row[preferred]
            if (key, '') in native_messages or godot_spreadsheet.GENERATED_KEY.fullmatch(key):
                continue
            if key in values and values[key] != current:
                raise ValueError('Conflicting Godot translation key requires its locale priority recipe: ' + key)
            values[key] = current
            messages.setdefault((key, '', None), []).append({'file': rel, 'line': number, 'locale': locales[preferred]})
    return values


def config_setting(text, section, key, value, first=False):
    header = re.search(r'^\[' + re.escape(section) + r'\]\s*$', text, re.M)
    line = key + '=' + value + '\n'
    if not header:
        return text.rstrip() + '\n\n[' + section + ']\n\n' + line
    end = re.search(r'^\[', text[header.end():], re.M)
    finish = header.end() + end.start() if end else len(text)
    body = text[header.end():finish]
    body = re.sub(r'^' + re.escape(key) + r'\s*=.*\n?', '', body, flags=re.M)
    body = '\n' + line + body.lstrip('\r\n') if first else body.rstrip() + '\n' + line + '\n'
    return text[:header.end()] + body + text[finish:]


def stage_fallback_messages(baseline, catalog, baseline_sha256=None):
    raw_baseline = baseline.read_bytes()
    if baseline_sha256 is not None and hashlib.sha256(raw_baseline).hexdigest() != baseline_sha256:
        raise ValueError('Godot message catalog baseline changed during assembly')
    original = {(r['source'], r['context'], r.get('pluralSource')): r for r in core.parse_json(raw_baseline)}
    raw = catalog.read_bytes()
    try:
        prepared = json.loads(raw)  # The verified adapter overlay may also be UTF-16.
    except UnicodeDecodeError:
        prepared = json.loads(raw.decode('cp932'))
    changed = []
    for row in prepared:
        key = row['source'], row['context'], row.get('pluralSource')
        before = original.get(key, {'translation': row['source'], 'plural': row.get('pluralSource')})
        fields = {field: row[field] for field in ('translation', 'plural')
                  if field in row and before.get(field) != row[field]}
        if fields:
            changed.append({field: row[field] for field in ('source', 'context', 'pluralSource')
                            if field in row} | fields)
    if changed:
        catalog.with_name('fallback-messages.json').write_text(json.dumps(changed, ensure_ascii=False), encoding='utf-8')
    return bool(changed)


def runtime_script(major, catalog, font_name, keep_locale=False, fallback_locales=()):
    script = ['extends Node', '', 'var chinese_font', '', 'func _enter_tree():']
    if major == 4 and fallback_locales and catalog:
        # Godot's base Translation drops context and plural forms. Empty virtual results
        # let the engine keep looking in the game's own translation resources.
        script[2:2] = [
            'class FallbackMessages extends Translation:',
            '\tvar singles: Dictionary', '\tvar plurals: Dictionary', '',
            '\tfunc _get_message(src_message: StringName, context: StringName) -> StringName:',
            '\t\tif locale != TranslationServer.get_locale():',
            '\t\t\treturn &""',
            '\t\treturn singles.get([String(src_message), String(context)], &"")', '',
            '\tfunc _get_plural_message(src_message: StringName, src_plural_message: StringName, n: int, context: StringName) -> StringName:',
            '\t\tif locale != TranslationServer.get_locale():',
            '\t\t\treturn &""',
            '\t\tvar row: Dictionary = plurals.get([String(src_message), String(src_plural_message), String(context)], {})',
            '\t\treturn row.get("translation" if n == 1 else "plural", &"")', '',
            'var fallback_resources: Array[Translation] = []', '',
            'func _exit_tree():', '\tfor resource in fallback_resources:',
            '\t\tTranslationServer.remove_translation(resource)', '']
        script.extend([
            '\tvar rows = JSON.parse_string(FileAccess.get_file_as_string("res://.pinhao/fallback-messages.json"))',
            '\tvar singles := {}', '\tvar plurals := {}',
            '\tfor row in rows:',
            '\t\tif row.has("pluralSource"):',
            '\t\t\tplurals[[row.source, row.pluralSource, row.context]] = row',
            '\t\telse:',
            '\t\t\tsingles[[row.source, row.context]] = row.translation',
            '\tfor language in ' + json.dumps(sorted({'zh_CN', *fallback_locales})) + ':',
            '\t\tvar translated := FallbackMessages.new()',
            '\t\ttranslated.locale = language',
            '\t\ttranslated.singles = singles', '\t\ttranslated.plurals = plurals',
            '\t\tfallback_resources.append(translated)',
            '\t\tTranslationServer.add_translation(translated)'])
    elif catalog:
        if major >= 4:
            script.extend(['\tvar rows = JSON.parse_string(FileAccess.get_file_as_string("res://.pinhao/messages.json"))'])
        elif major == 3:
            script.extend(['\tvar file = File.new()', '\tfile.open("res://.pinhao/messages.json", File.READ)',
                           '\tvar rows = JSON.parse(file.get_as_text()).result', '\tfile.close()'])
        else:
            script.extend(['\tvar file = File.new()', '\tfile.open("res://.pinhao/messages.json", File.READ)',
                           '\tvar rows = str2var(file.get_as_text())', '\tfile.close()'])
        locale = 'TranslationServer.get_locale()' if keep_locale else '"zh_CN"'
        script.extend(['\tvar translated = Translation.new()', '\ttranslated.set_locale(' + locale + ')', '\tfor row in rows:'])
        if major >= 4:
            script.extend(['\t\tif row.has("plural"):',
                           '\t\t\ttranslated.add_plural_message(row.source, PackedStringArray([row.translation, row.plural]), row.context)',
                           '\t\telse:', '\t\t\ttranslated.add_message(row.source, row.translation, row.context)'])
        else:
            script.append('\t\ttranslated.add_message(row.source, row.translation)')
        script.append('\tTranslationServer.add_translation(translated)')
        if not keep_locale:
            script.append('\tTranslationServer.set_locale("zh_CN")')
    if font_name:
        if major >= 4:
            script.extend(['\tchinese_font = FontFile.new()',
                           '\tchinese_font.data = FileAccess.get_file_as_bytes(' + json.dumps('res://.pinhao/' + font_name) + ')',
                           '\tThemeDB.fallback_font = chinese_font',
                           '\tget_tree().node_added.connect(_apply_font)'])
        else:
            script.extend(['\tvar data = DynamicFontData.new()',
                           '\tdata.set_font_path(' + json.dumps('res://.pinhao/' + font_name) + ')',
                           '\tchinese_font = DynamicFont.new()', '\tchinese_font.set_font_data(data)',
                           '\tchinese_font.set_size(20)',
                           '\tget_tree().connect("tree_changed", self, "_refresh_fonts")' if major == 2
                           else '\tget_tree().connect("node_added", self, "_apply_font")'])
        script.extend(['', 'func _apply_font(node):', '\tif node ' + ('extends' if major == 2 else 'is') + ' Control:',
                       '\t\tfor key in ["font", "normal_font", "bold_font", "italics_font", "bold_italics_font", "mono_font"]:',
                       '\t\t\tnode.' + ('add_theme_font_override' if major >= 4 else 'add_font_override') + '(key, chinese_font)'])
        if major == 2:
            script.extend(['', 'func _exit_tree():', '\tget_tree().disconnect("tree_changed", self, "_refresh_fonts")', '',
                           'func _refresh_fonts():', '\t_visit(get_tree().get_root())', '',
                           'func _visit(node):', '\t_apply_font(node)', '\tfor child in node.get_children():', '\t\t_visit(child)'])
    if not catalog and not font_name:
        script.append('\tpass')
    return '\n'.join(script) + '\n'
