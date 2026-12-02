import { schema, string, object } from './tool-schemas.mjs';
import { searchPublicReferences, readPublicPage } from '../research.mjs';

export function workspaceTools({
  define,
  host: { project, signal, lab, gameDir, workspaceDir, requestContext },
  research, progress,
}) {
  return {
    search_public: define('search_public', '检索公开引擎文档、格式说明与开源工具资料。', schema({ query: { type: 'string', minLength: 1, maxLength: 500 } }), ({ query }) => (research.search ?? searchPublicReferences)(query, { signal })),
    read_public: define('read_public', '读取公开 HTTPS 技术资料，主机验证 DNS、网络地址和每次重定向。', schema({ url: { type: 'string', maxLength: 4000 } }), ({ url }) => (research.read ?? readPublicPage)(url, { signal })),
    write_workspace_file: define('write_workspace_file', '在项目技术目录保存或修改脚本和笔记，expectedHash用于明确检查改动冲突。', schema({ file: string, content: { type: 'string', maxLength: 200000 }, expectedHash: { type: ['string', 'null'] } }, ['file', 'content']), async input => {
      const output = await lab.writeWorkspaceFile({ ...input, gameDir, workDir: workspaceDir });
      if (/\.(?:py|js|mjs|cjs|rb|ps1)$/i.test(input.file)) progress(`workspace-script:${output.sha256}`);
      return { ...output, root: 'work' };
    }),
    run_workspace: define('run_workspace', '运行受管Python、随包CLI或项目工作区程序。program和args分开；返回runId，后续等待原进程。脚本具有当前Windows用户权限。摸清结构或验证可解析后立即写适配器并validate_adapter，不要对同一结构反复跑探测脚本。', schema({ program: string, args: { type: 'array', items: string }, cwd: string, stdin: string, timeoutMs: { type: 'integer', minimum: 1 }, wheels: { type: 'array', items: object } }, ['program', 'args']), input => lab.runWorkspace({ ...input, projectId: project.id, gameDir, workDir: workspaceDir, requestId: requestContext?.adaptationRequestId, signal })),
    read_run: define('read_run', '分页读取保留的stdout/stderr。cursor为原始字节，sourcePage指下一原始页；预览缩短时只沿nextCall补读当前清洗证据，不能用文字长度推算源字节。', schema({ runId: string, stream: { type: 'string', enum: ['stdout', 'stderr'] }, cursor: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 262144 }, encoding: { type: 'string', enum: ['utf8', 'base64'] }, expectedCaptureGeneration: string }, ['runId']), input => lab.readRun({ ...input, gameDir, workDir: workspaceDir })),
    wait_run: define('wait_run', '等待已有runId并读取结果，不重跑进程；分页坐标与read_run相同。', schema({ runId: string, waitMs: { type: 'integer', minimum: 0, maximum: 30000 }, stream: { type: 'string', enum: ['stdout', 'stderr'] }, cursor: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 1, maximum: 262144 }, encoding: { type: 'string', enum: ['utf8', 'base64'] }, expectedCaptureGeneration: string }, ['runId']), input => lab.waitRun({ ...input, gameDir, workDir: workspaceDir })),
    prepare_dependencies: define('prepare_dependencies', '为本项目准备锁定的纯Python或预编译wheel依赖，记录版本、来源、许可证和摘要。', schema({ wheels: { type: 'array', items: object } }), input => lab.prepareDependencies({ ...input, gameDir, workDir: workspaceDir, signal })),
  };
}
