import path from 'node:path';
import { validateTranslation } from '../../exchange/index.mjs';
import { formatFailure } from './format-capabilities.mjs';

export const guestContracts = contracts => Object.fromEntries(Object.entries(contracts ?? {}).map(([id, contract]) => [id, { format: contract.format, target: contract.target, contractHash: contract.contractHash }]));

const control = /\\(?:[A-Za-z]+(?:\[(?:[^\[\]\r\n]|\[[^\]\r\n]*\])*\]|<[^>\r\n]*>)?|[^\r\n])|%[-+0-9.]*[dsf]|%[1-9]\d*|\r\n|\n|\r/g;
function controlPattern(file, locator) {
  if (['kag-text', 'container-member-text'].includes(locator?.format)) return new RegExp(String.raw`\[(?:[^\[\]\r\n"']|"[^"\r\n]*"|'[^'\r\n]*'|\[[^\]\r\n]*\])*\]|${control.source}`, 'g');
  if (!Number.isSafeInteger(locator?.byteStart)) return control;
  const extension = path.extname(file).toLowerCase();
  if (extension === '.rb') return new RegExp(String.raw`#\{(?:[^{}\\]|\\.)*\}|#(?:@@?|\$)(?:[\p{L}_][\p{L}\p{N}_]*|[0-9]+|-[A-Za-z]|.)|${control.source}`, 'gu');
  const escapes = extension === '.gd' ? String.raw`\\(?:u[\da-fA-F]{4}|U[\da-fA-F]{6})`
    : ['.py', '.rpy'].includes(extension) ? String.raw`\\(?:u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{2}|[0-7]{1,3})` : '';
  return escapes ? new RegExp(`${escapes}|${control.source}`, 'g') : control;
}

export function protectUnits(result, scope) {
  if (!Array.isArray(result?.units) || !result.units.length || result.units.length > 200000) throw new Error('适配器需要提取可定位的完整文字单元');
  const seen = new Set(), locators = new Set();
  return result.units.map(raw => {
    if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 300 || seen.has(raw.id) || typeof raw.source !== 'string' || raw.source.length > 200000) throw new Error('文字 ID、源文或重复定位无效');
    if (/^(?:script|image):/.test(raw.id)) throw new Error(`请为适配文字选择独立 ID 前缀；script: 与 image: 已由脚本、图像协议使用：${raw.id}`);
    seen.add(raw.id);
    const file = raw.locator?.file ?? raw.context?.file ?? raw.file;
    if (!scope.includes(file) || !raw.locator || Object.keys(raw.locator).length < 2) throw new Error(`文字缺少可回写定位：${raw.id}`);
    const locatorKey = JSON.stringify(raw.locator);
    if (locators.has(locatorKey)) {
      const span = Number.isSafeInteger(raw.locator.byteStart) && Number.isSafeInteger(raw.locator.byteEnd);
      throw formatFailure(span ? 'FORMAT_SPAN_OVERLAP' : 'FORMAT_LOCATOR_DUPLICATE', `文字存在重复回写定位：${raw.id}`, { field: 'locator', file, unitId: raw.id });
    }
    locators.add(locatorKey);
    const controls = {}, tokens = [];
    const source = raw.source.replace(controlPattern(file, raw.locator), text => {
      const key = `{{CTRL${String(tokens.length + 1).padStart(4, '0')}}}`;
      controls[key] = text; tokens.push(key); return key;
    });
    if (/\{\{|\}\}/.test(source.replace(/\{\{CTRL\d{4}\}\}/g, ''))) throw new Error(`源文保护标记存在歧义：${raw.id}`);
    const context = { ...raw.context, file, protectedControlSyntax: 'rpgmaker-v1', adaptationLocator: raw.locator };
    // The host establishes record and carrier proofs separately from guest extraction.
    for (const key of ['carrier', 'carrierHash', 'sourceContext', 'native_source_context', 'roleMap', 'formatBinding']) delete context[key];
    return { id: raw.id, legacyId: raw.id, source, rawSource: raw.source, kind: typeof raw.kind === 'string' ? raw.kind : 'text', tokens, controls, context, locator: raw.locator };
  });
}

export function unitsFromValidation(validation) {
  const { units } = validation.extraction;
  if (!validation.sourceView) return units;
  const { container, archiveHash } = validation.sourceView;
  return units.map(unit => ({ ...unit, context: { ...unit.context, carrier: container.file, carrierHash: archiveHash } }));
}

export function rawTranslations(units, input = {}) {
  const records = Array.isArray(input) ? input : Object.entries(input).map(([id, translation]) => ({ id, translation }));
  const index = new Map(units.map(unit => [unit.id, unit]));
  const seen = new Set(), result = {};
  for (const record of records) {
    const unit = index.get(record.id);
    if (!unit || seen.has(record.id)) throw new Error('译文包含未知或重复 ID');
    seen.add(record.id);
    try { validateTranslation(unit, record.translation); }
    catch (cause) { throw formatFailure('ADAPTER_TRANSLATION_INVALID', cause.message, { field: 'translations', unitId: unit.id, file: unit.locator.file }); }
    result[unit.id] = record.translation.replace(/\{\{CTRL\d{4}\}\}/g, token => unit.controls[token]);
  }
  return result;
}

export const editableBytes = unit => Buffer.byteLength(unit.source.replace(/\{\{CTRL\d{4}\}\}/g, ''));

// Use three-byte Han characters and ASCII padding for an exact UTF-8 byte length.
export function checkedSampleText(unit, length) {
  const controls = unit.tokens.join('');
  const fill = char => char.repeat(Math.floor(length / 3)) + 'a'.repeat(length % 3) + controls;
  const text = fill('译');
  return text === unit.source ? fill('文') : text;
}
