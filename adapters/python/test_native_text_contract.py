"""Run the service's shared editable-text cases through the real native writer checks."""
import json
from pathlib import Path
import unittest

from unity_semantics import check_fragment_boundaries
from worker import native


class NativeTextContractTests(unittest.TestCase):
    def test_shared_contract(self):
        fixture = Path(__file__).resolve().parents[2] / 'packages/exchange/fixtures/native-text-v1.json'
        for case in json.loads(fixture.read_text(encoding='utf-8')):
            syntax, source = case['syntax'], case['source']
            site = case.get('siteKind')
            # Base RPG Maker units predate named syntaxes and use restore's ordered controls.
            unit = {'id': syntax, 'syntax': None if syntax == 'rpgmaker' else syntax,
                    'tokens': native.TOKEN.findall(source), 'controls': case['bindings'],
                    'contexts': [{'siteKind': site}]}
            def validate(text):
                restored = native.restore(text, unit)
                if site:
                    check_fragment_boundaries(native.restore(source, unit)[0], restored[0], syntax, site_kind=site)
            for text in case['valid']:
                with self.subTest(syntax=syntax, text=text):
                    validate(text)
            for text in case['invalid']:
                with self.subTest(syntax=syntax, text=text), self.assertRaises(ValueError):
                    validate(text)
