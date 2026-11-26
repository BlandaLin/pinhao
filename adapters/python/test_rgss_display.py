"""Native static Ruby display bindings; no Ruby execution or model requests."""
import hashlib
from pathlib import Path
import tempfile
import unittest
import zlib

import rgss_display
import worker
from ruby_marshal import Reader, long_bytes
from test_worker import ruby_game, ruby_value


LABELS = '''module Labels
  Shop = "Buy goods"
  Result = "%1$s received %2$d gold!"
  Key = "state_active"
end
'''
WINDOW = '''class Window_Base < Window
  def draw_text(*args)
    contents.draw_text(*args)
  end
end
class Window_Notice < Window_Base
  def refresh
    draw_text(0, 0, 200, 24, Labels::Shop)
  end
end
'''
MESSAGE = '''class Game_Message
  def add(text)
    @texts.push(text)
  end
end
class Game_Actor
  def show_result
    $game_message.add(sprintf(Labels::Result, name, 3))
  end
end
'''


def selected(*texts):
    return rgss_display.display_constants([{'file': 'slot%d.rb' % i, 'text': text} for i, text in enumerate(texts)])


def encoded_actors(name, encoding=b'CP932', *, alias=('@nickname', 2)):
    """Build Marshal wire bytes independently, including Ruby object and symbol links."""
    def string(raw):
        return b'"' + long_bytes(len(raw)) + raw

    def symbol(key):
        raw = key.encode('ascii')
        return b':' + long_bytes(len(raw)) + raw

    def link(index):
        return b'@' + long_bytes(index)

    # Object indices: array 0, actor 1, name 2, encoding 3, description 4, note 5.
    fields = [
        symbol('@name') + b'I' + string(name) + long_bytes(1) + symbol('encoding') + string(encoding),
        symbol(alias[0]) + link(alias[1]),
        symbol('@description') + b'I' + string(b'Unchanged') + long_bytes(1) + b';' + long_bytes(2) + link(3),
        symbol('@note') + string(b'<internal>'),
        symbol('@internal_note') + link(5),
    ]
    return (b'\x04\x08[' + long_bytes(2) + b'0o' + symbol('RPG::Actor')
            + long_bytes(len(fields)) + b''.join(fields))


class RgssDatabaseEncodingTests(unittest.TestCase):
    def extract_actor(self, root, engine, encoding=b'CP932', **options):
        game = ruby_game(root / 'game', engine)
        carrier, = (game / 'Data').glob('Actors.*')
        controls = br'\V[1]\N[1]\C[2]'
        carrier.write_bytes(encoded_actors('名前'.encode('cp932') + controls, encoding, **options))
        work = root / 'work'
        extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
        name, = [row for row in extracted['units'] if row['kind'] == 'database_name']
        self.assertEqual(name['source'], '名前{{CTRL0001}}{{CTRL0002}}{{CTRL0003}}')
        return carrier, work, name

    def test_three_engines_export_long_cp932_field_without_changing_links_or_controls(self):
        for engine, encoding in (('XP', b'CP932'), ('VX', b'Windows-31J'), ('VX Ace', b'CP932')):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                carrier, work, name = self.extract_actor(root, engine, encoding)
                original_hash = hashlib.sha256(carrier.read_bytes()).digest()
                self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
                # Cross the small Marshal integer boundary for the byte length.
                chinese = '中文' * 35 + '髙'
                translation = name['source'].replace('名前', chinese)
                output = root / 'build'
                worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                              'translations': [{'legacyId': name['id'], 'translation': translation}]})
                data = (output / 'Data' / carrier.name).read_bytes()
                expected = chinese + r'\V[1]\N[1]\C[2]'
                self.assertEqual(data, encoded_actors(expected.encode('cp932'), encoding))
                actor = Reader(data).root[1].attrs
                self.assertEqual(actor['@name'].text(), expected)
                self.assertIs(actor['@name'], actor['@nickname'])
                self.assertIs(actor['@note'], actor['@internal_note'])
                self.assertIs(actor['@name'].ivars['encoding'], actor['@description'].ivars['encoding'])
                self.assertEqual(hashlib.sha256(carrier.read_bytes()).digest(), original_hash)

    def test_explicit_ruby_encoding_selects_original_codec(self):
        for label, codec, visible in ((b'Windows-31J', 'cp932', '髙'), (b'Shift_JIS', 'shift_jis', '\u301c'),
                                      (b'EUC-JP', 'euc_jp', '中文'), (b'UTF-8', 'utf-8', '龙'),
                                      (b'GB18030', 'gb18030', '龙𠀀')):
            with self.subTest(label=label):
                reader = Reader(encoded_actors('名前'.encode(codec), label))
                name = reader.root[1].attrs['@name']
                self.assertEqual(name.text(), '名前')
                patched = reader.patch({name.index: visible})
                self.assertEqual(patched, encoded_actors(visible.encode(codec), label))
                self.assertEqual(Reader(patched).root[1].attrs['@name'].text(), visible)
        reader = Reader(encoded_actors(b'Name', b'Shift_JIS'))
        with self.assertRaisesRegex(ValueError, '(?i)Shift_JIS'):
            reader.patch({reader.root[1].attrs['@name'].index: '髙'})
        reader = Reader(encoded_actors(b'Name', b'unicode_escape'))
        with self.assertRaisesRegex(ValueError, 'unicode_escape'):
            reader.patch({reader.root[1].attrs['@name'].index: '中文'})

    def test_explicit_cp932_invalid_source_bytes_refused_on_read(self):
        # A single lead byte cannot represent a character in CP932.
        reader = Reader(encoded_actors(b'\x82'))
        with self.assertRaises(ValueError):
            reader.root[1].attrs['@name'].text()

    def test_unchanged_cp932_spelling_preserves_noncanonical_bytes(self):
        original = encoded_actors(b'\xfb\xfc')
        reader = Reader(original)
        actor = reader.root[1].attrs
        name = actor['@name']
        self.assertEqual(name.text(), '髙')
        self.assertNotEqual(name.text().encode('cp932'), name.raw)
        patched = reader.patch({name.index: name.text(), actor['@description'].index: '中文'})
        self.assertEqual(patched, original.replace(ruby_value(b'Unchanged'), ruby_value('中文'.encode('cp932'))))

    def test_shared_choice_and_branch_label_export_once(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = ruby_game(root / 'game', 'VX')
            carrier = game / 'Data' / 'Map001.rvdata'
            raw = carrier.read_bytes()
            entries = Reader(raw).root.attrs['@events'][1].attrs['@pages'][0].attrs['@list']
            choice = next(cmd for cmd in entries if cmd.attrs['@code'] == 102)
            yes_index = choice.attrs['@parameters'][0][0].index
            # Replace the two independent "Yes" strings in this fixture with one
            # tagged string on command 102 and its object link on command 402.
            head, middle, tail = raw.split(ruby_value('Yes'))

            def map_bytes(label):
                tagged = b'I' + ruby_value(label.encode('cp932')) + long_bytes(1)
                tagged += b':' + long_bytes(len(b'encoding')) + b'encoding' + ruby_value(b'CP932')
                return head + tagged + middle + b'@' + long_bytes(yes_index) + tail

            source = map_bytes('Yes')
            carrier.write_bytes(source)
            work, output = root / 'work', root / 'build'
            result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            yes, = [row for row in result['units'] if row['kind'] == 'choice' and row['source'] == 'Yes']
            # A previously sealed project stored one index for the shared slot.
            manifest = worker.native.read(work / 'manifest.json')
            self.assertEqual(manifest['units'][yes['id']]['targets'], [yes_index])
            worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                          'translations': [{'legacyId': yes['id'], 'translation': '中文'}]})
            self.assertEqual((output / 'Data' / carrier.name).read_bytes(), map_bytes('中文'))
            self.assertEqual(carrier.read_bytes(), source)

            # An additional, private map field refers to that same choice. Its
            # link cannot be covered by counting the confirmed 402 label twice.
            map_class = b'RPG::Map'
            header = b'\x04\x08o:' + long_bytes(len(map_class)) + map_class
            self.assertTrue(source.startswith(header + long_bytes(3)))
            hidden = b'@internal_key'
            private_source = (header + long_bytes(4) + source[len(header) + 1:]
                              + b':' + long_bytes(len(hidden)) + hidden + b'@' + long_bytes(yes_index))
            carrier.write_bytes(private_source)
            private_work, rejected = root / 'private-work', root / 'rejected'
            result = worker.extract({'gameDir': str(game), 'workspaceDir': str(private_work)})
            yes, = [row for row in result['units'] if row['kind'] == 'choice' and row['source'] == 'Yes']
            with self.assertRaisesRegex(ValueError, '(?i)shared'):
                worker.build({'workspaceDir': str(private_work), 'outputDir': str(rejected),
                              'translations': [{'legacyId': yes['id'], 'translation': '中文'}]})
            self.assertFalse(rejected.exists())
            self.assertEqual(carrier.read_bytes(), private_source)

    def test_unrepresentable_and_non_roundtripping_characters_leave_no_output(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            carrier, work, name = self.extract_actor(root, 'VX Ace')
            original = carrier.read_bytes()
            for bad_character in ('龙', '\u301c'):
                with self.subTest(character=bad_character):
                    output = root / 'build'
                    translation = name['source'].replace('名前', '中文' + bad_character)
                    with self.assertRaisesRegex(ValueError, '(?i)CP932') as caught:
                        worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                                      'translations': [{'legacyId': name['id'], 'translation': translation}]})
                    self.assertIn('U+%04X' % ord(bad_character), str(caught.exception))
                    self.assertFalse(output.exists())
                    self.assertEqual(carrier.read_bytes(), original)

    def test_display_name_shared_with_internal_field_refuses_write(self):
        # The internal field links to either the string or the actor containing it.
        for alias in (('@internal_key', 2), ('@internal_actor', 1)):
            with self.subTest(alias=alias), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                carrier, work, name = self.extract_actor(root, 'XP', alias=alias)
                original = carrier.read_bytes()
                output = root / 'build'
                translation = name['source'].replace('名前', '中文')
                with self.assertRaisesRegex(ValueError, '(?i)shared'):
                    worker.build({'workspaceDir': str(work), 'outputDir': str(output),
                                  'translations': [{'legacyId': name['id'], 'translation': translation}]})
                self.assertFalse(output.exists())
                self.assertEqual(carrier.read_bytes(), original)


class RgssDisplayTests(unittest.TestCase):
    def test_requires_actual_display_consumer_not_module_or_label_name(self):
        self.assertEqual(selected(LABELS), [])
        self.assertEqual([row['constant'] for row in selected(LABELS, WINDOW)], ['Labels::Shop'])

    def test_unknown_or_mixed_use_removes_constant_from_automatic_selection(self):
        for extra in ('if Labels::Shop == state\nend\n', 'load_data(Labels::Shop)\n',
                      'copy = Labels::Shop\n', 'Labels::Shop = "replacement"\n'):
            with self.subTest(extra=extra):
                self.assertEqual(selected(LABELS, WINDOW, extra), [])

    def test_draw_text_name_alone_or_overridden_wrapper_is_not_a_proof(self):
        self.assertEqual(selected(LABELS, WINDOW.replace('Window_Base < Window', 'Window_Base < Object')), [])
        extra = 'class Window_Notice < Window_Base\n  def draw_text(*args)\n    load_scene(args[4])\n  end\nend\n'
        self.assertEqual(selected(LABELS, WINDOW, extra), [])
        self.assertEqual(selected(LABELS, WINDOW, 'Window_Base.class_eval(dynamic_code)\n'), [])

    def test_duplicate_definition_and_interpolation_stay_unresolved(self):
        self.assertEqual(selected(LABELS, WINDOW, LABELS), [])
        self.assertEqual(selected(LABELS, WINDOW, 'text = "#{Labels::Shop}"\n'), [])
        self.assertEqual(selected(LABELS.replace('"Buy goods"', '"Buy #{actor}"'), WINDOW), [])

    def test_dynamic_namespaces_and_nested_or_unsupported_literals_stay_unresolved(self):
        for extra in ('module Labels\n  def self.key\n    Shop\n  end\nend\n',
                      'include Labels\n', 'Alias = Labels\n', 'Labels.send(:const_set, :Shop, "key")\n'):
            with self.subTest(extra=extra):
                self.assertEqual(selected(LABELS, WINDOW, extra), [])
        self.assertEqual(selected('module Labels\n  module Inner\n    Shop = "Not outer"\n  end\nend\n', WINDOW), [])
        self.assertEqual(selected('data = <<WORDS\n' + LABELS + 'WORDS\n', WINDOW), [])
        self.assertEqual(selected('module Outer\n  module Labels\n    Shop = "Nested only"\n  end\nend\n', WINDOW), [])
        self.assertEqual(selected(LABELS, WINDOW, 'module Labels\n  Shop = load_key()\nend\n'), [])

    def test_message_add_override_is_not_a_display_consumer(self):
        self.assertEqual([row['constant'] for row in selected(LABELS, MESSAGE)], ['Labels::Result'])
        self.assertEqual(selected(LABELS, MESSAGE.replace('@texts.push(text)', 'load_scene(text)')), [])

    def test_alias_and_dynamic_replacement_invalidate_effective_display_method(self):
        for replacement in ('alias draw_text load_scene', 'alias :draw_text :load_scene',
                            'alias_method :draw_text, :load_scene', 'alias_method("draw_text", "load_scene")',
                            'define_method(:draw_text) { |*args| load_data(args[4]) }'):
            extra = 'class Window_Notice < Window_Base\n  def load_scene(*args)\n    load_data(args[4])\n  end\n  ' + replacement + '\nend\n'
            with self.subTest(replacement=replacement):
                self.assertEqual(selected(LABELS, WINDOW, extra), [])
        harmless = 'class Window_Notice < Window_Base\n  alias old_refresh refresh\nend\n'
        self.assertEqual([row['constant'] for row in selected(LABELS, WINDOW, harmless)], ['Labels::Shop'])

    def test_formatter_checks_each_constant_argument_path(self):
        for expression in ('sprintf("%s", load_data(Labels::Shop))',
                           'format("%s", sprintf("%s", load_data(Labels::Shop)))',
                           '"%s" % [load_data(Labels::Shop)]'):
            body = MESSAGE.replace('sprintf(Labels::Result, name, 3)', expression)
            with self.subTest(expression=expression):
                self.assertEqual(selected(LABELS, body), [])
        for expression in ('sprintf("%s", Labels::Shop)', 'format("%s", Labels::Shop)',
                           '"%s" % [Labels::Shop]', 'Labels::Shop + " suffix"'):
            body = MESSAGE.replace('sprintf(Labels::Result, name, 3)', expression)
            with self.subTest(expression=expression):
                self.assertEqual([row['constant'] for row in selected(LABELS, body)], ['Labels::Shop'])

    def test_render_quotes_interpolation_backslashes_without_injecting_ruby(self):
        value = 'A "quote", \\path and #{not_code}'
        rendered = rgss_display.render_literal(value, '"Buy goods"')
        self.assertEqual(rgss_display.literal_value(rendered), value)
        self.assertIn('\\#{', rendered)

    def test_normal_native_pipeline_precise_slots_controls_and_original(self):
        for engine, extension in (('XP', 'rxdata'), ('VX', 'rvdata'), ('VX Ace', 'rvdata2')):
            with self.subTest(engine=engine), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                game = ruby_game(root / 'game', engine)
                carrier = game / 'Data' / ('Scripts.' + extension)
                raw = b'\x04\x08' + ruby_value([[1, 'UI words', zlib.compress(LABELS.encode())],
                    [2, 'Display', zlib.compress((WINDOW + MESSAGE).encode())],
                    [3, 'Logic', zlib.compress(b'execute_logic()\n')]])
                carrier.write_bytes(raw)
                before_hash = hashlib.sha256(raw).hexdigest()
                work = root / 'work'
                result = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
                units = [row for row in result['units'] if row['kind'] == 'script_display']
                self.assertEqual(len(units), 2)
                self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
                shop = next(row for row in units if row['source'] == 'Buy goods')
                report = worker.build({'workspaceDir': str(work), 'outputDir': str(root / 'build'),
                    'translations': [{'legacyId': shop['id'], 'translation': '购买 "物品" #{显示}'}]})
                rewritten = Reader((root / 'build' / 'Data' / carrier.name).read_bytes())
                self.assertIn('购买'.encode(), zlib.decompress(rewritten.root[0][2].raw))
                self.assertEqual(rewritten.root[1][2].raw, Reader(raw).root[1][2].raw)
                self.assertEqual(rewritten.root[2][2].raw, Reader(raw).root[2][2].raw)
                self.assertEqual(hashlib.sha256(carrier.read_bytes()).hexdigest(), before_hash)
                self.assertFalse(report['runtimeVerified'])
                formatted = next(row for row in units if row['source'] != 'Buy goods')
                self.assertEqual(formatted['tokens'], ['{{CTRL0001}}', '{{CTRL0002}}'])
                with self.assertRaises(worker.WorkerError):
                    worker.validate({'workspaceDir': str(work), 'translations': [{'legacyId': formatted['id'], 'translation': 'missing controls'}]})

    def test_original_script_encoding_is_strict_not_lossy(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = ruby_game(root / 'game', 'VX')
            carrier = game / 'Data/Scripts.rvdata'
            literal = LABELS.replace('Buy goods', '\u8cfc\u5165')
            raw = b'\x04\x08' + ruby_value([[1, 'Words', zlib.compress(literal.encode('cp932'))],
                                            [2, 'View', zlib.compress(WINDOW.encode())]])
            carrier.write_bytes(raw)
            work = root / 'work'
            extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            unit = next(row for row in extracted['units'] if row['kind'] == 'script_display')
            self.assertTrue(worker.roundtrip({'workspaceDir': str(work)})['byteIdentical'])
            with self.assertRaisesRegex(ValueError, 'not representable'):
                worker.build({'workspaceDir': str(work), 'outputDir': str(root / 'bad-build'),
                    'translations': [{'legacyId': unit['id'], 'translation': '\u4e70\u4e1c\u897f'}]})
            self.assertEqual(carrier.read_bytes(), raw)

    def test_native_and_adapter_same_carrier_conflict_is_actionable_not_last_writer_wins(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            game = ruby_game(root / 'game', 'VX Ace')
            carrier = game / 'Data/Scripts.rvdata2'
            raw = b'\x04\x08' + ruby_value([[1, 'Words', zlib.compress(LABELS.encode())],
                                            [2, 'View', zlib.compress(WINDOW.encode())]])
            carrier.write_bytes(raw)
            work = root / 'work'
            extracted = worker.extract({'gameDir': str(game), 'workspaceDir': str(work)})
            unit = next(row for row in extracted['units'] if row['kind'] == 'script_display')
            layout = worker.native.read(work / 'technical/product-source.json')['rgssScriptSources']
            source = layout['scripts'][1]
            view_raw = (Path(layout['root']) / source['file']).read_bytes()
            overlay = root / 'overlay'
            target = overlay / source['file']
            target.parent.mkdir(parents=True)
            changed = view_raw + b'\n# independent adapter edit\n'
            target.write_bytes(changed)
            worker.build({'workspaceDir': str(work), 'outputDir': str(root / 'built'),
                'translations': [{'legacyId': unit['id'], 'translation': '\u8d2d\u4e70'}]})
            with self.assertRaises(worker.WorkerError) as caught:
                worker.assemble({'gameDir': str(game), 'workspaceDir': str(work), 'buildDir': str(root / 'built'),
                    'outputDir': str(root / 'product'), 'share': False, 'adapterOverlayDir': str(overlay),
                    'adapterOverlayFiles': [{'file': source['file'], 'sha256': hashlib.sha256(changed).hexdigest(),
                                             'sourceHash': source['viewSha256']}]})
            self.assertEqual(caught.exception.code, 'RGSS_SCRIPT_WRITE_CONFLICT')
            self.assertEqual(caught.exception.diagnostic['resolution'], 'joint-carrier-build')
            self.assertEqual(carrier.read_bytes(), raw)


if __name__ == '__main__':
    unittest.main()
