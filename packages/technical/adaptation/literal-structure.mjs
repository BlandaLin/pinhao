import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'acorn';
import { verifyTable } from './table-format.mjs';

const javascript = new Set(['.js', '.mjs', '.cjs']);
const quoted = new Set(['.gd', '.rpy', '.py', '.rb']);
// Godot's text resources have their own double-quoted Variant grammar; a generic
// quoted-literal scan misreads apostrophes in comments and cannot report a useful
// string boundary. Keep them on the same builtin-utf8-span capability, but parse them
// with the resource grammar.
const godotResource = new Set(['.tscn', '.tres']);
const plain = new Set(['.txt']);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const contextRadius = 120;
const bytes = value => Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
const replacement = (unit, translations) => Object.hasOwn(translations, unit.id) ? translations[unit.id] : unit.rawSource;

function charIndexAtByte(text, byteOffset) {
  const buffer = Buffer.from(text, 'utf8');
  let end = Math.max(0, Math.min(Number.isSafeInteger(byteOffset) ? byteOffset : 0, buffer.length));
  // Do not cut a UTF-8 sequence in half when a verifier reports a byte position.
  while (end > 0 && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end--;
  return { index: buffer.subarray(0, end).toString('utf8').length, byteOffset: end };
}

function structureContext(text, byteOffset) {
  const { index, byteOffset: at } = charIndexAtByte(text, byteOffset);
  return {
    byteOffset: at,
    line: text.slice(0, index).split('\n').length,
    context: {
      before: text.slice(Math.max(0, index - contextRadius), index),
      after: text.slice(index, index + contextRadius),
    },
  };
}

/**
 * A validator failure must carry the first offending location in the tool result.
 * The generic sentence is kept for existing callers; the evidence object is what the
 * host forwards as `diagnostics` instead of a 100 KiB raw verification plan.
 */
const failure = (file, { reason = '文字回写改变了代码结构或字符串边界', byteOffset, text, unitId } = {}) => {
  const located = typeof text === 'string' ? structureContext(text, byteOffset) : {};
  const first = {
    file,
    reason,
    ...(located.line === undefined ? {} : { line: located.line }),
    ...(located.byteOffset === undefined ? {} : { byteOffset: located.byteOffset }),
    ...(located.context === undefined ? {} : { context: located.context }),
    ...(unitId ? { unitId } : {}),
  };
  return Object.assign(new Error(`文字回写改变了代码结构或字符串边界：${file}；请使用可信格式校验器`), {
    evidence: {
      format: 'pinhao-structure-diagnostic-1',
      status: 'failed',
      file,
      failureCount: 1,
      first,
      failures: [first],
    },
  });
};

export function verifyByteSpans(before, after, units, translations, file) {
  const spans = [...units].sort((left, right) => left.locator.byteStart - right.locator.byteStart);
  const chunks = []; let cursor = 0, delta = 0;
  const seen = new Set();
  for (let index = 0; index < spans.length; index++) {
    const unit = spans[index];
    const { byteStart: start, byteEnd: end } = unit.locator;
    const value = replacement(unit, translations);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < cursor || end < start || end > before.length
        || typeof unit.id !== 'string' || seen.has(unit.id) || typeof unit.rawSource !== 'string' || typeof value !== 'string'
        || !before.subarray(start, end).equals(Buffer.from(unit.rawSource, 'utf8'))) {
      throw failure(file, { reason: start < cursor
        ? '文字定位与前一文字重叠，或 rawSource 与定位处的原文不一致'
        : '文字字节定位越界，或 rawSource 与定位处的原文不一致', byteOffset: start, text: before.toString('utf8'),
        unitId: typeof unit.id === 'string' ? unit.id : undefined });
    }
    seen.add(unit.id);
    const encoded = Buffer.from(value, 'utf8');
    chunks.push(before.subarray(cursor, start), encoded);
    spans[index] = { ...unit, afterStart: start + delta, afterEnd: start + delta + encoded.length };
    delta += encoded.length - (end - start); cursor = end;
  }
  chunks.push(before.subarray(cursor));
  const expected = Buffer.concat(chunks);
  if (!expected.equals(after)) {
    let mismatch = 0;
    const limit = Math.min(expected.length, after.length);
    while (mismatch < limit && expected[mismatch] === after[mismatch]) mismatch++;
    throw failure(file, { reason: '回写改变了目标文字 span 之外的字节，或写出的译文字节与预期不一致',
      byteOffset: mismatch, text: after.toString('utf8') });
  }
  return spans;
}

function utf8(value, file) {
  try { return decoder.decode(value); } catch { throw failure(file, { reason: '资源不能严格解码为 UTF-8' }); }
}

function offset(text, index) { return Buffer.byteLength(text.slice(0, index), 'utf8'); }

function javascriptAst(text, extension, file) {
  const modes = extension === '.mjs' ? ['module'] : extension === '.cjs' ? ['script'] : ['script', 'module'];
  let last;
  for (const sourceType of modes) {
    try { return parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true }); }
    catch (error) { last = error; /* Try the other valid JS source mode. */ }
  }
  throw failure(file, { reason: `JavaScript 语法无法解析${last?.message ? `：${last.message}` : ''}`, byteOffset: last?.pos, text });
}

function normalizeAst(value, text, bindings, used, file) {
  if (!value || typeof value !== 'object' || value instanceof RegExp) return value;
  if (Array.isArray(value)) return value.map(child => normalizeAst(child, text, bindings, used, file));
  let binding;
  if (value.type === 'Literal' && typeof value.value === 'string' && ['"', "'"].includes(text[value.start])) {
    const key = `${offset(text, value.start + 1)}:${offset(text, value.end - 1)}`;
    binding = bindings.get(key);
    if (binding) {
      if (text[value.start] !== binding.quote || text[value.end - 1] !== binding.quote) {
        throw failure(file, { reason: '绑定文字改变了原字符串的引号类型', byteOffset: offset(text, value.start), text, unitId: binding.id });
      }
      used.add(binding.id);
    }
  }
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (['start', 'end', 'loc', 'range'].includes(key)) continue;
    if (binding && ['value', 'raw'].includes(key)) result[key] = { textUnit: binding.id };
    else result[key] = normalizeAst(child, text, bindings, used, file);
  }
  return result;
}

function verifyJavascript(before, after, spans, extension, file) {
  const original = utf8(before, file), actual = utf8(after, file);
  const beforeBindings = new Map(), afterBindings = new Map();
  for (const unit of spans) {
    const { byteStart, byteEnd } = unit.locator;
    const quote = String.fromCharCode(before[byteStart - 1] ?? 0);
    if (!['"', "'"].includes(quote) || before[byteEnd] !== before[byteStart - 1]) {
      throw failure(file, { reason: '文字定位没有落在完整的引号字符串内', byteOffset: byteStart, text: utf8(before, file), unitId: unit.id });
    }
    const binding = { id: unit.id, quote };
    beforeBindings.set(`${byteStart}:${byteEnd}`, binding);
    afterBindings.set(`${unit.afterStart}:${unit.afterEnd}`, binding);
  }
  const originalUsed = new Set(), actualUsed = new Set();
  const first = normalizeAst(javascriptAst(original, extension, file), original, beforeBindings, originalUsed, file);
  const second = normalizeAst(javascriptAst(actual, extension, file), actual, afterBindings, actualUsed, file);
  if (originalUsed.size !== spans.length || actualUsed.size !== spans.length || !isDeepStrictEqual(first, second)) {
    const firstSpan = spans[0];
    throw failure(file, { reason: '回写改变了绑定字符串之外的代码结构、调用或字面量',
      byteOffset: firstSpan?.locator.byteStart, text: actual, unitId: firstSpan?.id });
  }
}

// Literal scanners report body boundaries in source order.
function forwardByteOffset(text) {
  let previous = 0, byte = 0;
  return position => {
    byte += Buffer.byteLength(text.slice(previous, position));
    previous = position;
    return byte;
  };
}

function quotedLiterals(text, file) {
  const byteAt = forwardByteOffset(text);
  const ruby = path.extname(file).toLowerCase() === '.rb';
  const result = []; let cursor = 0;
  while (cursor < text.length) {
    if (ruby) {
      const atLine = cursor === 0 || text[cursor - 1] === '\n';
      const block = atLine && /^=begin(?:\s|$)/.test(text.slice(cursor));
      if (block) {
        const finish = /^=end(?:[^\r\n]*)$/gm; finish.lastIndex = cursor + 6;
        const end = finish.exec(text); if (!end) throw failure(file, { reason: 'Ruby =begin 注释块没有闭合', byteOffset: offset(text, cursor), text });
        cursor = end.index + end[0].length; continue;
      }
      const heredoc = text.startsWith('<<', cursor) && /^<<[-~]?(["']?)([A-Za-z_]\w*)\1/.exec(text.slice(cursor));
      if (heredoc) {
        const start = text.indexOf('\n', cursor + heredoc[0].length);
        const finish = new RegExp(`^[ \\t]*${heredoc[2]}[ \\t]*\\r?$`, 'gm'); finish.lastIndex = start + 1;
        const end = start >= 0 && finish.exec(text);
        if (end) { cursor = end.index + end[0].length; continue; }
      }
      const percent = text[cursor] === '%' && /^%[qQwWiIrxs]([^\w\s])/.exec(text.slice(cursor));
      let regexp = false;
      if (text[cursor] === '/') {
        let prior = cursor - 1;
        while (prior >= 0 && /\s/.test(text[prior])) prior--;
        let word = prior;
        while (word >= 0 && /[A-Za-z_]/.test(text[word])) word--;
        regexp = prior < 0 || '=(,[!?:;{'.includes(text[prior]) || text[prior] === '~'
          || ['return', 'when', 'if', 'unless'].includes(text.slice(word + 1, prior + 1));
      }
      if (percent || regexp || text[cursor] === '`') {
        const open = percent ? percent[1] : text[cursor], close = ({ '(': ')', '[': ']', '{': '}', '<': '>' })[open] ?? open;
        cursor += percent ? percent[0].length : 1;
        let depth = 1;
        while (cursor < text.length && depth) {
          if (text[cursor] === '\\') { cursor += 2; continue; }
          if (open !== close && text[cursor] === open) depth++;
          else if (text[cursor] === close) depth--;
          cursor++;
        }
        if (depth) throw failure(file, { reason: 'Ruby 字符串、正则或百分号字面量没有闭合', byteOffset: offset(text, cursor), text });
        continue;
      }
    }
    if (text[cursor] === '#') {
      const end = text.indexOf('\n', cursor); cursor = end < 0 ? text.length : end + 1; continue;
    }
    if (!['"', "'"].includes(text[cursor])) { cursor++; continue; }
    const start = cursor, character = text[cursor];
    const quote = !ruby && text.startsWith(character.repeat(3), cursor) ? character.repeat(3) : character;
    let prefixStart = cursor;
    while (!ruby && prefixStart > 0 && /[A-Za-z]/.test(text[prefixStart - 1])) prefixStart--;
    const prefix = text.slice(prefixStart, cursor);
    const unsupportedPrefix = /^[rubft]+$/i.test(prefix) && /[bft]/i.test(prefix);
    // Interpolated Python literals have nested code/quotes and need a real Python parser.
    if (/^[rubft]+$/i.test(prefix) && /[ft]/i.test(prefix)) {
      throw failure(file, { reason: '插值字符串需要对应的语言解析器，不能用普通引号规则校验', byteOffset: offset(text, start), text });
    }
    cursor += quote.length; const bodyStart = cursor;
    while (cursor < text.length && !text.startsWith(quote, cursor)) {
      if (text[cursor] === '\\') cursor += 2;
      else {
        if (quote.length === 1 && /[\r\n]/.test(text[cursor])) {
          throw failure(file, { reason: '单引号字符串内出现未转义换行', byteOffset: offset(text, cursor), text });
        }
        cursor++;
      }
    }
    if (cursor >= text.length) throw failure(file, { reason: '字符串引号没有闭合', byteOffset: offset(text, start), text });
    result.push({ start, bodyStart: byteAt(bodyStart), bodyEnd: byteAt(cursor), body: text.slice(bodyStart, cursor), quote, unsupportedPrefix,
      raw: /^[rubf]+$/i.test(prefix) && /r/i.test(prefix) });
    cursor += quote.length;
  }
  return result;
}

export function parseScriptLiterals(file, text) {
  const extension = path.extname(file).toLowerCase();
  if (javascript.has(extension)) return javascriptAst(text, extension, file);
}

/** Reuse the same syntax boundaries for host-selected ordinary source text. */
export function ordinaryScriptLiterals({ file, text }, tree) {
  const extension = path.extname(file).toLowerCase();
  if (javascript.has(extension)) {
    const result = [];
    const visit = (value, parent, field) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { for (const child of value) visit(child, parent, field); return; }
      if (value.type === 'Literal' && typeof value.value === 'string' && ['"', "'"].includes(text[value.start])) {
        const identity = ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent?.type) && field === 'key'
          || parent?.type === 'MemberExpression' && field === 'property'
          || ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(parent?.type) && field === 'source';
        if (!identity) result.push({ start: value.start, end: value.end, value: value.value });
      }
      for (const [key, child] of Object.entries(value)) if (child && typeof child === 'object') visit(child, value, key);
    };
    visit(tree ?? javascriptAst(text, extension, file));
    return result.sort((left, right) => left.start - right.start);
  }
  if (godotResource.has(extension)) return godotStrings(text, file).map(literal => ({
    start: literal.start, end: literal.start + 2 + literal.body.length,
  }));
  if (!quoted.has(extension)) throw new Error(`普通脚本文字选择不处理 ${extension || '该格式'}；JSON 使用字段 pointer 或已有 display-id，其它格式可编写适配器`);
  return quotedLiterals(text, file).filter(literal => !literal.unsupportedPrefix).map(literal => ({
    start: literal.start, end: literal.start + literal.quote.length * 2 + literal.body.length,
    ...(literal.raw ? { value: literal.body } : extension === '.rb' && literal.quote === "'"
      ? { value: literal.body.replace(/\\([\\'])/g, '$1') } : {}),
  }));
}

function rubySubstitutions(body, file) {
  const result = [];
  for (let cursor = 0; cursor < body.length; cursor++) {
    if (body[cursor] === '\\') { cursor++; continue; }
    if (body[cursor] !== '#' || !['{', '@', '$'].includes(body[cursor + 1])) continue;
    const start = cursor;
    if (body[++cursor] !== '{') {
      const token = /^#(?:@@?|\$)(?:[\p{L}_][\p{L}\p{N}_]*|[0-9]+|-[A-Za-z]|.)/u.exec(body.slice(start));
      if (!token) throw failure(file);
      result.push(token[0]); cursor = start + token[0].length - 1; continue;
    }
    let depth = 1, quote;
    while (++cursor < body.length && depth) {
      if (body[cursor] === '\\') { cursor++; continue; }
      if (quote) { if (body[cursor] === quote) quote = undefined; continue; }
      if (['"', "'"].includes(body[cursor])) { quote = body[cursor]; continue; }
      if (body[cursor] === '{') depth++;
      else if (body[cursor] === '}') depth--;
    }
    if (depth) throw failure(file);
    result.push(body.slice(start, cursor)); cursor--;
  }
  return result;
}

function verifyQuotedEscapes(literal, extension, file, text) {
  if (literal.raw || !['.gd', '.py', '.rpy'].includes(extension)) return;
  const godot = extension === '.gd';
  const invalid = (reason, charIndex) => {
    throw failure(file, { reason, byteOffset: literal.bodyStart + Buffer.byteLength(literal.body.slice(0, charIndex)), text });
  };
  let highSurrogate = false;
  for (let cursor = 0; cursor < literal.body.length; cursor++) {
    if (literal.body[cursor] !== '\\') {
      if (highSurrogate) invalid('Unicode 高代理项后缺少配对的低代理项', cursor);
      continue;
    }
    const escaped = literal.body[++cursor];
    if (escaped === undefined) invalid('字符串末尾的转义符没有可转义字符', cursor);
    const width = escaped === 'u' ? 4 : escaped === 'U' ? (godot ? 6 : 8) : escaped === 'x' && !godot ? 2 : 0;
    if (width) {
      const digits = literal.body.slice(cursor + 1, cursor + 1 + width);
      if (digits.length !== width || !/^[\da-fA-F]+$/.test(digits)) invalid('Unicode/十六进制转义位数或字符无效', cursor);
      const code = Number.parseInt(digits, 16);
      if (code > 0x10ffff) invalid('Unicode 转义码点超出范围', cursor);
      if (godot) {
        const lowSurrogate = code >= 0xdc00 && code <= 0xdfff;
        if (highSurrogate !== lowSurrogate) invalid('Godot Unicode 转义的高低位代理项没有成对出现', cursor);
        highSurrogate = code >= 0xd800 && code <= 0xdbff;
      }
      cursor += width;
    } else {
      if (highSurrogate || godot && !/[abfnrtv\\'"\r\n]/.test(escaped)) invalid('Godot 字符串包含不支持的转义序列', cursor);
      if (!godot && escaped === 'N') invalid('Python/RenPy 的 \\N{...} 命名转义需要对应解析器', cursor);
      if (escaped === '\r' && literal.body[cursor + 1] === '\n') cursor++;
    }
  }
  if (highSurrogate) invalid('Unicode 高代理项后缺少配对的低代理项', literal.body.length);
}

function renpySubstitutions(text, file) {
  const result = [];
  for (let cursor = 0; cursor < text.length; cursor++) {
    if (!['[', '{'].includes(text[cursor])) continue;
    const open = text[cursor], close = open === '[' ? ']' : '}';
    if (text[cursor + 1] === open) { cursor++; continue; }
    const start = cursor; let depth = 1;
    while (++cursor < text.length && depth) {
      if (text[cursor] === '\\') cursor++;
      else if (text[cursor] === open) depth++;
      else if (text[cursor] === close) depth--;
    }
    if (depth) throw failure(file);
    result.push(text.slice(start, cursor)); cursor--;
  }
  return result;
}

function pythonText(text, raw, file) {
  if (raw) return text;
  if (/\\N\{/.test(text)) throw failure(file);
  const simple = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return text.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{2}|[0-7]{1,3}|[\\'"abfnrtv]|\r?\n)/g, (_, value) => {
    if (/^[uUx]/.test(value)) {
      const code = Number.parseInt(value.slice(1), 16);
      if (code > 0x10ffff) throw failure(file);
      return String.fromCodePoint(code);
    }
    if (/^[0-7]/.test(value)) return String.fromCodePoint(Number.parseInt(value, 8));
    if (/[\r\n]/.test(value)) return '';
    return simple[value] ?? value;
  });
}

function verifyQuoted(before, after, spans, extension, file, translations) {
  const originalText = utf8(before, file), actualText = utf8(after, file);
  const original = quotedLiterals(originalText, file);
  const actual = quotedLiterals(actualText, file);
  for (const unit of spans) {
    const first = original.find(item => item.bodyStart === unit.locator.byteStart && item.bodyEnd === unit.locator.byteEnd);
    if (!first) {
      throw failure(file, { reason: '原文该字节位置不在完整的引号字符串正文内（可能落在注释或代码结构上）',
        byteOffset: unit.locator.byteStart, text: originalText, unitId: unit.id });
    }
    const second = actual.find(item => item.bodyStart === unit.afterStart && item.bodyEnd === unit.afterEnd);
    if (!second) {
      throw failure(file, { reason: '回写后该位置没有形成完整的字符串正文；译文可能包含未转义引号/换行，或改变了原字符串边界',
        byteOffset: unit.afterStart, text: actualText, unitId: unit.id });
    }
    if (first.unsupportedPrefix || second.unsupportedPrefix || first.quote !== second.quote || first.raw !== second.raw) {
      throw failure(file, { reason: '回写改变了原字符串的引号类型或原始字面量标记',
        byteOffset: unit.afterStart, text: actualText, unitId: unit.id });
    }
    verifyQuotedEscapes(first, extension, file, originalText);
    verifyQuotedEscapes(second, extension, file, actualText);
    if (extension === '.rb' && first.quote === '"' && !isDeepStrictEqual(
      rubySubstitutions(first.body, file), rubySubstitutions(second.body, file))) {
      throw failure(file, { reason: 'Ruby 插值表达式在回写中发生变化', byteOffset: unit.afterStart, text: actualText, unitId: unit.id });
    }
    if (extension === '.rpy' && !isDeepStrictEqual(
      renpySubstitutions(pythonText(unit.rawSource, first.raw, file), file),
      renpySubstitutions(pythonText(replacement(unit, translations), second.raw, file), file))) {
      throw failure(file, { reason: 'RenPy 插值或标签表达式在回写中发生变化', byteOffset: unit.afterStart, text: actualText, unitId: unit.id });
    }
  }
}

function verifyJson(before, after, units, translations, file) {
  let original, actual;
  let beforeText, afterText;
  try {
    beforeText = utf8(before, file).replace(/^\uFEFF/, ''); afterText = utf8(after, file).replace(/^\uFEFF/, '');
    original = JSON.parse(beforeText); actual = JSON.parse(afterText);
  } catch { throw failure(file, { reason: 'JSON 资源无法解析为对象或数组', text: afterText }); }
  const seen = new Set();
  for (const unit of units) {
    const pointer = unit.locator.pointer;
    if (typeof pointer !== 'string' || !pointer.startsWith('/') || /~(?![01])/.test(pointer) || seen.has(pointer)) {
      throw failure(file, { reason: 'JSON pointer 无效、为空或重复', text: beforeText, unitId: unit.id });
    }
    seen.add(pointer);
    const parts = pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
    let parent = original;
    for (const part of parts.slice(0, -1)) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, part)) {
        throw failure(file, { reason: `JSON pointer 超出原版结构：${pointer}`, text: beforeText, unitId: unit.id });
      }
      parent = parent[part];
    }
    const key = parts.at(-1);
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key) || parent[key] !== unit.rawSource) {
      throw failure(file, { reason: `JSON 字段原文与定位不一致：${pointer}`, text: beforeText, unitId: unit.id });
    }
    const value = replacement(unit, translations);
    if (typeof value !== 'string') throw failure(file, { reason: `JSON 译文不是字符串：${pointer}`, text: beforeText, unitId: unit.id });
    Object.defineProperty(parent, key, { value, writable: true, configurable: true, enumerable: true });
  }
  if (!isDeepStrictEqual(original, actual)) {
    throw failure(file, { reason: '回写改变了 JSON 目标字段之外的逻辑、结构或其他字段', text: afterText });
  }
}

/**
 * Scan Godot `.tscn`/`.tres` Variant text. Only double-quoted strings are text
 * literals; `;` starts a comment and apostrophes in comments are not strings.
 * This is deliberately a string-boundary scanner, not a resource re-serializer:
 * the host already proved all bytes outside the selected spans are unchanged.
 */
function godotStrings(text, file) {
  const byteAt = forwardByteOffset(text);
  const result = []; let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] === ';') {
      const end = text.indexOf('\n', cursor);
      cursor = end < 0 ? text.length : end + 1;
      continue;
    }
    if (text[cursor] !== '"') { cursor++; continue; }
    const start = cursor++;
    const bodyStart = cursor;
    while (cursor < text.length) {
      if (text[cursor] === '\\') {
        if (cursor + 1 >= text.length) {
          throw failure(file, { reason: '字符串末尾的转义符没有可转义字符', byteOffset: offset(text, cursor), text });
        }
        // A backslash may continue the logical line across a physical newline.
        if (text[cursor + 1] === '\r' && text[cursor + 2] === '\n') { cursor += 3; continue; }
        cursor += 2;
        continue;
      }
      if (text[cursor] === '"') break;
      if (text[cursor] === '\n' || text[cursor] === '\r') {
        throw failure(file, { reason: '双引号字符串内出现未转义换行', byteOffset: offset(text, cursor), text });
      }
      cursor++;
    }
    if (cursor >= text.length) throw failure(file, { reason: '双引号字符串没有闭合', byteOffset: offset(text, start), text });
    result.push({ start, bodyStart: byteAt(bodyStart), bodyEnd: byteAt(cursor), body: text.slice(bodyStart, cursor), quote: '"' });
    cursor++;
  }
  return result;
}

function verifyGodotEscapes(literal, file, text) {
  const invalid = (reason, charIndex) => {
    throw failure(file, { reason, byteOffset: literal.bodyStart + Buffer.byteLength(literal.body.slice(0, charIndex)), text });
  };
  let highSurrogate = false;
  for (let cursor = 0; cursor < literal.body.length; cursor++) {
    if (literal.body[cursor] !== '\\') {
      if (highSurrogate) invalid('Godot Unicode 高代理项后缺少配对的低代理项', cursor);
      continue;
    }
    const escaped = literal.body[++cursor];
    if (escaped === undefined) invalid('字符串末尾的转义符没有可转义字符', cursor);
    if (escaped === 'u') {
      const digits = literal.body.slice(cursor + 1, cursor + 5);
      if (digits.length !== 4 || !/^[\da-fA-F]{4}$/.test(digits)) invalid('Godot \\u 转义需要 4 位十六进制数字', cursor);
      const code = Number.parseInt(digits, 16);
      const lowSurrogate = code >= 0xdc00 && code <= 0xdfff;
      if (highSurrogate !== lowSurrogate) invalid('Godot Unicode 转义的高低位代理项没有成对出现', cursor);
      highSurrogate = code >= 0xd800 && code <= 0xdbff;
      cursor += 4;
    } else if (escaped === 'U') {
      const digits = literal.body.slice(cursor + 1, cursor + 7);
      if (digits.length !== 6 || !/^[\da-fA-F]{6}$/.test(digits)) invalid('Godot \\U 转义需要 6 位十六进制数字', cursor);
      if (Number.parseInt(digits, 16) > 0x10ffff) invalid('Godot Unicode 转义码点超出范围', cursor);
      cursor += 6;
    } else if (!/[abfnrtv\\'"\r\n]/.test(escaped)) {
      invalid('Godot 字符串包含不支持的转义序列', cursor);
    } else if (escaped === '\r' && literal.body[cursor + 1] === '\n') cursor++;
  }
  if (highSurrogate) invalid('Godot Unicode 高代理项后缺少配对的低代理项', literal.body.length);
}

function verifyGodotResource(before, after, spans, file) {
  const originalText = utf8(before, file), actualText = utf8(after, file);
  const original = godotStrings(originalText, file);
  const actual = godotStrings(actualText, file);
  for (const unit of spans) {
    const first = original.find(item => item.bodyStart === unit.locator.byteStart && item.bodyEnd === unit.locator.byteEnd);
    if (!first) {
      throw failure(file, { reason: '原文该字节位置不是完整的 .tres/.tscn 双引号字符串正文',
        byteOffset: unit.locator.byteStart, text: originalText, unitId: unit.id });
    }
    const second = actual.find(item => item.bodyStart === unit.afterStart && item.bodyEnd === unit.afterEnd);
    if (!second) {
      throw failure(file, { reason: '回写后该位置没有形成完整的 .tres/.tscn 双引号字符串正文；译文可能包含未转义引号/换行，或改变了字符串边界',
        byteOffset: unit.afterStart, text: actualText, unitId: unit.id });
    }
    verifyGodotEscapes(first, file, originalText);
    verifyGodotEscapes(second, file, actualText);
  }
  return { valid: true, format: 'godot-resource' };
}

export { failure as structureFailure };

export function verifyTextStructure({ file, before, after, units, translations = {} }) {
  before = bytes(before); after = bytes(after);
  const extension = path.extname(file).toLowerCase();
  if (['.csv', '.tsv'].includes(extension)) {
    verifyTable({ before, after, units, translations });
    return { valid: true, format: 'table-cells' };
  }
  if (extension === '.json') {
    verifyJson(before, after, units, translations, file);
    return { valid: true, format: 'json-pointer' };
  }
  return verifySpanSyntax(file, before, after, verifyByteSpans(before, after, units, translations, file), translations);
}

// The byte pass supplies the original and translated locations of each literal.
export function verifySpanSyntax(file, before, after, spans, translations) {
  const extension = path.extname(file).toLowerCase();
  if (godotResource.has(extension)) return verifyGodotResource(before, after, spans, file);
  if (javascript.has(extension)) { verifyJavascript(before, after, spans, extension, file); return { valid: true, format: 'javascript-ast' }; }
  if (quoted.has(extension)) { verifyQuoted(before, after, spans, extension, file, translations); return { valid: true, format: 'quoted-literal' }; }
  if (plain.has(extension)) { utf8(before, file); utf8(after, file); return { valid: true, format: 'plain-span' }; }
  throw Object.assign(new Error(`资源文字定位需要可信格式校验器：${file}；可保留候选，补充匹配能力后重新验证`), { code: 'FORMAT_UNSUPPORTED', evidence: { status: 'unsupported', file, missing: ['structure'], nextActions: ['安装适用且已资格化的格式检查能力后，从原candidateId继续validate_adapter'] } });
}
