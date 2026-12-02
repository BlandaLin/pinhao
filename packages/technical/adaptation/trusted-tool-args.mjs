// Trusted native tools validate every flag on the host. This table lets the call surface name the
// accepted flags and clamp page sizes, so a rejected call costs one informative answer instead of a
// whole model step spent guessing behind one opaque sentence.
const pageFlags = new Set(['--offset', '--limit']);
export const trustedToolArgs = {
  native_review: { flags: ['--file', '--group', '--offset', '--limit'], ranges: { '--limit': [1, 12] },
    hint: '本工具只接受 --file、--group、--offset、--limit（--limit 上限 12），自带分页，续页继续传返回的 nextOffset' },
  native_inspect: { flags: ['--file', '--offset', '--limit'], ranges: { '--limit': [1, 50] },
    hint: '本工具只接受 --file、--offset、--limit（--limit 上限 50），续页继续传返回的 nextOffset' },
  native_extract: { flags: [], hint: '本工具不接受任何参数，按文件查看请改用 native_inspect，类型组查看改用 native_review' },
  native_probe: { flags: [], hint: '本工具不接受任何参数' },
  native_roundtrip: { flags: [], hint: '本工具不接受任何参数' },
  native_accept: { flags: [], hint: '本工具不接受任何参数' },
  native_archive_index: { positionalPrefix: [1, 2], flags: ['--offset', '--limit', '--contains'], ranges: { '--limit': [1, 100] },
    hint: '本工具接受 [归档相对路径, 可选格式]，之后可加 --contains、--offset、--limit（上限100）；只读目录，不展开成员' },
  native_unpack: { positionalPrefix: [1, 2], flags: ['--files'],
    hint: '本工具接受 [归档相对路径, 可选格式]，之后可加 --files 及成员路径JSON数组；先用native_archive_index查看目录' },
  native_repack: { positional: 4, hint: '本工具接受 [工作目录, 输出相对路径, 格式, 原归档相对路径] 四个位置参数' },
  native_review_decide: { positional: 1, hint: '本工具接受一份 JSON 参数：一个决定或决定数组（同一文件的多组可一次提交，最多 50 条）' },
};

function toolArgumentError(tool, problem, spec) {
  return Object.assign(new Error(`${tool} 参数无效：${problem}。${spec?.hint ?? '请按主机登记的工具协议传参'}。`),
    { code: 'TOOL_ARGS_REJECTED', nextAction: `按 ${tool} 的参数协议重试：${spec?.hint ?? '查看 inspect_context 的 tools.trusted argsHint'}` });
}

/** Normalize a trusted-tool call: name rejected flags, clamp page sizes, keep positional tools intact. */
export function prepareTrustedToolArgs(tool, args) {
  const spec = trustedToolArgs[tool];
  if (!spec) return { args: [...args], adjusted: [] };
  const listed = args.filter(arg => String(arg).startsWith('--'));
  const received = args.map(arg => String(arg)).join(' ');
  if (spec.positional !== undefined) {
    const allowed = Array.isArray(spec.positional) ? spec.positional : [spec.positional];
    if (!allowed.includes(args.length)) throw toolArgumentError(tool,
      `需要 ${allowed.join(' 或 ')} 个位置参数，实际收到 ${args.length} 个（${received || '空'}）`, spec);
    return { args: [...args], adjusted: [] };
  }
  let start = 0;
  if (spec.positionalPrefix) {
    const firstFlag = args.findIndex(arg => String(arg).startsWith('--'));
    start = firstFlag < 0 ? args.length : firstFlag;
    if (!spec.positionalPrefix.includes(start)) throw toolArgumentError(tool, `需要 ${spec.positionalPrefix.join(' 或 ')} 个前置位置参数，实际收到 ${start} 个`, spec);
  }
  const prepared = args.slice(0, start), adjusted = [];
  for (let index = start; index < args.length; index += 2) {
    const name = args[index], value = args[index + 1];
    if (typeof name !== 'string' || !name.startsWith('--') || !spec.flags.includes(name)) throw toolArgumentError(tool,
      `不认识参数 ${String(name).slice(0, 60)}${listed.length ? `（本次收到 ${listed.join('、')}）` : ''}；可用的是 ${spec.flags.join('、') || '无'}`, spec);
    if (value === undefined) throw toolArgumentError(tool, `参数 ${name} 缺少取值`, spec);
    if (!pageFlags.has(name)) { prepared.push(name, String(value)); continue; }
    let number = Number(value);
    if (!Number.isSafeInteger(number) || number < 0) throw toolArgumentError(tool,
      `参数 ${name} 需要非负整数，收到 ${JSON.stringify(value)}`, spec);
    const range = spec.ranges?.[name];
    if (range) {
      const clamped = Math.min(Math.max(number, range[0]), range[1]);
      if (clamped !== number) adjusted.push({ flag: name, from: number, to: clamped });
      number = clamped;
    }
    prepared.push(name, String(number));
  }
  return { args: prepared, adjusted };
}

/** The host rejects unregistered tool arguments with one opaque sentence; restate it with facts. */
export function rejectedToolArguments(tool, args, error) {
  const spec = trustedToolArgs[tool];
  const received = args.map(arg => String(arg)).join(' ').slice(0, 200);
  const flags = args.filter(arg => String(arg).startsWith('--'));
  const allowed = spec?.flags ? (spec.flags.join('、') || '无参数') : '见 inspect_context 的 tools.trusted argsHint';
  return Object.assign(new Error(`${tool} 的参数被主机校验拒绝（收到：${received || '空'}${flags.length ? `；参数名：${flags.join('、')}` : ''}）。允许的参数是 ${allowed}。${spec?.hint ?? ''}`),
    { code: error.code ?? 'TOOL_ARGS_REJECTED', nextAction: `按允许的参数重试：${allowed}。${spec?.hint ?? ''}` });
}
