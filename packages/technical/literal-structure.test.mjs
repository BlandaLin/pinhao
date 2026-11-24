import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyTextStructure } from './adaptation/literal-structure.mjs';

function fixture(file, before, rawSource, translation) {
  const original = Buffer.from(before, 'utf8');
  const byteStart = original.indexOf(Buffer.from(rawSource, 'utf8'));
  assert.notEqual(byteStart, -1);
  const byteEnd = byteStart + Buffer.byteLength(rawSource, 'utf8');
  return { file, before: original,
    after: Buffer.concat([original.subarray(0, byteStart), Buffer.from(translation, 'utf8'), original.subarray(byteEnd)]),
    units: [{ id: 'text:1', rawSource, locator: { file, byteStart, byteEnd } }], translations: { 'text:1': translation } };
}

test('JS AST permits only bound string literal values with Unicode and escaped quotes', () => {
  const input = fixture('main.js', 'const count = 7; drawText("Safe text"); next("keep-id");', 'Safe text', '中文 \\"引号\\"');
  assert.deepEqual(verifyTextStructure(input), { valid: true, format: 'javascript-ast' });
});

test('parseable JS injection cannot close a literal and add a call', () => {
  const input = fixture('main.js', 'drawText("Safe text")', 'Safe text', '");global.someCode();drawText("Injected');
  assert.throws(() => verifyTextStructure(input), /代码结构|字符串边界/);
});

test('JS checks multiple byte locators after an earlier Unicode length change', () => {
  const before = 'const count = 7; drawText("First"); next(\'Second\');';
  const unit = (id, value) => {
    const byteStart = Buffer.from(before).indexOf(Buffer.from(value));
    return { id, rawSource:value, locator:{file:'main.js', byteStart, byteEnd:byteStart + Buffer.byteLength(value)} };
  };
  const result = verifyTextStructure({file:'main.js', before, after:before.replace('First', '第一句').replace('Second', '第二句'),
    units:[unit('a', 'First'), unit('b', 'Second')], translations:{a:'第一句', b:'第二句'}});
  assert.equal(result.valid, true);
});

test('JS modules keep unrelated syntax, calls, identifiers and number literals', () => {
  const input = fixture('main.mjs', 'export const amount = 7; export const label = "Safe text";', 'Safe text', '安全文本');
  assert.equal(verifyTextStructure(input).valid, true);
  assert.throws(() => verifyTextStructure({...input, after:Buffer.from(input.after.toString().replace('amount = 7', 'amount = 8'))}), /代码结构|字符串边界/);
});

test('JS directives and template-expression bodies use a structural adapter', () => {
  assert.throws(() => verifyTextStructure(fixture('main.js', '"use strict"; drawText("text");', 'use strict', '普通文字')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('main.js', 'drawText(`Safe text`);', 'Safe text', '${danger()}')), /代码结构|字符串边界/);
});

test('GD single quoted bodies preserve escapes and never escape their original delimiter', () => {
  const input = fixture('main.gd', 'extends Node\nfunc ready():\n\tlabel.text = "Safe text"\n', 'Safe text', '中文 \\"引号\\"');
  assert.deepEqual(verifyTextStructure(input), {valid:true, format:'quoted-literal'});
  assert.throws(() => verifyTextStructure(fixture('main.gd', 'label.text = "Safe text"\n', 'Safe text', '"); danger(); label.text = "Other')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('main.gd', 'label.text = "Safe text"\n', 'Safe text', 'First\nSecond')), /代码结构|字符串边界/);
});

test('GD and Python triple quoted bodies permit multiline text but reject a new closing delimiter', () => {
  for (const file of ['main.gd', 'main.py', 'main.rpy']) {
    assert.equal(verifyTextStructure(fixture(file, 'text = """Safe text"""\n', 'Safe text', '第一行\n第二行 "引号"。')).valid, true);
    assert.throws(() => verifyTextStructure(fixture(file, 'text = """Safe text"""\n', 'Safe text', '"""\ndanger()\ntext = """')), /代码结构|字符串边界/);
  }
});

test('comment text is not a code literal binding', () => {
  assert.throws(() => verifyTextStructure(fixture('main.gd', '# "Safe text"\nvar count = 1\n', 'Safe text', '中文')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('main.js', '// "Safe text"\nconst count = 1;\n', 'Safe text', '中文')), /代码结构|字符串边界/);
});

test('Ruby quoted display bodies preserve code and interpolation without executing Ruby', () => {
  assert.equal(verifyTextStructure(fixture('Vocab.rb', 'module Vocab\n  Buy = "Buy goods"\nend\n', 'Buy goods', '购买物品')).valid, true);
  assert.equal(verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello #{actor.name}")\n', 'Hello #{actor.name}', '你好 #{actor.name}')).valid, true);
  assert.throws(() => verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello #{actor.name}")\n', 'Hello #{actor.name}', '你好 #{other.name}')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello")\n', 'Hello', '你好 #{danger()}')), /代码结构|字符串边界/);
  assert.equal(verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello #@@名前 #$!")\n', 'Hello #@@名前 #$!', '你好 #@@名前 #$!')).valid, true);
  assert.throws(() => verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello #$!")\n', 'Hello #$!', '你好 #$?')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('Window.rb', 'draw_text(0,0,100,24,"Hello")\n', 'Hello', '"); danger(); draw_text("new')), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('Window.rb', '# "Hello"\ndraw_text(0,0,100,24,text)\n', 'Hello', '你好')), /代码结构|字符串边界/);
  for (const before of ['value = %q{"Hello"}\n', 'value = /"Hello"/\n', 'value = `echo "Hello"`\n', '=begin\n"Hello"\n=end\n', 'value = <<TEXT\n"Hello"\nTEXT\n']) {
    assert.throws(() => verifyTextStructure(fixture('Window.rb', before, 'Hello', '你好')), /代码结构|字符串边界/);
  }
});

test('Python f-strings and bytes require a trusted codec', () => {
  for (const prefix of ['f', 'fr', 'b', 't']) {
    assert.throws(() => verifyTextStructure(fixture('main.rpy', `text = ${prefix}"Safe text"\n`, 'Safe text', '中文')), /可信格式校验器/);
  }
});

test('RenPy interpolation and tag expressions remain intact', () => {
  assert.equal(verifyTextStructure(fixture('main.rpy', 'guide "Hello [name] {b}friend{/b}"\n', 'Hello [name] {b}friend{/b}', '你好 [name] {b}朋友{/b}')).valid, true);
  for (const text of ['你好 [danger()]', '你好 \\u005bdanger()\\u005d', '你好 \\x5bdanger()\\x5d', '你好 \\133danger()\\135']) {
    assert.throws(() => verifyTextStructure(fixture('main.rpy', 'guide "Safe text"\n', 'Safe text', text)), /可信格式校验器/);
  }
  assert.throws(() => verifyTextStructure(fixture('main.rpy', 'guide "Hello \\u005bname\\u005d"\n', 'Hello \\u005bname\\u005d', '你好 \\u005bdanger()\\u005d')), /可信格式校验器/);
});

test('plain TXT spans preserve every byte outside explicit text targets', () => {
  const input = fixture('dialogue.txt', 'id,Safe text\n', 'Safe text', '中文');
  assert.deepEqual(verifyTextStructure(input), {valid:true, format:'plain-span'});
  assert.throws(() => verifyTextStructure({...input, after:Buffer.from('changed,中文\n')}), /代码结构|字符串边界/);
});

test('CSV and TSV require explicit table cells and preserve columns and unselected bytes', () => {
  const translation = '中文,\t"引号"\n下一行';
  for (const [file, delimiter] of [['dialogue.csv', ','], ['dialogue.tsv', '\t']]) {
    const before = `key${delimiter}text${delimiter}logic\r\nintro${delimiter}Safe text${delimiter}keep\r\n`;
    const flat = fixture(file, before, 'Safe text', '中文');
    assert.throws(() => verifyTextStructure(flat), {code:'FORMAT_TABLE_SCHEMA_REQUIRED'});
    const input = fixture(file, before, 'Safe text', '"中文,\t""引号""\n下一行"');
    input.units[0].locator = {...input.units[0].locator, format:'table-cell', encoding:'utf-8',
      table:{delimiter, keyColumn:'key', sourceColumn:'text', targetColumn:'text', key:'intro'}};
    input.translations['text:1'] = translation;
    assert.deepEqual(verifyTextStructure(input), {valid:true, format:'table-cells'});
    assert.throws(() => verifyTextStructure({...input, after:Buffer.from(input.after.toString().replace('keep', 'changed'))}), /non-target/);
    assert.throws(() => verifyTextStructure({...input, after:Buffer.from(before.replace('Safe text', translation))}), {code:'FORMAT_TABLE_INVALID'});
  }
});

test('Godot .tres resources keep escaped quotes, dictionary fields and longer Chinese text', () => {
  const before = '[gd_resource type="Resource" format=3]\r\n; don\'t localize this resource header\r\n\r\n[resource]\r\nlines = [{\r\n"id": "0",\r\n"text": "He said \\"Wait\\" and left.",\r\n"tags": ["calm"]\r\n}]\r\n';
  const rawSource = 'He said \\"Wait\\" and left.';
  assert.deepEqual(verifyTextStructure(fixture('dialogue.tres', before, rawSource, '他说\\"等一等\\"，然后离开了。')), { valid: true, format: 'godot-resource' });
  const broken = fixture('dialogue.tres', before, rawSource, '他说"等一等"，然后离开了。');
  assert.throws(() => verifyTextStructure(broken), error => {
    assert.match(error.message, /代码结构|字符串边界/);
    assert.equal(error.evidence.format, 'pinhao-structure-diagnostic-1');
    assert.equal(error.evidence.file, 'dialogue.tres');
    assert.ok(Number.isSafeInteger(error.evidence.first.line));
    assert.ok(Number.isSafeInteger(error.evidence.first.byteOffset));
    assert.match(error.evidence.first.reason, /字符串|引号|边界/);
    assert.ok(typeof error.evidence.first.context.before === 'string');
    assert.ok(typeof error.evidence.first.context.after === 'string');
    return true;
  });
  const nonTarget = fixture('dialogue.tres', before, rawSource, rawSource);
  nonTarget.after = Buffer.from(before.replace('"tags": ["calm"]', '"tags": ["changed"]'));
  assert.throws(() => verifyTextStructure(nonTarget), /代码结构|字符串边界/);
});

test('unimplemented code formats require a trusted structure checker', () => {
  for (const file of ['script.tjs', 'script.ks', 'script.rb', 'script.ts', 'page.html', 'data.bin']) {
    assert.throws(() => verifyTextStructure(fixture(file, 'Safe text', 'Safe text', '中文')), /可信格式校验器/);
  }
});

test('JSON uses pointers and keeps logic fields intact', () => {
  const input = {file:'data.json', before:'{"text":"Safe text","id":"keep"}', after:'{"text":"中文","id":"keep"}',
    units:[{id:'a', rawSource:'Safe text', locator:{file:'data.json', pointer:'/text'}}], translations:{a:'中文'}};
  assert.deepEqual(verifyTextStructure(input), {valid:true, format:'json-pointer'});
  assert.throws(() => verifyTextStructure({...input, after:'{"text":"中文","id":"changed"}'}), /代码结构|字符串边界/);
  assert.throws(() => verifyTextStructure(fixture('data.json', '{"text":"Safe text"}', 'Safe text', '中文')), /可信格式校验器/);
});
