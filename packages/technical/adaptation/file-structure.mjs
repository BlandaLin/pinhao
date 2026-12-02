import { isDeepStrictEqual } from 'node:util';
import { assertJsonFieldWritable } from '../json-field-policy.mjs';
import { replaceEmbeddedText } from '../embedded-text.mjs';
import { decodeGameJson } from '../game-json.mjs';
import { assertScriptFieldsWritable } from '../script-field-policy.mjs';
import { formatFailure, verifyCheckedUtf8Spans } from './format-capabilities.mjs';
import { verifyGodotLines } from './godot-line-source.mjs';
import { verifyByteSpans, verifySpanSyntax } from './literal-structure.mjs';

export function jsonTarget(root, pointer) {
  if (typeof pointer !== 'string' || !pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw new Error('JSON 文字定位须为明确的字段指针');
  const parts = pointer.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'));
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, part)) throw new Error('JSON 文字指针超出原版结构');
    parent = parent[part];
  }
  const key = parts.at(-1);
  if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) throw new Error('JSON 文字字段已经变化');
  return { parent, key };
}

export function jsonWritebackPair(before, after, file) {
  let source, output;
  try { source = decodeGameJson(before); output = decodeGameJson(after); }
  catch (cause) { throw Object.assign(new Error(`JSON 定位的资源须为 UTF-8 或带字节顺序标记的 UTF-16：${file}`, { cause }), { code: 'FORMAT_STRUCTURE_INVALID' }); }
  if (source.encoding !== output.encoding) throw formatFailure('FORMAT_PRESERVATION_FAILED', `回写改变了原版 JSON 的编码：${file}`);
  return [source.value, output.value];
}

function verifyJsonFields(before, after, file, located, translations, representationContracts) {
  const [original, actual] = jsonWritebackPair(before, after, file);
  for (const unit of located) {
    const { parent, key } = jsonTarget(original, unit.locator.pointer);
    if (unit.locator.segment) {
      replaceEmbeddedText({ file, document: original, locator: unit.locator, source: unit.rawSource,
        translation: Object.hasOwn(translations, unit.id) ? translations[unit.id] : unit.rawSource, contract: representationContracts[unit.id] });
    } else {
      assertJsonFieldWritable({ file, document: original, pointer: unit.locator.pointer });
      if (parent[key] !== unit.rawSource) throw new Error(`JSON 定位的原文不一致：${unit.id}`);
      if (Object.hasOwn(translations, unit.id)) Object.defineProperty(parent, key, { value: translations[unit.id], writable: true, configurable: true, enumerable: true });
    }
    const target = jsonTarget(actual, unit.locator.pointer);
    if (target.parent[target.key] !== parent[key]) throw Object.assign(new Error(`改文回读不一致：${unit.id} (${file}${unit.locator.pointer})`), { code: 'ADAPTER_TEXT_READBACK', evidence: { file, unitId: unit.id, locator: unit.locator, expected: parent[key], actual: target.parent[target.key] } });
  }
  if (!isDeepStrictEqual(original, actual)) throw new Error(`回写改变了文字定位之外的逻辑或资源引用：${file}`);
}

// The host selects the representation from its qualified plan before supplying bytes.
export function verifyFileStructure(before, after, units, translations, { file, kind, representationContracts = {}, lineSource, builtinSyntax = true }) {
  try {
    let spans = new Map();
    if (kind === 'unchanged') {
      if (!before.equals(after)) throw formatFailure('FORMAT_NON_TARGET_BYTES_CHANGED', `非文字资源发生变化：${file}`, { field: 'after', file });
    } else if (kind === 'checked-utf8') {
      spans = verifyCheckedUtf8Spans({ file, before, after, units, translations }).outputSpans;
    } else if (kind === 'json-pointer') {
      verifyJsonFields(before, after, file, units, translations, representationContracts);
    } else if (kind === 'utf8-span') {
      assertScriptFieldsWritable({ file, before, units });
      const verified = verifyByteSpans(before, after, units, translations, file);
      for (const { id, afterStart, afterEnd } of verified) {
        spans.set(id, { byteStart: afterStart, byteEnd: afterEnd });
      }
      if (lineSource) {
        if (!verifyGodotLines({ file, source: lineSource, before, units, translations })) {
          throw formatFailure('FORMAT_STRUCTURE_INVALID', `可信格式结构校验未通过：${file}`, { field: 'locator', file });
        }
      } else if (builtinSyntax) {
        verifySpanSyntax(file, before, after, verified, translations);
      }
    } else {
      throw formatFailure('FORMAT_LOCATOR_UNSUPPORTED', `资源定位需要可信格式校验器：${file}；可保留候选并补充格式能力后重验`);
    }
    return { spans };
  } catch (firstMismatch) {
    return { firstMismatch };
  }
}
