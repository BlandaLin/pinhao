import { readFile, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { checkedPath, relativeFile } from './paths.mjs';
import { decodeQuotedLiteral } from '../coverage.mjs';
import { verifyTextStructure, ordinaryScriptLiterals, parseScriptLiterals } from './literal-structure.mjs';
import { assertJsonFieldWritable } from '../json-field-policy.mjs';
import { assertScriptFieldsWritable } from '../script-field-policy.mjs';
import { selectEmbeddedText, embeddedText } from '../embedded-text.mjs';
import { decodeGameJson } from '../game-json.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const pointerFor = parts => '/' + parts.map(part => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/');
const fileOf = item => String(item.file ?? item.locator?.file ?? item.context?.file ?? '').replace(/^res:\/\//, '').replaceAll('\\', '/');
const locationKey = (file, locator) => typeof locator?.pointer === 'string' ? JSON.stringify([file, 'json', locator.pointer,
  ...(locator.segment ? [[locator.segment.syntax, locator.segment.prefix, locator.segment.suffix]] : [])])
  : Number.isSafeInteger(locator?.byteStart) && Number.isSafeInteger(locator?.byteEnd) ? JSON.stringify([file, 'utf8', locator.byteStart, locator.byteEnd]) : undefined;

function jsonValue(document, pointer) {
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) throw new Error('候选缺少精确的 JSON 字段定位');
  let value = document;
  for (const key of pointer.slice(1).split('/').map(item => item.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error('候选 JSON 字段已改变');
    value = value[key];
  }
  return value;
}

// This function is serialized into the same restricted guest as handwritten adapters.
function textAdapter(specifications, segmentText, utf16Files) {
  const files = [...new Set(specifications.map(item => item.file))];
  const encodingFor = file => Object.hasOwn(utf16Files, file) ? utf16Files[file] : 'utf-8';
  const utf8Size = text => {
    let size = 0;
    for (const character of text) { const code = character.codePointAt(0); size += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4; }
    return size;
  };
  const at = (document, pointer) => {
    const parts = pointer.slice(1).split('/').map(item => item.replace(/~1/g, '/').replace(/~0/g, '~'));
    let parent = document;
    for (const part of parts.slice(0, -1)) { if (!parent || !Object.hasOwn(parent, part)) throw new Error('JSON path changed'); parent = parent[part]; }
    const key = parts[parts.length - 1];
    if (!parent || !Object.hasOwn(parent, key) || typeof parent[key] !== 'string') throw new Error('JSON display field changed');
    return { parent, key };
  };
  const extract = host => {
    const units = [];
    for (const file of files) {
      const text = host.readText(file, encodingFor(file)), selected = specifications.filter(item => item.file === file);
      if (selected[0].pointer) {
        const document = JSON.parse(text.replace(/^\uFEFF/, ''));
        for (const item of selected) {
          const target = at(document, item.pointer);
          units.push({ id: item.id, source: item.segment ? segmentText(target.parent[target.key], item.segment) : target.parent[target.key],
            kind: 'text', context: { file, evidence: 'technical-agent-selected', ...(item.reason ? { selectionReason: item.reason } : {}) },
            locator: { file, pointer: item.pointer, ...(item.segment ? { segment: item.segment } : {}) } });
        }
      } else {
        let delta = 0, previousEnd = 0, previousByte = 0;
        for (const item of selected) {
          const start = item.literalStart + delta;
          if (text.slice(start, start + item.quote.length) !== item.quote) throw new Error('Quoted source boundary changed');
          const bodyStart = start + item.quote.length;
          let end = bodyStart;
          while (end < text.length && text.slice(end, end + item.quote.length) !== item.quote) {
            if (text[end] === '\\') end += 2; else end++;
          }
          if (end >= text.length) throw new Error('Quoted source terminator missing');
          const byteStart = previousByte + utf8Size(text.slice(previousEnd, bodyStart));
          const byteEnd = byteStart + utf8Size(text.slice(bodyStart, end));
          previousEnd = end; previousByte = byteEnd;
          units.push({ id: item.id, source: text.slice(bodyStart, end), kind: 'script_display',
            context: { file, evidence: 'technical-agent-selected', ...(item.reason ? { selectionReason: item.reason } : {}), textAdapter: { charStart: bodyStart, charEnd: end } },
            locator: { file, byteStart, byteEnd } });
          delta += end + item.quote.length - (item.literalEnd + delta);
        }
      }
    }
    return { units, coverage: files.map(file => ({ file, status: 'extracted' })) };
  };
  return {
    detect(host) { try { return { matched: extract(host).units.length === specifications.length }; } catch { return { matched: false }; } },
    extract,
    validate() { return { valid: true }; },
    roundtrip(host) { for (const file of files) host.writeBytes(file, host.readBytes(file)); return {}; },
    build(host, input) {
      for (const file of files) {
        const encoding = encodingFor(file);
        let text = host.readText(file, encoding);
        const selected = input.units.filter(item => item.locator.file === file);
        if (selected[0].locator.pointer) {
          const document = JSON.parse(text.replace(/^\uFEFF/, ''));
          for (const item of selected) if (Object.hasOwn(input.translations, item.id)) {
            const target = at(document, item.locator.pointer);
            const segment = item.locator.segment;
            if (segment) segmentText(target.parent[target.key], segment);
            const translated = input.translations[item.id];
            if (segment && /[\r\n\0]/.test(translated)) throw new Error('A plugin command cannot contain a new physical line or null character');
            if (segment && translated !== item.source) {
              const contract = input.representationContracts?.[item.id];
              if (contract?.format !== 'pinhao-embedded-command-contract-1') throw new Error('EMBEDDED_REPRESENTATION_PENDING');
              if (contract.target.mode === 'one-argument' && translated.includes(' ')) throw new Error('EMBEDDED_TEXT_UNREPRESENTABLE');
            }
            Object.defineProperty(target.parent, target.key, { value: segment ? segment.prefix + translated + segment.suffix : translated, enumerable: true, configurable: true, writable: true });
          }
          text = (text.startsWith('\uFEFF') ? '\uFEFF' : '') + JSON.stringify(document);
        } else {
          for (const item of selected.sort((left, right) => right.context.textAdapter.charStart - left.context.textAdapter.charStart)) if (Object.hasOwn(input.translations, item.id)) {
            const target = item.context.textAdapter;
            text = text.slice(0, target.charStart) + input.translations[item.id] + text.slice(target.charEnd);
          }
        }
        host.writeText(file, text, encoding);
      }
      return {};
    },
    assemble() { return {}; },
  };
}

async function readSource(gameDir, file) {
  const source = await checkedPath(gameDir, file);
  if ((await lstat(source)).size > 16 * 1024 * 1024) throw new Error('文字脚手架使用不超过 16 MiB 的单个文本资源');
  return readFile(source);
}

const pointerOf = candidate => candidate.locator?.pointer ?? (Array.isArray(candidate.path) ? pointerFor(candidate.path) : undefined);
const jsonPointerOf = (file, candidate) => path.extname(file).toLowerCase() === '.json' && pointerOf(candidate);

function matchLiteralTargets(file, text, candidates, tree) {
  const matchesByText = new Map(candidates.map(({ selection }) => [selection.text, []]));
  for (const literal of ordinaryScriptLiterals({ file, text }, tree)) {
    const decoded = decodeQuotedLiteral(text.slice(literal.start, literal.end));
    if (!decoded?.value.trim()) continue;
    for (const key of new Set([literal.value ?? decoded.value, decoded.body])) {
      matchesByText.get(key)?.push({ ...literal, decoded });
    }
  }
  return candidates.map(({ selection, selectionIndex }) => {
    const selectionLabel = `selections[${selectionIndex}] (0-based index) file=${JSON.stringify(file)} text=${JSON.stringify(selection.text.slice(0, 100))}`;
    const matches = matchesByText.get(selection.text);
    if (!matches.length) throw new Error(`${selectionLabel}：当前资源没有精确匹配的普通脚本文字 text；注释、正则、复杂插值及 JSON 字段不能当作普通显示字句`);
    if (selection.occurrence === undefined && matches.length !== 1) throw new Error(`${selectionLabel}：text 精确匹配 ${matches.length} 处普通字符串；请按真实源码字符串顺序明确 occurrence（从 0 开始，不计注释）`);
    const occurrence = selection.occurrence ?? 0;
    if (!Number.isSafeInteger(occurrence) || occurrence < 0 || occurrence >= matches.length) throw new Error(`${selectionLabel}：text 精确匹配 ${matches.length} 处，occurrence 合法范围为 0..${matches.length - 1}；每个不同 text 分别从 0 计数，不是 selections 数组序号；唯一匹配时可省略 occurrence`);
    return matches[occurrence];
  });
}

/** Resolve only the requested boundaries, walking the decoded file once. */
export function indexQuotedSelections(file, bytes, candidates, byText = false) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const tree = byText ? parseScriptLiterals(file, text) : undefined;
  const targets = byText ? matchLiteralTargets(file, text, candidates, tree) : candidates.map(candidate => candidate.target);

  const points = new Set();
  for (const target of targets) {
    const { start, end, render } = target ?? {};
    if ((!byText && render !== 'quoted') || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start)
      throw new Error('文字脚手架需要精确的引号字符串或 JSON 字段定位');
    points.add(start); points.add(end);
  }
  const offsets = new Map();
  let char = 0, scalar = 0, byte = 0;
  for (const point of [...points].sort((a, b) => a - b)) {
    while ((byText ? char : scalar) < point && char < text.length) {
      const code = text.codePointAt(char);
      char += code > 0xffff ? 2 : 1;
      byte += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
      scalar++;
    }
    if ((byText ? char : scalar) !== point) throw new Error('候选字符串超出资源范围');
    offsets.set(point, { char, scalar, byte });
  }
  const selected = new Map();
  const orderedLocators = candidates.map((candidate, index) => {
    const target = targets[index], start = offsets.get(target.start), end = offsets.get(target.end);
    const literal = text.slice(start.char, end.char), decoded = byText ? target.decoded : decodeQuotedLiteral(literal);
    if (!decoded || !byText && decoded.value !== candidate.source) throw new Error('候选字符串原文与当前资源不一致');
    const width = decoded.quoteBytes;
    const locator = { file, byteStart: start.byte + width, byteEnd: end.byte - width };
    const binding = { locator, rawSource: decoded.body, id: `selected:${index}` };
    selected.set(`${start.char + width}:${end.char - width}`, binding);
    return { candidate, locator, binding, source: decoded.value, scalarStart: start.scalar, scalarEnd: end.scalar,
      specification: { file, literalStart: start.char, literalEnd: end.char, quote: literal.slice(0, width) } };
  }).sort((a, b) => a.locator.byteStart - b.locator.byteStart);
  for (let i = 1; i < orderedLocators.length; i++) {
    const previous = orderedLocators[i - 1].specification, current = orderedLocators[i].specification;
    if (current.literalStart < previous.literalEnd) throw new Error('显示候选包含重复定位或重叠的字符串');
  }
  const writePermissions = orderedLocators.map(row => row.binding);
  assertScriptFieldsWritable({ file, before: bytes, units: writePermissions }, { text, selected, tree });
  // For JavaScript the literal lookup already proved these exact ordinary AST nodes.
  // Other grammars also verify escapes and embedded substitutions on unchanged bytes.
  if (byText && !tree) verifyTextStructure({ file, before: bytes, after: bytes, units: writePermissions });
  return { sourceDigest: createHash('sha256').update(bytes).digest('hex'), orderedLocators, writePermissions };
}

/** Select exact host candidates; the ordinary lab still validates and promotes the result. */
export function createTextAdapter(options) {
  return buildTextAdapter(options);
}

async function buildTextAdapter({ candidates, gameDir, engine, existingUnits = [], assignment, container, id, onSelection }, byText = false) {
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 2000) throw new Error('请选择本任务的显示文字候选');
  const documents = new Map(), specifications = [], locations = new Set(), producerHints = [];
  const sameCarrier = existingUnits.filter(unit => unit.context?.carrier === container?.file);
  const owned = new Set(sameCarrier.map(unit => locationKey(fileOf(unit), unit.locator ?? unit.context?.adaptationLocator ??
    (Array.isArray(unit.context?.path) ? { pointer: pointerFor(unit.context.path) } : undefined))).filter(Boolean));
  const ownedContainers = new Set(sameCarrier.flatMap(unit => {
    const locator = unit.locator ?? unit.context?.adaptationLocator;
    return typeof locator?.pointer === 'string' ? [JSON.stringify([fileOf(unit), locator.pointer])] : [];
  }));
  const candidateFile = candidate => relativeFile(container ? candidate.locator?.file : fileOf(candidate));
  const byFile = Map.groupBy(candidates, candidateFile);
  for (const candidate of candidates) {
    if (candidate.classification && candidate.classification !== 'display_unresolved') throw new Error('已分类为逻辑或调试输出的候选继续保留原值');
    const file = candidateFile(candidate);
    if (assignment && !assignment.files.includes(container?.file ?? file)) throw new Error('文字候选超出本次资源分工');
    let document = documents.get(file);
    if (!document) {
      document = { bytes: await readSource(gameDir, file) }; documents.set(file, document);
    }
    const pointer = pointerOf(candidate);
    let specification, locator, source = candidate.source;
    if (path.extname(file).toLowerCase() === '.json' && pointer) {
      document.json ??= decodeGameJson(document.bytes);
      const parsed = document.json.value;
      const value = jsonValue(parsed, pointer);
      if (candidate.locator?.segment) {
        locator = selectEmbeddedText({ file, document: parsed, pointer, text: candidate.source, reason: candidate.reason });
        if (JSON.stringify(locator.segment) !== JSON.stringify(candidate.locator.segment)) throw new Error('命令片段定位与主机当前解析不一致');
        if (specifications.some(item => item.file === file && item.pointer === pointer)) throw new Error('同一命令容器的显示正文必须作为一个完整语义单元选择');
        specification = { file, pointer, segment: locator.segment };
      } else {
        if (typeof value !== 'string' || value !== candidate.source) throw new Error('候选 JSON 原文与当前字段不一致');
        assertJsonFieldWritable({ file, document: parsed, pointer });
        specification = { file, pointer }; locator = { file, pointer };
      }
    } else {
      if (!document.quoted) {
        const quoted = byFile.get(file).filter(item => !jsonPointerOf(file, item));
        const index = indexQuotedSelections(file, document.bytes, quoted, byText);
        document.quoted = new Map(index.orderedLocators.map(row => [row.candidate, row]));
      }
      ({ specification, locator, source } = document.quoted.get(candidate));
    }
    const identity = locationKey(file, locator);
    if (locations.has(identity)) throw new Error('显示候选包含重复定位');
    if (owned.has(identity)) throw new Error('该文字定位已经由现有提取器处理');
    if (locator.pointer && ownedContainers.has(JSON.stringify([file, locator.pointer]))) throw new Error('该 JSON 容器已有文字写入定位，请联合修正而非新增重叠片段');
    const unitId = `text:${hash(container ? [container.file, locator] : locator)}`;
    onSelection?.(candidate.selection, locator, unitId);
    locations.add(identity); specifications.push({ ...specification, ...(candidate.reason ? { reason: candidate.reason } : {}), id: unitId });
    if (candidate.consumerHints) producerHints.push({ unitId, selector: { file, ...(pointer ? { pointer } : { text: source }) }, hints: candidate.consumerHints });
  }
  specifications.sort((left, right) => left.file.localeCompare(right.file) || (left.literalStart ?? 0) - (right.literalStart ?? 0));
  const files = [...documents.keys()].sort();
  const utf16Files = Object.fromEntries(files.flatMap(file => {
    const encoding = documents.get(file).json?.encoding;
    return encoding && encoding !== 'utf-8' ? [[file, encoding]] : [];
  }));
  const recipeKey = Object.keys(utf16Files).length ? [specifications, utf16Files] : specifications;
  return { manifest: { schemaVersion: 1, id: id ?? `text-${hash(recipeKey)}`, version: '1.0.0', engine: engine || 'unknown', scope: { files }, ...(container && { container }), license: 'GPL-3.0-or-later', sources: [] },
    code: `(${textAdapter.toString()})(${JSON.stringify(specifications)}, ${embeddedText.toString()}, ${JSON.stringify(utf16Files)})`, ...(producerHints.length?{producerHints}:{}) };
}

/** The agent selects proven display text; the host owns its protected container boundaries. */
export async function createEmbeddedSelections({ selections, gameDir, engine, existingUnits = [], assignment, id, onSelection }) {
  if (!Array.isArray(selections) || !selections.length || selections.length > 2000) throw new Error('请选择 1..2000 处命令容器内的完整显示正文');
  const documents = new Map(), candidates = [];
  for (const selection of selections) {
    const file = relativeFile(fileOf(selection));
    if (assignment && !assignment.files.includes(file)) throw new Error('显示正文来源超出当前分工，请先申请关联资源范围');
    if (!documents.has(file)) {
      const source = await checkedPath(gameDir, file);
      if ((await lstat(source)).size > 16 * 1024 * 1024) throw new Error('显示片段单个资源不超过 16 MiB');
      documents.set(file, decodeGameJson(await readFile(source)).value);
    }
    const locator = selectEmbeddedText({ file, document: documents.get(file), pointer: selection.pointer, text: selection.text, reason: selection.reason });
    candidates.push({ selection, file, source: selection.text, reason: selection.reason, ...(selection.consumerHints ? { consumerHints: selection.consumerHints } : {}), locator, classification: 'display_unresolved' });
  }
  return createTextAdapter({ candidates, gameDir, engine, existingUnits, assignment, id, onSelection });
}

/** Agent selects literal meaning; the host supplies exact existing adapter bindings, not new permissions. */
export async function createLiteralSelections({ selections, gameDir, engine, existingUnits = [], assignment, id, onSelection }) {
  if (!Array.isArray(selections) || !selections.length || selections.length > 2000) throw new Error('请选择 1..2000 处有用途依据的原文字句 text');
  const candidates = [];
  for (const [selectionIndex, selection] of selections.entries()) {
    const file = relativeFile(fileOf(selection));
    if (assignment && !assignment.files.includes(file)) throw new Error('文字选择超出本次资源分工');
    if (Object.hasOwn(selection, 'literal') || typeof selection.text !== 'string' || !selection.text.trim()) throw new Error('文字选择只接受 text 原文字句，例如 {"text":"Buy","reason":"商店购买按钮"}；不要传 literal、源码外层引号或空字符串');
    if (typeof selection.reason !== 'string' || !selection.reason.trim()) throw new Error('文字选择需要实际显示用途依据 reason');
    candidates.push({ file, selection, selectionIndex, reason: selection.reason.trim(), consumerHints: selection.consumerHints });
  }
  // Preserve selection callback and producer-hint order for interleaved files.
  const grouped = [...Map.groupBy(candidates, candidate => candidate.file).values()].flat();
  return buildTextAdapter({ candidates: grouped, gameDir, engine, existingUnits, assignment, id, onSelection }, true);
}
