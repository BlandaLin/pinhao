import { normalizeConsumerHints } from './display-facts.mjs';
import { createEvidenceStore } from './evidence.mjs';
import { PYTHON_ADAPTER_PROTOCOL } from './python-adapter-driver.mjs';
import { createTableSelections } from './table-adapter.mjs';
import { hash } from './task-state.mjs';
import { createTextAdapter, createLiteralSelections, createEmbeddedSelections } from './text-adapter.mjs';
import { schema, string, consumerHintsSchema, object, pythonManifest } from './tool-schemas.mjs';

const recordWriterSelections = (operation, selections, itemIds) => {
  const requestedItems = new Map(itemIds?.map((id, index) => [selections[index], id]));
  operation.writerSelections = [];
  return (selection, locator, unitId) => operation.writerSelections.push({ selection, locator, unitId, requestedItemId: requestedItems.get(selection) });
};

export function createAdapterWorkspace({
  host: { state, signal, lab, gameDir, workspaceDir },
  candidates: { assigned, inScope },
  readableNamespaces, evidence, progress,
}) {
  const writerSource = async candidates => {
    const { container, carrierHash, sourceIndex } = candidates[0];
    if (candidates.some(item => item.container?.file !== container?.file || container &&
        (item.container.format !== container.format || item.carrierHash !== carrierHash || item.sourceIndex !== sourceIndex))) {
      throw new Error('同一份归档配方只能选择同一个包、同一来源的成员；散文件请另行提交。');
    }
    if (!container) return { sourceDir: gameDir };
    const files = [...new Set(candidates.map(item => item.locator.file))];
    const sourceDir = await lab.resolveTextArchive({ gameDir, container, files, expectedHash: carrierHash, signal });
    return { sourceDir, container, carrierHash };
  };
  const ownedCandidate = async (candidateId, validationId) => {
    const candidate = await lab.inspectAdapter({ candidateId, ...(validationId ? { validationId } : {}) });
    if (assigned && (candidate.manifest?.container ? !inScope(candidate.manifest.container.file) : !candidate.manifest?.scope?.files?.length || candidate.manifest.scope.files.some(file => !inScope(file)))) throw new Error('候选适配器属于其他资源任务，请使用本任务保存的候选');
    return candidate;
  };
  const saveAdapter = async input => {
    if (assigned && (input.manifest?.container ? !inScope(input.manifest.container.file) : !input.manifest?.scope?.files?.length || input.manifest.scope.files.some(file => !inScope(file)))) throw new Error('适配器写入范围请保持在本资源任务 assignment.files 中');
    const resolveReceipt = async reference => {
      try {
        const receiptId = typeof reference === 'string' ? reference : reference.receiptId;
        const namespaceId = typeof reference === 'object' ? reference.namespaceId : undefined;
        const namespaces = readableNamespaces();
        if (namespaceId && !namespaces[namespaceId] && namespaceId !== (await evidence.readReceipts({ limit: 1 })).namespaceId) return;
        const stores = namespaceId ? namespaces[namespaceId] ? [createEvidenceStore(namespaces[namespaceId].workspaceDir)] : [evidence]
          : [evidence, ...Object.values(namespaces).map(row => createEvidenceStore(row.workspaceDir))];
        for (const source of stores) {
          let receipt; try { receipt = await source.resolveReceipt(receiptId); } catch { continue; }
          if (receipt.phase !== 'completed' || receipt.tool !== 'read_resource' || receipt.resourceRefs?.length !== 1) return;
          const value = (await source.load(receipt.outputEvidenceId)).value;
          return { verified: true, resourceRef: receipt.resourceRefs[0], byteRange: [value.offset ?? 0, (value.offset ?? 0) + (value.returnedBytes ?? 0)] };
        }
      } catch {}
    };
    const sidecar = [...(input.producerHints ?? []), ...(input.consumerHints?.length ? [{ hints: input.consumerHints }] : [])];
    if (!sidecar.some(entry => entry.hints?.length)) {
      // Reuse real source-read navigation, never the author's display verdict or conversation.
      const index = await evidence.search({ tool: 'read_resource', limit: 1 });
      const recent = await evidence.search({ tool: 'read_resource', offset: Math.max(0, index.total - 64), limit: 64 });
      const navigation = new Map();
      for (const receipt of recent.items) {
        if (receipt.phase !== 'completed' || receipt.resourceRefs?.length !== 1 || !receipt.outputEvidenceId) continue;
        const readInput = (await evidence.load(receipt.inputEvidenceId)).value;
        if (readInput.root !== 'source') continue;
        const value = (await evidence.load(receipt.outputEvidenceId)).value;
        if (!(value.returnedBytes > 0)) continue;
        const hint = { receiptRef: { receiptId: receipt.receiptId, namespaceId: recent.namespaceId },
          resourceRef: receipt.resourceRefs[0], relation: 'investigated',
          slice: { byteStart: value.offset ?? 0, byteEnd: (value.offset ?? 0) + value.returnedBytes },
          note: '调查时实际读取的来源导航，不是显示用途结论；复核员仍须读取当前来源及消费者。' };
        navigation.set(hash([hint.resourceRef, hint.slice]), hint);
      }
      if (navigation.size) sidecar.push({ hints: [...navigation.values()] });
    }
    const producerHints = await Promise.all(sidecar.map(async entry => ({ ...(entry.selector ? { selector: entry.selector } : {}),
      ...(entry.itemIds ? { itemIds: entry.itemIds } : {}), hints: await normalizeConsumerHints(entry.hints ?? [], { resolveReceipt }) })));
    const { consumerHints, ...adapterInput } = input;
    const candidate = await lab.writeAdapter({ ...adapterInput, ...(producerHints.length ? { producerHints } : {}), gameDir, workDir: workspaceDir });
    signal?.throwIfAborted();
    state.candidateId = candidate.candidateId;
    state.validationId = null;
    state.attempts++;
    progress(`candidate:${candidate.candidateId}`);
    return { ...candidate, consumerNavigationCount: producerHints.reduce((count, entry) => count + entry.hints.length, 0),
      nextCall: { tool: 'validate_adapter', input: { candidateId: candidate.candidateId } } };
  };
  return { writerSource, ownedCandidate, saveAdapter };
}

export function tableWriterTool({
  define,
  host: { project, assignment, gameDir },
  candidates: { displayCandidates },
  adapters: { writerSource, saveAdapter },
  currentUnits,
}) {
  return {
    write_table_adapter: define('write_table_adapter', '调查实际显示消费者后选择标准CSV/TSV单元格。ZIP内的table-cell从inspect_coverage选择同一包的selections:[{candidateId,reason}]。散文件先用read_resource(view:parsed,capabilityId:builtin-table-cells)核对表头和key，selections填写file、keyColumn、sourceColumn、targetColumn、key及reason。保存后调用validate_adapter复核用途和回写，再submit_recipe。', schema({
      selections: { type: 'array', minItems: 1, maxItems: 2000, items: { anyOf: [{ type: 'object', additionalProperties: false,
        required: ['file', 'keyColumn', 'sourceColumn', 'targetColumn', 'key', 'reason'], properties: {
          file: string, keyColumn: string, sourceColumn: string, targetColumn: string, key: string,
          delimiter: { type: 'string', enum: [',', '\t'] }, reason: { type: 'string', minLength: 1, maxLength: 4000 }
        } }, { type: 'object', additionalProperties: false, required: ['candidateId', 'reason'],
          properties: { candidateId: string, reason: { type: 'string', minLength: 1, maxLength: 4000 } } }] } },
      id: string, consumerHints: consumerHintsSchema }, ['selections']), async ({ selections, id, consumerHints }, { operation }) => {
      if (!Array.isArray(selections) || !selections.length || selections.length > 2000) throw new Error('Select 1..2000 complete table display fields');
      let source = { sourceDir: gameDir };
      if (selections.some(selection => selection.candidateId !== undefined)) {
        if (selections.some(selection => typeof selection.reason !== 'string' || !selection.reason.trim() || selection.reason.length > 4000)) {
          throw new Error('Table field needs actual display consumer evidence in reason');
        }
        const available = new Map(displayCandidates().map(item => [item.id, item]));
        const candidates = selections.map(({ candidateId }) => {
          const candidate = available.get(candidateId);
          if (candidate?.classification !== 'display_unresolved' || candidate.container?.format !== 'zip'
              || candidate.locator?.format !== 'table-cell' || !/^[a-f0-9]{64}$/.test(candidate.carrierHash)) {
            throw new Error('请选择当前分工同一个包的表格候选，散文件请另行提交。');
          }
          return candidate;
        });
        source = await writerSource(candidates);
        selections = candidates.map((candidate, index) => ({ file: candidate.locator.file, ...candidate.locator.table,
          reason: selections[index].reason, candidate }));
      }
      const adapter = await createTableSelections({ selections, gameDir: source.sourceDir, engine: project.engine,
        assignment, existingUnits: currentUnits(), container: source.container, id,
        onSelection: source.container ? undefined : recordWriterSelections(operation, selections) });
      const candidate = await saveAdapter({ ...adapter, consumerHints, expectedArchiveHash: source.carrierHash });
      return { ...candidate, selectedTableFields: selections.length, nextAction: 'validate_adapter' };
    }),
  };
}

export function adapterReadTools({
  define,
  host: { project, assignment, lab },
  adapters: { ownedCandidate },
}) {
  return {
    read_adapter: define('read_adapter', '查看本任务候选代码与清单；带validationId可读取缺失格式能力的真实交接材料，不必重写已有候选。', schema({ candidateId: string, validationId: string, offset: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 2500 } }, ['candidateId']), async ({ candidateId, validationId, offset = 0, length = 2500 }) => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 2500) throw new Error('代码分页参数无效');
      const candidate = await ownedCandidate(candidateId, validationId);
      return { ...candidate, code: candidate.code.slice(offset, offset + length), codeOffset: offset, totalCodeCharacters: candidate.code.length, nextCodeOffset: offset + length < candidate.code.length ? offset + length : null };
    }),
    list_recipes: define('list_recipes', '查看本资源任务的已验证配方与来源。', schema({}), () => lab.listRecipes({ engine: /^(?:unknown|识别中|待识别|未知|)$/i.test(project.engine ?? '') ? undefined : project.engine, files: assignment?.files })),
  };
}

export function adapterDevelopmentTools({
  define,
  host: { signal, lab, gameDir },
  adapters: { ownedCandidate, saveAdapter },
  progress,
}) {
  return {
    write_adapter: define('write_adapter', '保存JavaScript对象适配器。detect返回true/false或{matched:boolean}；extract返回稳定id/source/locator的units；validate返回{valid:boolean}。consumerHints提供消费者/加载入口导航，宿主单独保存，不写入代码也不替代独立复核。Python模块请使用write_python_adapter，不在此填写manifest.execution。', schema({ manifest: object, code: { type: 'string', minLength: 1, maxLength: 120000 }, consumerHints: consumerHintsSchema, itemIds: { type: 'array', items: string, maxItems: 2000 } }, ['manifest', 'code']), input => {
      if (input.manifest?.execution) throw Object.assign(new Error('write_adapter只保存JavaScript对象；Python模块请用write_python_adapter({manifest,code,wheels?,readFiles?})，执行协议由宿主填写。'), { code: 'ADAPTER_PROTOCOL_MISMATCH' });
      return saveAdapter(input);
    }),
    write_python_adapter: define('write_python_adapter', '保存Python模块，直接定义六个同步函数detect/extract/validate/roundtrip/build/assemble(host,input)，无需stdin解析或结果文件代码。host.readText/readBytes(base64)/list只读声明资源；writeText/writeBytes仅写scope输出；通信、动作分发由宿主完成。detect返回bool或{matched:bool}，validate返回bool或{valid:bool}，extract返回{units:[...]}；build从input.translations按id回写。readFiles声明额外只读依赖，wheels使用prepare_dependencies相同锁定格式。consumerHints只作为宿主保存的消费者导航。', schema({ manifest: pythonManifest, code: { type: 'string', minLength: 1, maxLength: 120000 }, wheels: { type: 'array', items: object }, readFiles: { type: 'array', items: string, uniqueItems: true }, consumerHints: consumerHintsSchema, itemIds: { type: 'array', items: string, maxItems: 2000 } }, ['manifest', 'code']), ({ manifest, code, wheels = [], readFiles = [], consumerHints, itemIds }) => {
      if (manifest?.execution) throw Object.assign(new Error('write_python_adapter的执行协议由宿主填写，不接受manifest.execution。'), { code: 'ADAPTER_PROTOCOL_MISMATCH' });
      return saveAdapter({ manifest: { schemaVersion: 1, ...manifest, execution: { runtime: 'python', protocol: PYTHON_ADAPTER_PROTOCOL, wheels, readFiles } }, code, consumerHints, itemIds });
    }),
    patch_adapter: define('patch_adapter', '基于代码哈希替换一处精确片段，保存为新候选；旧候选保留。', schema({ candidateId: string, expectedCodeHash: string, before: { type: 'string', minLength: 1 }, after: string }), async ({ candidateId, expectedCodeHash, before, after }) => {
      const candidate = await ownedCandidate(candidateId);
      if (candidate.codeHash !== expectedCodeHash) throw new Error('候选代码已变化，请读取当前代码与哈希');
      const start = candidate.code.indexOf(before);
      if (start < 0 || candidate.code.indexOf(before, start + before.length) >= 0) throw new Error('代码替换片段需要唯一匹配');
      return saveAdapter({ manifest: candidate.manifest, code: candidate.code.slice(0, start) + after + candidate.code.slice(start + before.length), producerHints: candidate.producerHints });
    }),
    preview_adapter: define('preview_adapter', '在沙箱中运行 detect/extract/validate 的局部预览，返回完整日志证据。', schema({ candidateId: string, action: { type: 'string', enum: ['detect', 'extract', 'validate'] }, input: object }, ['candidateId']), async ({ candidateId, action = 'extract', input = {} }) => {
      await ownedCandidate(candidateId);
      if (typeof lab.previewAdapter !== 'function') throw Object.assign(new Error('当前主机需要登记适配预览能力'), { code: 'CAPABILITY_MISSING' });
      return lab.previewAdapter({ candidateId, action, input, gameDir, signal });
    }),
    run_probe: define('run_probe', '在独立小样目录试写指定译文，检查真实结构与改文回读；结果用于调查并保留完整日志。', schema({ candidateId: string, translations: object }), async ({ candidateId, translations }) => {
      await ownedCandidate(candidateId);
      if (typeof lab.runProbe !== 'function') throw Object.assign(new Error('当前主机需要登记改文试验能力'), { code: 'CAPABILITY_MISSING' });
      const output = await lab.runProbe({ candidateId, translations, gameDir, signal });
      progress(`probe:${hash([candidateId, translations, output.passed, output.error])}`);
      return output;
    }),
  };
}

export function textWriterTools({
  define,
  host: { project, assignment, gameDir },
  candidates: { displayCandidates },
  adapters: { writerSource, saveAdapter },
  currentUnits, control,
}) {
  return {
    write_text_adapter: define('write_text_adapter', '从 inspect_coverage.dynamicCandidates 选择已确认显示用途的 display-* 候选 ID。ZIP 内的 JSON 也走此入口；按 container.file 将同一包的目标字段一起选择，locator.file 是包内成员。保存后用返回的 candidateId 调用 validate_adapter，再 submit_recipe。consumerHints 可提供消费者导航。', schema({ candidateIds: { type: 'array', items: string, minItems: 1, maxItems: 2000, uniqueItems: true }, id: string, consumerHints: consumerHintsSchema }, ['candidateIds']), async ({ candidateIds, id, consumerHints }) => {
      if (!Array.isArray(candidateIds) || !candidateIds.length || candidateIds.length > 2000 || new Set(candidateIds).size !== candidateIds.length) throw new Error('请选择本任务中各不重复的显示候选 id');
      const available = new Map(displayCandidates().map(candidate => [candidate.id, candidate]));
      const candidates = candidateIds.map(candidateId => {
        const candidate = available.get(candidateId);
        if (!candidate || (candidate.classification && candidate.classification !== 'display_unresolved')) throw new Error('显示候选 id 已改变或属于其他资源任务，请重新查看 inspect_coverage');
        if (candidate.locator?.format === 'table-cell') throw new Error('请用 write_table_adapter 的 selections:[{candidateId,reason}] 选择已核对显示消费者的表格单元格。');
        return candidate;
      });
      const { sourceDir, container, carrierHash } = await writerSource(candidates);
      const adapter = await createTextAdapter({ candidates, gameDir: sourceDir, engine: project.engine, existingUnits: currentUnits(), assignment, container, id });
      const candidate = await saveAdapter({ ...adapter, consumerHints, ...(container && { expectedArchiveHash: carrierHash }) });
      return { ...candidate, selectedCandidates: candidates.length, nextAction: 'validate_adapter' };
    }),
    write_literal_adapter: define('write_literal_adapter', '调查源码后，为尚无候选的普通脚本文字生成文本适配器。selections只写file、原文字句text和实际显示用途reason；例如text:"Buy"，不搬源码外层引号和转义包装。宿主解析源字符串并生成定位；不选注释、资源/逻辑参数。occurrence是同文件相同text在真实普通字符串中的0基序号，不计注释，不是selections下标；唯一匹配省略。JSON使用已有display-id或精确pointer，不用本工具。仍须validate_adapter、submit_recipe；复杂语法/动态表达式仍可用write_adapter及脚本。', schema({
      selections: { type: 'array', minItems: 1, maxItems: 2000, items: { type: 'object', additionalProperties: false,
        required: ['file', 'text', 'reason'], properties: { file: string, text: { type: 'string', minLength: 1, description: '需要选择的原文字句，例如Buy；不要带源码外层引号。可用实际文字或必须保留的源码原始转义正文；宿主按语法解析精确匹配，不搜索注释。' },
          reason: { type: 'string', minLength: 1 }, consumerHints: consumerHintsSchema, occurrence: { type: 'integer', minimum: 0, description: '同一file内相同text在真实普通字符串中的0基匹配序号，不计注释，不是selections数组下标。唯一匹配省略；同文多处时0选第一处、1选第二处。' } } } },
      itemIds: { type: 'array', minItems: 1, maxItems: 2000, items: string }, id: string, consumerHints: consumerHintsSchema }, []), async ({ selections, itemIds, id, consumerHints }, { operation }) => {
      if (selections && itemIds) throw new Error('selections和itemIds只选一种');
      selections ??= await control.selections(itemIds ?? []);
      const adapter = await createLiteralSelections({ selections, gameDir, engine: project.engine,
        existingUnits: currentUnits(), assignment, id, onSelection: recordWriterSelections(operation, selections, itemIds) });
      const candidate = await saveAdapter({ ...adapter, consumerHints });
      return { ...candidate, selectedLiterals: selections.length, nextAction: 'validate_adapter' };
    }),
    write_embedded_text_adapter: define('write_embedded_text_adapter', '已读取受保护命令及真实显示消费者后，为命令参数内的显示正文生成精确片段适配器。每项传file、字段JSON pointer、原始显示正文text和消费者依据reason；不能把整条命令、命令身份、字号、资源ID或逻辑参数当译文。来源不在本任务时先request_scope_change。宿主保护片段外原文，仍须validate_adapter独立显示复核和安全回写，再submit_recipe。', schema({
      selections: { type: 'array', minItems: 1, maxItems: 2000, items: { type: 'object', additionalProperties: false,
        required: ['file', 'pointer', 'text', 'reason'], properties: { file: string, pointer: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 }, reason: { type: 'string', minLength: 1 }, consumerHints: consumerHintsSchema } } },
      itemIds: { type: 'array', minItems: 1, maxItems: 2000, items: string }, id: string, consumerHints: consumerHintsSchema }, []), async ({ selections, itemIds, id, consumerHints }, { operation }) => {
      if (selections && itemIds) throw new Error('selections和itemIds只选一种');
      selections ??= await control.selections(itemIds ?? []);
      const adapter = await createEmbeddedSelections({ selections, gameDir, engine: project.engine,
        existingUnits: currentUnits(), assignment, id, onSelection: recordWriterSelections(operation, selections, itemIds) });
      const candidate = await saveAdapter({ ...adapter, consumerHints });
      return { ...candidate, selectedEmbeddedTexts: selections.length, nextAction: 'validate_adapter' };
    }),
  };
}
