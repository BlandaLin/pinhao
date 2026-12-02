import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { readFile, lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { runSandbox, DEFAULT_LIMITS } from './sandbox.mjs';
import { checkedPath, ensureRoot, independentRoot, listFiles } from './paths.mjs';
import { formatFailure } from './format-capabilities.mjs';
import { launchManagedProcess, processEnvironment } from '../../core/managed-process.mjs';
import { PYTHON_ADAPTER_DRIVER } from './python-adapter-driver.mjs';
import { hash, resourceHashes } from './adapter-records.mjs';
import { protectUnits } from './adapter-units.mjs';

async function executeTrustedCallback(descriptor, input) {
  const controller = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('可信工具执行超时'), { code: 'ADAPTER_TOOL_TIMEOUT' })), descriptor.timeoutMs ?? 30000);
  let onAbort;
  try {
    signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('适配任务已取消', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([Promise.resolve().then(() => descriptor.execute({ ...input, signal })), aborted]);
  } finally { clearTimeout(timer); if (onAbort) signal.removeEventListener('abort', onAbort); }
}

export function createAdapterExecution({
  workerPath, limits, root, toolCatalog, trace, executionContext, storageRoot, workspaceExecution,
  fingerprintsMatch,
}) {
  const run = async (candidate, action, { gameDir, outputDir, input, signal, auxiliarySourceDir = gameDir }) => {
    const record = trace.getStore();
    try {
      let result;
      if (candidate.manifest.execution) {
        const projectId = executionContext.getStore()?.projectId;
        const workDir = await ensureRoot(path.join(storageRoot(), 'script-runs', hash([projectId, candidate.codeHash]).slice(0, 32)));
        const context = { projectId, requestId:executionContext.getStore()?.requestContext?.adaptationRequestId, gameDir, workDir, signal };
        const sourceFiles = [...new Set([...candidate.manifest.scope.files, ...candidate.manifest.execution.readFiles])].sort();
        const auxiliaryFiles = sourceFiles.filter(file => !candidate.manifest.scope.files.includes(file));
        const scopeHashes = await resourceHashes(gameDir, candidate.manifest.scope.files, { signal, maxFileBytes: limits.maxFileBytes });
        const auxiliaryHashes = await resourceHashes(auxiliarySourceDir, auxiliaryFiles, { signal, maxFileBytes: limits.maxFileBytes });
        const readHashes = { ...scopeHashes, ...auxiliaryHashes };
        await workspaceExecution.writeFile({ ...context, file: 'adapter.py', content: candidate.code });
        await workspaceExecution.writeFile({ ...context, file: 'driver.py', content: PYTHON_ADAPTER_DRIVER });
        for (const wheel of candidate.manifest.execution.wheels.filter(item => !item.url)) {
          const bytes = await readFile(await checkedPath(root, `wheel-artifacts/${wheel.sha256}-${path.basename(wheel.file)}`));
          if (hash(bytes) !== wheel.sha256) throw new Error('配方依赖摘要已变化');
          const target = await checkedPath(workDir, wheel.file, { write: true });
          await ensureRoot(path.dirname(target));
          const handle = await open(target, 'w'); try { await handle.writeFile(bytes); } finally { await handle.close(); }
        }
        const resultName = `result-${randomUUID()}.json`, resultFile = path.join(workDir, resultName);
        const request = { action, sourceDir: gameDir, auxiliarySourceDir, outputDir, input: input ?? {}, files: candidate.manifest.scope.files, readFiles: sourceFiles, resultFile, limits: { ...DEFAULT_LIMITS, ...limits } };
        let running = await workspaceExecution.run({ ...context, program: 'python', args: ['driver.py'], wheels: candidate.manifest.execution.wheels, stdin: JSON.stringify(request), timeoutMs: limits.scriptTimeoutMs ?? 900000 });
        while (running.status === 'running') running = await workspaceExecution.wait({ ...context, runId: running.runId, waitMs: 1000 });
        const evidence = { runId: running.runId, workDir, action };
        let response;
        try {
          const resultPath = await checkedPath(workDir, resultName);
          if ((await lstat(resultPath)).size > request.limits.maxResultBytes) throw new Error('结果超过 maxResultBytes');
          response = JSON.parse(await readFile(resultPath, 'utf8'));
        } catch (error) {
          throw Object.assign(new Error(`Python ${action} 未产生有效结果：${running.error ?? error.message}`), { code: running.errorCode ?? 'PYTHON_ADAPTER_RESULT', evidence });
        }
        if (running.status !== 'completed' || response?.error) throw Object.assign(new Error(`Python ${action}：${response?.error?.message ?? running.error ?? running.status}`), { code: response?.error?.code ?? running.errorCode ?? 'SCRIPT_ADAPTER_FAILED', evidence: { ...evidence, detail: response?.error } });
        if (!Object.hasOwn(response ?? {}, 'result')) throw Object.assign(new Error(`Python ${action} 结果缺少 result`), { code: 'PYTHON_ADAPTER_RESULT', evidence });
        const writes = outputDir ? (await listFiles(outputDir)).files.map(item => item.path) : [];
        if (writes.some(file => !candidate.manifest.scope.files.includes(file))) throw new Error('脚本产物包含未声明资源');
        await fingerprintsMatch(gameDir, scopeHashes, signal);
        await fingerprintsMatch(auxiliarySourceDir, auxiliaryHashes, signal);
        result = { result: response.result, writes, reads: response.reads, readHashes, listings: {}, metrics: response.metrics, evidence: { ...evidence, declaredListings: response.declaredListings } };
      } else result = await runSandbox({ code: candidate.code, action, sourceDir: gameDir, outputDir, input, allowedFiles: candidate.manifest.scope.files, signal, workerPath, limits });
      if (record) {
        record.evidence.push({ action, source: path.resolve(gameDir) === record.gameDir ? 'baseline' : 'sample', ...result });
        if (path.resolve(gameDir) === record.gameDir) {
          Object.assign(record.dependencies.files, result.readHashes);
          Object.assign(record.dependencies.listings, result.listings);
          record.dependencies.missingFiles = [...new Set([...(record.dependencies.missingFiles ?? []), ...(result.missingReads ?? [])])];
        }
      }
      return result;
    } catch (error) {
      if (record) record.evidence.push({ action, source: path.resolve(gameDir) === record.gameDir ? 'baseline' : 'sample', ...(error.evidence ?? {}), error: { code: error.code, message: error.message } });
      throw error;
    }
  };

  async function extract(candidate, gameDir, signal, detect = true, auxiliarySourceDir = gameDir) {
    if (detect) {
      const detection = (await run(candidate, 'detect', { gameDir, signal, auxiliarySourceDir })).result;
      if (typeof detection !== 'boolean' && typeof detection?.matched !== 'boolean') throw Object.assign(
        new Error('detect 返回格式无效：请返回 true/false 或 {matched: true/false}；detected、status 不是识别结果字段。请修正 detect，不必重新猜测已经读取成功的资源。'),
        { code: 'ADAPTER_DETECT_CONTRACT', evidence: { field: 'detect.matched', expected: 'boolean | {matched:boolean}', actual: detection } });
      if (detection !== true && detection?.matched !== true) throw formatFailure('ADAPTER_DETECT_MISMATCH', '适配配方与当前游戏资源特征不符', { field: 'detect.matched' });
    }
    const result = (await run(candidate, 'extract', { gameDir, signal, auxiliarySourceDir })).result;
    const units = protectUnits(result, candidate.manifest.scope.files);
    return { units, coverage: Array.isArray(result.coverage) ? result.coverage : candidate.manifest.scope.files.map(file => ({ file, status: 'extracted' })), reviewItems: result.reviewItems ?? [], images: result.images ?? [] };
  }

  return {
    run, extract,
    async runTool({ tool, args = [], gameDir, workDir, signal, projectId }) {
      const descriptor = toolCatalog[tool];
      if (!descriptor || (typeof descriptor.command !== 'string' && typeof descriptor.execute !== 'function') || typeof descriptor.validateArgs !== 'function' || !Array.isArray(args) || !args.every(arg => typeof arg === 'string') || !descriptor.validateArgs(args)) throw new Error('请使用已注册的可信工具及参数');
      workDir = await independentRoot(gameDir, workDir);
      if (typeof descriptor.execute === 'function') {
        signal?.throwIfAborted();
        return executeTrustedCallback(descriptor, { args: [...args], gameDir, workDir, signal,
          ...(descriptor.projectScoped && projectId ? { projectId } : {}) });
      }
      if (!path.isAbsolute(descriptor.command)) throw new Error('可信工具需要固定的绝对路径');
      if (!descriptor.toolRoot || !path.isAbsolute(descriptor.toolRoot)) throw new Error('可信工具需要固定的工具目录');
      const relativeCommand = path.relative(descriptor.toolRoot, descriptor.command).replaceAll(path.sep, '/');
      const commandPath = await checkedPath(descriptor.toolRoot, relativeCommand);
      if (!(await lstat(commandPath)).isFile()) throw new Error('可信工具需要普通可执行文件');
      let stdout = '', stderr = '', running, captured = 0, truncated = false;
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      const chunks = { stdout: [], stderr: [] };
      const max = descriptor.maxOutputBytes ?? 1024 * 1024;
      const append = key => chunk => {
        const bytes = chunk.subarray(0, Math.max(0, max - captured));
        captured += bytes.length; chunks[key].push(bytes);
        if (key === 'stdout') stdout += decoders[key].write(bytes); else stderr += decoders[key].write(bytes);
        if (bytes.length !== chunk.length) { truncated = true; running.stop(Object.assign(new Error('可信工具输出达到记录上限'), { code: 'ADAPTER_TOOL_OUTPUT_LIMIT' })); }
      };
      running = launchManagedProcess({ program: commandPath, args: [...(descriptor.prefixArgs ?? []), ...args], cwd: workDir, signal,
        env: processEnvironment({ PATH: path.dirname(commandPath), TEMP: workDir, TMP: workDir }), timeoutMs: descriptor.timeoutMs ?? 30000,
        onStdout: append('stdout'), onStderr: append('stderr') });
      let result, failure;
      try { result = await running.completion; } catch (error) { failure = error; }
      stdout += decoders.stdout.end(); stderr += decoders.stderr.end();
      const captureId = `tool-${randomUUID()}`, captureDir = await ensureRoot(path.join(workDir, 'tool-output', captureId));
      for (const key of ['stdout','stderr']) {
        const handle = await open(await checkedPath(captureDir, `${key}.bin`, { write: true }), 'wx');
        try { await handle.writeFile(Buffer.concat(chunks[key])); await handle.sync(); } finally { await handle.close(); }
      }
      const evidence = { captureId, captureDir, stdoutBytes: chunks.stdout.reduce((sum,bytes) => sum + bytes.length,0), stderrBytes: chunks.stderr.reduce((sum,bytes) => sum + bytes.length,0), finalized: true, truncated };
      if (failure) { failure.evidence = { ...failure.evidence, ...evidence, stdout, stderr }; throw failure; }
      return { tool, ...result, stdout, stderr, truncated, capture: evidence };
    },
  };
}
