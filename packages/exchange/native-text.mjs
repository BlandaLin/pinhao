const fragmentSource = unit => typeof unit?.source === 'string' && unit.source
  ? unit.source : typeof unit?.rawSource === 'string' ? unit.rawSource : '';

// Python's str.isspace() also includes the four ASCII information separators.
const leadingSpace = /^[\p{White_Space}\x1c-\x1f]+/u;
const trailingSpace = /[\p{White_Space}\x1c-\x1f]+$/u;
const nonSpace = /[^\p{White_Space}\x1c-\x1f]/u;

const normalizeFormatNumber = digits => digits.replace(/^(-?)0+(?=[0-9])/, '$1').replace(/^-0$/, '0');

function formatSlots(text) {
  const syntax = /[^{}]+|\{\{|\}\}|\{([0-9]+) *(?:, *(-?[0-9]+) *)?(?::([^{}]*))?\}/gy;
  const slots = new Map();
  while (syntax.lastIndex < text.length) {
    const match = syntax.exec(text);
    if (!match) return undefined;
    const [slot, index, width, specifier] = match;
    if (index === undefined) continue;
    const normalizedIndex = normalizeFormatNumber(index), alignment = width === undefined ? null : normalizeFormatNumber(width);
    if (normalizedIndex.length > 7 || (alignment?.replace(/^-/, '').length ?? 0) > 7) return undefined;
    // Framework consumes adjacent escaped closing braces into the format specifier.
    let end = syntax.lastIndex;
    if (specifier !== undefined) while (text[end] === '}') end++;
    const key = JSON.stringify([normalizedIndex, alignment, specifier ?? null, end - syntax.lastIndex]);
    const entry = slots.get(key) ?? { slot, count: 0 };
    entry.count++;
    slots.set(key, entry);
  }
  return slots;
}

/**
 * Managed display fragments are concatenated or formatted by the game, so the invisible
 * separators around the controlled literal are part of the contract. A model naturally trims
 * them; restore the exact source boundaries before the candidate is validated or built.
 * Only bare outer whitespace is touched, so surrounding {{CTRL...}} tokens stay intact.
 */
export function normalizeFragmentTranslation(unit, translation) {
  if (!unit || !(unit.context?.fragment ?? isFormatTemplate(unit))) return translation;
  return normalizeFragmentText(fragmentSource(unit), unit.rawSource, translation);
}

function normalizeFragmentText(source, raw, translation) {
  if (typeof translation !== 'string' || !nonSpace.test(translation) || !nonSpace.test(source)) return translation;
  let leading = leadingSpace.exec(source)?.[0] ?? '', trailing = trailingSpace.exec(source)?.[0] ?? '';
  // A kept raw literal can still carry the bare edge that a tokenized source view lost. Never
  // take an edge that belongs to a {{CTRL...}} token, because that separator is the token itself.
  if (!leading && !source.startsWith('{{') && raw) leading = leadingSpace.exec(raw)?.[0] ?? '';
  if (!trailing && !source.endsWith('}}') && raw) trailing = trailingSpace.exec(raw)?.[0] ?? '';
  const currentLeading = leadingSpace.exec(translation)?.[0] ?? '', currentTrailing = trailingSpace.exec(translation)?.[0] ?? '';
  if (currentLeading === leading && currentTrailing === trailing) return translation;
  return `${leading}${translation.replace(leadingSpace, '').replace(trailingSpace, '')}${trailing}`;
}

const restored = (text, bindings) => text.replace(templateTokenPattern, token => bindings[token] ?? token);

function slotViolation(source, text) {
  const expected = formatSlots(source), actual = formatSlots(text);
  if (!expected || !actual) return '格式模板语法无效';
  for (const [key, { slot }] of actual) if (!expected.has(key)) return '格式占位符新增或格式改变：' + slot;
  for (const [key, { slot, count }] of expected) if ((actual.get(key)?.count ?? 0) < count) return '格式占位符缺失：' + slot;
}

// Retain the narrower provider API for callers checking only the restored format slots.
export function assertFormatSlotsPreserved(unit, translation) {
  if (unit?.context?.siteKind !== 'format-template' || typeof unit.source !== 'string'
    || typeof translation !== 'string' || translation === unit.source) return;
  const bindings = unit.context.controlBindings ?? {};
  const violation = slotViolation(restored(unit.source, bindings), restored(translation, bindings));
  if (violation) throw new Error(violation + '：' + unit.id);
}

const tokenPattern = /\{\{[^{}]+\}\}/g;
export const templateTokenPattern = /\{\{(?:CTRL|LINE)\p{Decimal_Number}{4}\}\}/gu;
// rpgmaker.CONTROL always protects a backslash, even at the end of a literal.
const rawControl = /\\|%[-+0-9.]*[dsf]|%[1-9]|[\x00-\x1f]/;
const unityDisplay = /<[^>\r\n]*>|https?:\/\/[^\p{White_Space}<>"'{}、。，；！？「」〈〉《》【】]+/iu;

// Before syntax projection, the transport marker identified the shared editable-token grammar.
export function syntaxVersionFor(context = {}) {
  if (!context.syntax) {
    if (['rpgmaker-v1', 'controls-v1'].includes(context.protectedControlSyntax)) return 'controls-v1';
    return undefined;
  }
  const version = context.syntaxVersion ?? 1;
  return typeof version === 'number' ? context.syntax + '-v' + version : version;
}

// Version-1 confirmation and button-reuse receipts hashed the base transport marker.
// Keep their original hash input when a manifest supplies more precise validation rules.
export const proofControlSyntaxV1 = context => context.syntax || context.protectedControlSyntax === 'controls-v1'
  ? 'rpgmaker-v1' : context.protectedControlSyntax;

function isTemplate(version, siteKind) {
  return siteKind === 'format-template' && (!version || version === 'controls-v1' || version === 'unity_display-v1');
}

export const isFormatTemplate = unit => isTemplate(syntaxVersionFor(unit.context), unit.context?.siteKind);

function fixedTokens(tokens, expected, bindings) {
  const movable = new Set(expected.filter(token => /^(?:\{\{|\}\}|\{[0-9][^{}]*\})$/.test(bindings[token] ?? '')));
  return tokens.filter(token => !movable.has(token));
}

export function fixedTranslationTokens(unit, tokens = unit.tokens ?? []) {
  return isFormatTemplate(unit)
    ? fixedTokens(tokens, unit.tokens ?? [], unit.context.controlBindings ?? {}) : tokens;
}

// The source and result are editable (tokenized) text. Unity also checks the restored literal.
// Older exchange rows can declare opaque token names, or supply tokens separately from source.
export function validateNativeText(syntaxVersion, siteKind, source, bindings, proposedText, options = {}) {
  if (typeof proposedText !== 'string') return ['译文必须是文字'];
  if (source && !nonSpace.test(proposedText)) return ['此显示字段需要文字'];
  const composite = isTemplate(syntaxVersion, siteKind);
  const pattern = composite ? templateTokenPattern : tokenPattern;
  const expected = options.tokens ?? source.match(pattern) ?? [];
  const fragment = options.fragment ?? composite;
  const text = fragment ? normalizeFragmentText(source, options.rawSource, proposedText) : proposedText;
  const actual = text.match(pattern) ?? [];
  const fixed = tokens => composite ? fixedTokens(tokens, expected, bindings) : tokens;
  if (JSON.stringify(fixed(actual)) !== JSON.stringify(fixed(expected))) return ['保护标记数量或顺序改变'];
  const plain = text.replace(pattern, '');
  if (!composite && /\{\{|\}\}/.test(plain)) return ['保护标记格式错误'];
  if (syntaxVersion && rawControl.test(plain)) return ['请使用已有保护标记表示换行或引擎控制符'];
  if (syntaxVersion === 'renpy-v1' && /[\[\]{}]/.test(plain)) return ['Ren’Py 标签或插值必须使用已有保护标记'];
  if (syntaxVersion === 'unity_display-v1' && (unityDisplay.test(composite ? plain.replace(/[{}]/g, ' ') : plain)
    || !composite && /[{}]/.test(plain))) return ['Unity 显示语法必须使用已有保护标记'];
  if (composite || fragment && syntaxVersion === 'unity_display-v1') {
    const literal = restored(source, bindings), translated = restored(text, bindings);
    if (!translated.startsWith(leadingSpace.exec(literal)?.[0] ?? '') || !translated.endsWith(trailingSpace.exec(literal)?.[0] ?? '')) {
      return ['显示片段必须保留首尾空白'];
    }
    const violation = composite && slotViolation(literal, translated);
    if (violation) return [violation];
  }
  return text;
}
