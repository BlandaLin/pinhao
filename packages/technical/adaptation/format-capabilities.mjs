import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourceRoute } from '../resource-routing.mjs';
import { xp3TextProfile } from './xp3-format.mjs';
import { tableProfile } from './table-format.mjs';

export const FORMAT_CAPABILITY_PROTOCOL = 'pinhao-format-capability-1';
export const FORMAT_PLAN_PROTOCOL = 'pinhao-format-plan-1';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' && !Buffer.isBuffer(value) ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])) : value;
export const formatDigest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(canonical(value))).digest('hex');
export const formatFailure = (code, message, details = {}) => Object.assign(new Error(message), { code, evidence: { format: 'pinhao-capability-gap-1', status: /UNSUPPORTED|MISSING|REQUIRED|REVOKED|STALE/.test(code) ? 'unsupported' : 'failed', ...details } });
const spans = new Set(['.txt','.js','.mjs','.cjs','.gd','.py','.rpy','.rb','.tscn','.tres']);
export const CHECKED_UTF8_CAPABILITY = 'builtin-checked-utf8-span';
const minimumPrintableRatio = 0.5;
// Some known structured or binary suffixes do not have a discovery route yet.
const reservedExtensions = new Set([
  '.bin', '.db', '.css', '.gdshader', '.twee', '.tw', '.jsonc', '.ts', '.tsx', '.jsx',
  '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.wsf', '.hta', '.sh', '.bash', '.zsh', '.command',
]);
export function isCheckedUtf8File(file) {
  const extension = path.extname(file).toLowerCase();
  return extension.length > 1 && !/[. ]$/.test(extension) && resourceRoute(file) === 'unknown' && !reservedExtensions.has(extension);
}

const checkedFailure = (code, file, field, message, details) =>
  formatFailure(code, `${file}（${field}）：${message}`, { file, field, reasonCode: code, ...details });

export function assertCheckedUtf8Text(bytes, file, field) {
  const nul = bytes.indexOf(0);
  if (nul !== -1) throw checkedFailure('FORMAT_TEXT_NUL', file, field, '含 NUL 字节', { byteOffset: nul });
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw checkedFailure('FORMAT_UTF8_INVALID', file, field, '资源不能严格解码为 UTF-8'); }
  let printable = 0, total = 0, previousCR = false;
  for (const char of text) {
    if (!(previousCR && char === '\n')) total++;
    previousCR = char === '\r';
    const code = char.codePointAt(0);
    if (char === '\t' || char === '\r' || char === '\n') continue;
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) {
      throw checkedFailure('FORMAT_TEXT_CONTROL', file, field, '含非法控制字符', { codePoint: code, logicalIndex: total - 1 });
    }
    if (code < 0x7f || /[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/u.test(char)) printable++;
  }
  if (!total || printable < total * minimumPrintableRatio) {
    throw checkedFailure('FORMAT_TEXT_PRINTABLE_RATIO', file, field, '可打印字符比例不足 50%（CRLF 计一次换行）', { printable, total, minimumPrintableRatio });
  }
  return text;
}

function isStructuredJson(text) {
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[') return false;
  try { JSON.parse(text); return true; }
  catch { return false; }
}

export function verifyCheckedUtf8Spans({ file, before, after, units, translations = {} }) {
  if (isStructuredJson(assertCheckedUtf8Text(before, file, 'before'))) {
    throw checkedFailure('FORMAT_SPAN_CONTRACT_UNSUPPORTED', file, 'locator', '原件是完整 JSON 对象或数组，需要使用 JSON pointer 定位可写字段', { requiredLocator: 'json-pointer' });
  }
  if (after !== undefined) assertCheckedUtf8Text(after, file, 'after');
  const bomBytes = before.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  const outputSpans = new Map();
  let sourceCursor = 0, outputCursor = 0;
  const checkUntouched = end => {
    const length = end - sourceCursor;
    if (!before.subarray(sourceCursor, end).equals(after.subarray(outputCursor, outputCursor + length))) {
      throw checkedFailure('FORMAT_NON_TARGET_BYTES_CHANGED', file, 'after', '写回改变了目标 span 之外的字节', { byteStart: sourceCursor, byteEnd: end });
    }
    outputCursor += length;
  };
  for (const { id, locator, rawSource, source } of [...units].sort((a, b) => a.locator.byteStart - b.locator.byteStart)) {
    const { byteStart, byteEnd } = locator;
    if (!Number.isSafeInteger(byteStart) || byteStart < bomBytes || byteStart >= before.length) {
      throw checkedFailure('FORMAT_SPAN_RANGE', file, 'locator.byteStart', '起始字节越界或覆盖 UTF-8 BOM', { unitId: id, byteStart });
    }
    if (!Number.isSafeInteger(byteEnd) || byteEnd <= byteStart || byteEnd > before.length) {
      throw checkedFailure('FORMAT_SPAN_RANGE', file, 'locator.byteEnd', '结束字节越界或 span 为空', { unitId: id, byteEnd });
    }
    if (byteStart < sourceCursor) throw checkedFailure('FORMAT_SPAN_OVERLAP', file, 'locator.byteStart', '与前一文字 span 重叠', { unitId: id, byteStart, previousEnd: sourceCursor });
    const original = rawSource ?? source;
    if (typeof original !== 'string' || !original.isWellFormed() || !before.subarray(byteStart, byteEnd).equals(Buffer.from(original))) {
      throw checkedFailure('FORMAT_SPAN_SOURCE_MISMATCH', file, 'rawSource', '原文字节与定位的 UTF-8 内容不一致', { unitId: id });
    }
    if (after !== undefined) {
      checkUntouched(byteStart);
      const replacement = Object.hasOwn(translations, id) ? translations[id] : original;
      if (typeof replacement !== 'string' || !replacement.isWellFormed()) {
        throw checkedFailure('FORMAT_SPAN_TARGET_MISMATCH', file, 'translations', '译文须为有效 Unicode 字符串', { unitId: id });
      }
      const expected = Buffer.from(replacement);
      if (!after.subarray(outputCursor, outputCursor + expected.length).equals(expected)) {
        throw checkedFailure('FORMAT_SPAN_TARGET_MISMATCH', file, 'translations', '写回 span 与期望译文字节不一致', { unitId: id });
      }
      outputSpans.set(id, { byteStart: outputCursor, byteEnd: outputCursor + expected.length });
      outputCursor += expected.length;
    }
    sourceCursor = byteEnd;
  }
  if (after !== undefined) {
    checkUntouched(before.length);
    if (outputCursor !== after.length) throw checkedFailure('FORMAT_NON_TARGET_BYTES_CHANGED', file, 'after', '写回在资源末尾增加了非目标字节', { byteOffset: outputCursor });
  }
  return { valid: true, outputSpans };
}
export const needsGodotLineSource = unit => Number.isSafeInteger(unit.locator?.byteStart) && Number.isSafeInteger(unit.locator?.byteEnd)
  && !spans.has(path.extname(unit.locator.file).toLowerCase());
const requiredClaims = Object.freeze(['structure', 'targets', 'preservation']);
const freeze = value => {
  if (!value || typeof value !== 'object') return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
};
const locatorType = locator => typeof locator?.pointer === 'string' ? 'json-pointer'
  : Number.isSafeInteger(locator?.byteStart) && Number.isSafeInteger(locator?.byteEnd) ? 'utf8-span'
  : Array.isArray(locator?.nativePath) ? 'native-path' : 'unknown';
const spanFields = new Set(['file', 'byteStart', 'byteEnd', 'format', 'encoding']);

function checkedSpanLocator(unit) {
  const locator = unit.locator;
  const field = Object.keys(locator).find(key => !spanFields.has(key))
    ?? (locator.format !== undefined && locator.format !== 'utf8-span' ? 'format' : undefined)
    ?? (locator.encoding !== undefined && !/^utf-?8$/i.test(locator.encoding) ? 'encoding' : undefined);
  if (field) throw checkedFailure('FORMAT_SPAN_CONTRACT_UNSUPPORTED', locator.file, `locator.${field}`,
    '自定义 UTF-8 字节定位与声明的结构定位或编码不一致', { unitId: unit.id });
}

export const FORMAT_KERNEL_FILES = ['literal-structure.mjs', 'file-structure.mjs', 'godot-line-source.mjs', 'adapter-lab.mjs',
  'adapter-container-build.mjs', 'adapter-execution.mjs', 'adapter-proofs.mjs', 'adapter-publication.mjs',
  'adapter-recipes.mjs', 'adapter-records.mjs', 'adapter-units.mjs', 'adapter-validation.mjs', '../resource-routing.mjs', '../embedded-command-contract.mjs',
  '../embedded-consumer-chain.mjs', 'format-capabilities.mjs', 'format-verification.mjs', 'xp3-format.mjs', 'table-format.mjs',
  'table-adapter.mjs', '../native-embedded.mjs', '../embedded-text.mjs', '../game-json.mjs', '../../runtime/rpgmaker-plugins.mjs'];

/** Bundlers embed the exact source identities before relocating the modules. */
export async function readFormatKernelIdentity() {
  if (typeof __PINHAO_FORMAT_KERNEL__ !== 'undefined') return __PINHAO_FORMAT_KERNEL__;
  const root = path.dirname(fileURLToPath(import.meta.url));
  const content = {};
  for (const file of FORMAT_KERNEL_FILES) content[file] = formatDigest(await readFile(path.resolve(root, file)));
  return content;
}

/** Host profiles are software configuration, never candidate manifest capabilities. */
export async function createFormatCapabilities({ profiles = [] } = {}) {
  const content = typeof __PINHAO_FORMAT_KERNEL__ === 'undefined' ? await readFormatKernelIdentity() : __PINHAO_FORMAT_KERNEL__;
  if (FORMAT_KERNEL_FILES.some(file => !/^[a-f0-9]{64}$/.test(content?.[file] ?? ''))) throw new Error('Missing built-in format implementation identity');
  const hostKernelDigest=formatDigest(content);
  const builtins = [
    { capabilityId: 'builtin-json-pointer', profileFamily: 'json', locatorContracts: ['json-pointer'], claims: requiredClaims, integrationModes: ['independent', 'json-pointer'], limits: { byteExactRoundtrip: true, encodings: ['utf-8', 'utf-16le with BOM', 'utf-16be with BOM'] }, contentRef: { implementationDigest: content['adapter-lab.mjs'] } },
    { capabilityId: 'builtin-utf8-span', profileFamily: 'utf8-text', locatorContracts: ['utf8-span'], claims: requiredClaims, integrationModes: ['independent', 'utf8-span'], limits: { extensions: [...spans], guarantees: 'plain span / supported literal grammar; not arbitrary CSV or engine semantics' }, contentRef: { implementationDigest: content['literal-structure.mjs'] } },
    { capabilityId: 'builtin-godot-display-lines', profileFamily: 'godot-lines', locatorContracts: ['utf8-span'], claims: requiredClaims, integrationModes: ['independent','utf8-span'], limits: { source: 'sealed native canvas reader', unit: 'whole line' }, contentRef: { implementationDigest: content['godot-line-source.mjs'] } },
    { capabilityId: 'builtin-mv-command356', profileFamily: 'mv-command356', locatorContracts: ['json-pointer'], claims: requiredClaims, integrationModes: ['independent', 'json-pointer'], limits: { mapping: ['one-argument','joined-range-before-tail'], qualifiedActiveConsumersRequired: true }, contentRef: { implementationDigest: content['../embedded-command-contract.mjs'] } },
    xp3TextProfile({ implementationDigest: content['xp3-format.mjs'] }),
    tableProfile({ implementationDigest: content['table-format.mjs'] }),
    { capabilityId: CHECKED_UTF8_CAPABILITY, profileFamily: 'checked-utf8-text', locatorContracts: ['utf8-span'], claims: requiredClaims,
      integrationModes: ['independent', 'utf8-span'], limits: { scope: 'unknown custom suffix', encoding: 'strict UTF-8, optional BOM', minimumPrintableRatio, preservedBytes: 'all bytes outside selected spans' },
      contentRef: { implementationDigest: content['format-capabilities.mjs'] } },
  ].map(item => freeze({ ...item, contentRef:{...item.contentRef,hostKernelDigest}, protocolVersion: FORMAT_CAPABILITY_PROTOCOL, qualificationRef: `host-builtin:${item.capabilityId}:${hostKernelDigest.slice(0,24)}` }));
  const extensions = profiles.map(profile => {
    if (!profile || typeof profile.match !== 'function' || typeof profile.verify !== 'function' || typeof profile.identity !== 'function'
        || !/^[a-z][a-z0-9-]+$/.test(profile.capabilityId ?? '') || !profile.qualificationRef || typeof profile.isQualified !== 'function'
        || !profile.contentRef || ['implementationDigest','configurationDigest','dependencyLockDigest'].some(key => !/^[a-f0-9]{64}$/.test(profile.contentRef[key] ?? ''))
        || requiredClaims.some(claim => !profile.claims?.includes(claim))) throw new Error('格式能力需要宿主实现、内容/配置/依赖摘要、独立资格和完整目标/保护检查');
    return freeze({ ...profile, protocolVersion: FORMAT_CAPABILITY_PROTOCOL, contentRef: { ...profile.contentRef,hostKernelDigest }, claims: [...profile.claims], integrationModes: [...profile.integrationModes ?? []] });
  });
  const entries = new Map([...builtins, ...extensions].map(profile => [profile.capabilityId, profile]));
  if (entries.size !== builtins.length + extensions.length) throw new Error('格式能力标识重复');
  const describe = () => [...entries.values()].map(profile => {
    const { match, verify, verifyFiles, identity, read, isQualified, ...descriptor } = profile;
    return freeze({ ...descriptor, capabilityRef: formatDigest(descriptor) });
  });
  const refs = new Map(describe().map(profile => [profile.capabilityId, profile]));
  const fresh = async ref => {
    const profile = entries.get(ref.capabilityId), descriptor = refs.get(ref.capabilityId);
    return !!descriptor && descriptor.capabilityRef === ref.capabilityRef && (!profile.isQualified || await profile.isQualified(profile.qualificationRef));
  };
  const plan = async ({ units, manifest, godotLineSources = {}, purpose = 'candidate-sample', integrationMode = 'independent', allowLegacyLocators = false }) => {
    const selected = [], groups = [];
    for (const profile of [...builtins.filter(item => item.match), ...extensions]) {
      const matched = await profile.match({ units, manifest, integrationMode });
      if (!matched) continue;
      if (profile.isQualified && !await profile.isQualified(profile.qualificationRef)) throw formatFailure('FORMAT_QUALIFICATION_REVOKED', '该格式资格已撤销，保留候选并等待重新验证', { capabilityId: profile.capabilityId });
      if (!profile.integrationModes?.includes(integrationMode)) throw formatFailure('FORMAT_INTEGRATION_UNSUPPORTED', '该格式还没有当前产品组合的安全合并能力', { capabilityId: profile.capabilityId, integrationMode });
      const writeSet = [...new Set(matched.writeSet ?? [])].sort();
      if (!writeSet.length || writeSet.some(file => !manifest.scope.files.includes(file))) throw formatFailure('FORMAT_SCOPE_CONFLICT', '格式写入组超出当前配方授权范围');
      const ids = matched.unitIds ?? units.map(unit => unit.id);
      const boundUnits = units.filter(unit => ids.includes(unit.id));
      if (boundUnits.length !== ids.length) throw formatFailure('FORMAT_LOCATOR_UNSUPPORTED', '格式写入组包含未绑定文字');
      const bindings = boundUnits.map(unit => ({ id: unit.id, location: profile.identity(unit.locator), sourceHash: formatDigest(unit.rawSource ?? unit.source), protocol: 'pinhao-format-binding-1', family: profile.profileFamily ?? profile.capabilityId, capabilityRef: refs.get(profile.capabilityId).capabilityRef }));
      if (bindings.some(binding => typeof binding.location!=='string'||!binding.location)) throw formatFailure('FORMAT_LOCATOR_UNSUPPORTED', '格式缺少可信的稳定定位规则');
      selected.push(refs.get(profile.capabilityId));
      groups.push({ capabilityId: profile.capabilityId, writeSet, unitIds: ids, bindings, integrationMode: profile.integrationModes.includes('exclusive-resource-group') ? 'exclusive-resource-group' : integrationMode, groupId: formatDigest([profile.capabilityId,writeSet,bindings]) });
    }
    const grouped = new Set(groups.flatMap(group => group.unitIds));
    const groupFiles = groups.flatMap(group => group.writeSet);
    const otherFiles = new Set(groupFiles), checkedFiles = new Set();
    for (const unit of units.filter(item => !grouped.has(item.id))) {
      const locator = unit.locator ?? {}, type = locatorType(locator), file = locator.file ?? '';
      const extension = path.extname(file).toLowerCase();
      const hasSpan = Object.hasOwn(locator, 'byteStart') || Object.hasOwn(locator, 'byteEnd') || locator.format === 'utf8-span';
      if (hasSpan && type !== 'json-pointer') {
        for (const key of ['byteStart', 'byteEnd']) {
          if (!Number.isSafeInteger(locator[key])) throw checkedFailure('FORMAT_SPAN_RANGE', file, `locator.${key}`, '字节偏移必须是安全整数', { unitId: unit.id });
        }
      }
      const id = type === 'json-pointer' ? unit.locator.segment ? 'builtin-mv-command356' : 'builtin-json-pointer'
        : type === 'utf8-span' && spans.has(extension) ? 'builtin-utf8-span'
        : type === 'utf8-span' && Object.hasOwn(godotLineSources, file) ? 'builtin-godot-display-lines'
        : type === 'utf8-span' && isCheckedUtf8File(file) ? CHECKED_UTF8_CAPABILITY : null;
      if (id === CHECKED_UTF8_CAPABILITY) {
        checkedSpanLocator(unit);
        if (!refs.get(id).integrationModes.includes(integrationMode)) throw checkedFailure('FORMAT_INTEGRATION_UNSUPPORTED', file, 'integrationMode', '当前接入方式不能验证普通字节定位', { unitId: unit.id, integrationMode });
        checkedFiles.add(file);
      } else {
        otherFiles.add(file);
      }
      if (!id) {
        if (type === 'utf8-span') throw checkedFailure('FORMAT_SPAN_EXTENSION_UNSUPPORTED', file, 'locator.file',
          '该后缀需要专用格式定位，普通 UTF-8 span 仅适用于未知自定义文本后缀', { unitId: unit.id, extension });
        const hasContract = ['pointer', 'segment', 'member', 'formatPath', 'format', 'table'].some(key => Object.hasOwn(locator, key));
        if (allowLegacyLocators && !hasSpan && !hasContract) continue;
        throw checkedFailure('FORMAT_LOCATOR_UNSUPPORTED', file, 'locator', '缺少与此文字定位匹配的宿主格式能力', { unitId: unit.id, locatorType: type,
          nextActions: ['为此格式安装已资格化的 reader/locator/structure/integration profile', '保留原 candidateId 后重新运行 validate_adapter'] });
      }
      selected.push(refs.get(id));
    }
    for (const file of checkedFiles) {
      if (otherFiles.has(file)) throw checkedFailure('FORMAT_SPAN_CONTRACT_UNSUPPORTED', file, 'locator', '同一文件不能混用自定义 UTF-8 span 与其他结构定位');
    }
    if (new Set(groupFiles).size !== groupFiles.length) throw formatFailure('FORMAT_SCOPE_CONFLICT', '不同格式写入组不能分别拥有同一物理文件');
    const body = { protocol: FORMAT_PLAN_PROTOCOL, purpose, capabilityRefs: [...new Map(selected.map(item => [item.capabilityId,item])).values()], writeGroups: groups, unitBindings: groups.flatMap(group => group.bindings), unitIds: units.map(unit => unit.id), ...(Object.keys(godotLineSources).length ? {godotLineSources} : {}),
      ...(checkedFiles.size ? { checkedUtf8Files: [...checkedFiles].sort() } : {}) };
    return { ...body, planTemplateRef: formatDigest(body) };
  };
  return Object.freeze({ describe, plan, fresh, get: id => entries.get(id), fingerprint: formatDigest(describe()) });
}
