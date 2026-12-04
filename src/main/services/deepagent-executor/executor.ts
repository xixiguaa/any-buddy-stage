/** DeepAgent 执行器主类：组装模型、沙箱、工具与流式执行 */
import { tool } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import { createDeepAgent, LocalShellBackend, registerHarnessProfile } from 'deepagents/node';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AppService } from '../app-service.js';
import type { AgentExecutor, ExecuteAgentParams } from '../agent-executor.js';
import { OpenAIModelService } from '../openai-model-service.js';
import {
  DockerSandboxBackend,
  DEFAULT_MAX_CONCURRENT_AGENT_TASKS,
} from '../docker-sandbox-backend.js';
import type { ResolvedModelConfig, ToolDefinition, ToolExecutionResult } from '../agent-runtime-types.js';
import { AgentApprovalPendingError, ModelApiModeMismatchError } from '../agent-runtime-types.js';
import { isDockerSandboxBackend, type DockerSandboxBackendInstance } from './types.js';
import {
  buildHostExecutionEnvironment,
  installWorkspaceRuntimeProvisioningGuard,
  inspectRuntimeAvailability,
} from './runtime-environment.js';
import {
  hideTaskToolMiddleware,
  normalizeGatewayImageMiddleware,
} from './gateway-content.js';
import {
  isSameDrive,
  normalizeSandboxOutputPaths,
  sanitizeUnexportedHostPaths,
  splitThinkingAndContent,
} from './path-utils.js';
import {
  captureLocalArtifactMetadataSnapshot,
  captureSandboxArtifactSnapshot,
  exportSandboxOutputsToWorkspace,
  loadInitialWorkspaceFiles,
  recordLocalWorkspaceOutputs,
  SANDBOX_FILE_CHANGE_MANIFEST,
  type WorkspaceFileSnapshot,
} from './workspace-artifacts.js';
import {
  cleanupLegacyWorkspaceSkillCache,
  getGlobalSkillsRoot,
  installWorkspaceSkillVirtualPathGuard,
  mirrorSkillIntoRemoteSandboxBackend,
  SYSTEM_SKILL_CACHE_DIRNAME,
} from './skill-paths.js';
import {
  describeSkillConfigurationIssue,
  isApprovalPendingError,
  isFileWriteTool,
  isSuccessfulFileWriteResult,
  isSuccessfulVideoGenerationResult,
  requiresFileWrite,
  requiresVideoGeneration,
} from './delivery-guards.js';
import {
  isToolResultMessage,
  normalizeMessageContent,
  readChunkText,
  readChunkThinking,
  readMessageId,
  readNamespaceSource,
  readToolCallChunks,
  readUpdateNodeNames,
} from './message-stream.js';
import { buildToolDisplayMeta } from './tool-display.js';

// Anybuddy 只允许显式专家团成员作为子 Agent，禁用 DeepAgents 默认通用子 Agent。
registerHarnessProfile('openai', {
  generalPurposeSubagent: { enabled: false },
});

/** 创建可被运行时识别的取消异常。 */
function createAbortError() {
  const error = new Error('Agent run cancelled.');
  error.name = 'AbortError';
  return error;
}

/** 在处理流式事件前确认当前 Run 未被用户停止。 */
function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/** 匹配用户消息中的行内 Mention 标记：@[文件名](file:相对路径) 或 @[技能名](skill) */
const USER_MENTION_PATTERN = /@\[([^\]\r\n]+)\]\\?\((file(?::[^\\)\r\n]*)?|skill)\\?\)/g;
/** 允许作为视觉多模态图片自动读入的工作区图片 MIME 映射 */
const MENTION_IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
/** 自动读入工作区引用图片的单文件上限 (10 MB) */
const MAX_MENTION_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * 解析用户消息中的 @[文件名](file:相对路径) 与 @[技能名](skill) 标记（仅在内存构造 LLM 输入时使用）
 */
function parseUserMessageMentions(content: string): {
  normalizedText: string;
  files: Array<{ name: string; relativePath: string }>;
  skills: string[];
} {
  const source = content || '';
  const pattern = new RegExp(USER_MENTION_PATTERN.source, 'g');
  const fileMap = new Map<string, { name: string; relativePath: string }>();
  const skillSet = new Set<string>();
  let normalizedText = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(source)) !== null) {
    normalizedText += source.slice(lastIndex, match.index);
    const mentionName = match[1];
    const mentionMeta = match[2];

    if (mentionMeta === 'skill') {
      skillSet.add(mentionName);
      normalizedText += `技能 ${mentionName}`;
    } else {
      const rawPath = mentionMeta.startsWith('file:')
        ? mentionMeta.slice('file:'.length)
        : mentionName;
      const relativePath = rawPath.replace(/\\/g, '/').replace(/^\/+/, '') || mentionName;
      if (!fileMap.has(relativePath)) {
        fileMap.set(relativePath, { name: mentionName, relativePath });
      }
      normalizedText += relativePath;
    }

    lastIndex = pattern.lastIndex;
  }

  normalizedText += source.slice(lastIndex);
  return {
    normalizedText,
    files: Array.from(fileMap.values()),
    skills: Array.from(skillSet),
  };
}

/**
 * 若工作区中被 @ 引用的文件是常见图片，安全读取其内容并转为 data URL 供视觉模型直接识别
 */
async function readMentionedWorkspaceImageDataUrl(rootDir: string, relativePath: string): Promise<string | null> {
  const ext = path.extname(relativePath).toLowerCase().replace(/^\./, '');
  const mimeType = MENTION_IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    return null;
  }

  try {
    const normalizedRoot = path.resolve(rootDir);
    const cleanedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const targetPath = path.resolve(normalizedRoot, cleanedRel);
    const rel = path.relative(normalizedRoot, targetPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }

    const fileStat = await stat(targetPath);
    if (!fileStat.isFile() || fileStat.size > MAX_MENTION_IMAGE_BYTES) {
      return null;
    }

    const buffer = await readFile(targetPath);
    return `data:${mimeType};base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * DeepAgent 执行器依赖项
 */
type DeepAgentExecutorDependencies = {
  /** 模型解析与配置服务 */
  modelService: OpenAIModelService
};

/**
 * 判断当前模型配置是否应当使用 OpenAI Responses API
 * 
 * @param model 已解析的模型配置
 * @returns 是否启用 Responses API
 * @throws {ModelApiModeMismatchError} 当明确配置为 responses 模式但 BaseURL 为非 OpenAI 兼容服务时抛出错误
 */
function shouldUseResponsesApi(model: ResolvedModelConfig) {
  if (model.apiMode === 'chat_completions') {
    return false;
  }

  const isOpenAiUrl = /(^https:\/\/api\.openai\.com(?:\/v1)?$)/i.test(model.baseUrl);
  const isKnownNonOpenAi = /deepseek|anthropic|cohere|gemini|google|vertex|mistral|groq|openrouter|together|ollama|lm-studio|localai|lms/i.test(model.baseUrl);

  if (model.apiMode === 'responses') {
    if (isKnownNonOpenAi) {
      throw new ModelApiModeMismatchError(
        '当前模型/接口地址不支持 Responses API。请在模型配置中将该模型的 API 模式修改为 "Compatible Chat API" 或 "自动" (Auto)。'
      );
    }
    return true;
  }

  return isOpenAiUrl && !isKnownNonOpenAi;
}

/**
 * 序列化工具执行结果，转换为字符串供模型消费
 * 
 * @param result 工具执行结果对象
 * @returns 序列化后的 JSON 字符串
 */
function serializeToolResult(result: ToolExecutionResult) {
  return JSON.stringify({
    summary: result.summary,
    data: result.data,
  });
}

/**
 * 反序列化工具执行结果字符串为结构化对象
 * 
 * @param raw 原始数据或 JSON 字符串
 * @returns 反序列化后的结构化对象
 */
function deserializeToolResult(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') {
    return {
      raw,
    };
  }

  try {
    const parsed = JSON.parse(raw) as { summary?: unknown; data?: unknown };
    if (parsed && typeof parsed === 'object') {
      return {
        summary: typeof parsed.summary === 'string' ? parsed.summary : raw,
        result: parsed.data && typeof parsed.data === 'object' ? parsed.data as Record<string, unknown> : { raw },
      };
    }
  } catch {
    // 解析 JSON 失败时，回退为原始字符串负载处理
  }

  return {
    summary: raw,
    result: {
      raw,
    },
  };
}

/**
 * 项目自定义注册并通过 `tools: [...]` 显式传给 deepagents 的工具白名单。
 * 其他工具（包括 ls / read_file / write_file / edit_file / grep / glob / execute / task / write_todos 等）
 * 都是 deepagents 内置，归类为 'internal'。
 */
// 项目自定义注册并通过 `tools: [...]` 显式传给 deepagents 的工具白名单
const PROJECT_TOOLS = new Set<string>(['web_search', 'read_web_page']);

/**
 * 分类工具作用域
 * 
 * @param toolName 工具名称
 * @returns 'project' 表示项目自定义工具，'internal' 表示 DeepAgents 内置工具
 */
function classifyToolScope(toolName: string): 'project' | 'internal' {
  return PROJECT_TOOLS.has(toolName) ? 'project' : 'internal';
}

const SANDBOX_PATH_ARGUMENT_KEYS = new Set([
  'TargetFile',
  'path',
  'filePath',
  'file_path',
  'filename',
  'DirectoryPath',
  'SearchPath',
]);

/** 运行时事件只展示统一的虚拟工作区路径，避免泄露旧 `/workspace/...` 表达。 */
function normalizeSandboxToolArguments(
  args: Record<string, unknown>,
  backend: DockerSandboxBackendInstance,
): Record<string, unknown> {
  let changed = false;
  const normalizedArgs = { ...args };
  for (const [key, value] of Object.entries(args)) {
    if (!SANDBOX_PATH_ARGUMENT_KEYS.has(key) || typeof value !== 'string') continue;
    const normalizedPath = backend.normalizeWorkspaceVirtualPath(value);
    if (normalizedPath && normalizedPath !== value) {
      normalizedArgs[key] = normalizedPath;
      changed = true;
    }
  }
  return changed ? normalizedArgs : args;
}

/**
 * 基于 DeepAgents 架构的 Agent 执行器实现类
 *
 * 负责组装 ChatOpenAI 模型、运行级本地 Docker 沙箱、项目工具和技能配置，
 * 协调 Agent 流式推理过程，处理消息流、工具调用事件和实时状态推送。
 */
export class DeepAgentExecutor implements AgentExecutor {
  constructor(
    private readonly appService: AppService,
    private readonly dependencies: DeepAgentExecutorDependencies,
  ) { }

  /**
   * 执行 Agent 任务
   * 
   * @param params 执行所需的完整上下文、系统提示词、专家配置、工具列表等参数
   * @returns 执行成功或因挂起审批暂停返回 true；缺少必要配置返回 false
   */
  async execute({ context, signal, onActivity, systemPrompt, activeExpert, activeExpertTeam, tools, toolExecutionContext, assistantMetadata }: ExecuteAgentParams): Promise<boolean> {
    throwIfAborted(signal);
    onActivity?.();
    // 1. 解析当前任务指定的模型配置
    const resolvedModel = this.dependencies.modelService.resolveModelConfig(
      this.appService.listModelConfigs(),
      context.task.modelId,
    );

    if (!resolvedModel?.apiKey) {
      return false;
    }

    // 2. 获取任务上下文与关联的工作区物理路径
    const taskContext = this.appService.getTaskContext(context.task.id);
    const taskWorkspaces = this.appService.listTaskWorkspaces(context.task.id);
    const primaryWorkspace = taskWorkspaces.find(workspace => workspace.role === 'primary')?.workspace;
    const latestUserMessage = [...(taskContext?.messages ?? [])]
      .reverse()
      .find(message => message.role === 'user');
    // 兜底提取最新用户消息中通过 / 嵌入的技能名，合并进本轮加载技能清单
    const latestMentions = parseUserMessageMentions(latestUserMessage?.content ?? '');
    const effectiveSkillIds = Array.from(new Set([...context.task.skillIds, ...latestMentions.skills]));
    // 仅在 Craft 执行模式下要求物理文件与视频落盘交付；Plan（规划）与 Ask（问答）模式严格免除物理交付校验
    const isExecutionCraftMode = context.task.mode === 'craft';
    const fileWriteRequired = isExecutionCraftMode && requiresFileWrite(latestUserMessage?.content, {
      messages: taskContext?.messages,
    });
    const videoGenerationRequired = isExecutionCraftMode && requiresVideoGeneration(latestUserMessage?.content, effectiveSkillIds);

    const backendRootDir = primaryWorkspace?.path ?? process.cwd();
    const workspaceName = primaryWorkspace?.name ?? path.basename(path.resolve(backendRootDir));
    const workspaceId = primaryWorkspace?.id;
    const { backend, isSandbox, initialFiles, localArtifactBaseline, disposeBackend, releaseSandbox, restoreBackend } = await this.createBackend(
      context,
      backendRootDir,
      workspaceName,
      workspaceId,
      signal,
    );
    // 以容器当前状态而非主机上传快照判断本轮产物，避免漏掉运行中产生的文件。
    const sandboxOutputBaseline = isSandbox && isDockerSandboxBackend(backend)
      ? await captureSandboxArtifactSnapshot(backend, initialFiles)
      : initialFiles;
    // 正常完成时必须先将沙箱产物落盘，再向用户提交“已完成”消息，避免回复先于文件出现。
    let sandboxOutputsExported = false;
    let localOutputsRecorded = false;
    let localExportedPaths: string[] = [];
    const runtimeAvailability = await inspectRuntimeAvailability(backend);

    // 格式化已检测到的全局预装依赖列表
    const nodePackagesText = runtimeAvailability.installedNodePackages && runtimeAvailability.installedNodePackages.length > 0
      ? `【全局已具备 Node 依赖】：已检测到系统预装 ${runtimeAvailability.installedNodePackages.map(p => `\`${p}\``).join('、')}。已配置全局 NODE_PATH，脚本中可直接 require('<依赖名>') 使用，严禁重复执行 npm install 下载这些依赖，绝不要向用户输出“正在下载 xxxx”。`
      : '【Node 依赖】：未检测到全局预装常用文档库。';

    const pythonPackagesText = runtimeAvailability.installedPythonPackages && runtimeAvailability.installedPythonPackages.length > 0
      ? `【全局已具备 Python 依赖】：已检测到系统预装 ${runtimeAvailability.installedPythonPackages.map(p => `\`${p}\``).join('、')}。脚本中可直接 import 使用，严禁重复下载或向用户输出“正在下载 xxxx”。`
      : '【Python 依赖】：未检测到全局预装常用文档库。';

    const pythonExecutableGuidance = runtimeAvailability.pythonPath
      ? `检测到当前电脑全局 Python 真实路径为：\`${runtimeAvailability.pythonPath}\`。执行 Python 脚本时必须优先直接调用该完整绝对路径（例如在命令行中使用 \`"${runtimeAvailability.pythonPath}" 脚本路径.py\`），严禁执行 py/python install、严禁在任务工作区创建 Python 运行环境。`
      : '当前电脑未检测到可用 Python。若任务需要 Python，请向用户提示或按全局规范安装，严禁在任务工作区内创建环境或下载运行时。';
    const nodeExecutableGuidance = runtimeAvailability.nodePath
      ? `检测到当前电脑全局 Node 真实路径为：\`${runtimeAvailability.nodePath}\`。执行 Node 脚本时必须优先直接调用该完整绝对路径，严禁在任务工作区重新安装 Node 运行时。`
      : '当前电脑未检测到可用 Node。若任务需要 Node，请向用户提示或按全局规范安装，严禁在任务工作区内创建环境。';

    const runtimeEnvironmentConstraint = [
      '【Python / Node 运行环境规则（自适应系统全局环境，必须严格遵守）】：',
      `执行器预检结果：Python ${runtimeAvailability.pythonAvailable ? '全局可用' : '不可用'}；Node ${runtimeAvailability.nodeAvailable ? '全局可用' : '不可用'}。`,
      `1. 【Python 环境与依赖】：${pythonExecutableGuidance} ${pythonPackagesText}`,
      `2. 【Node 环境与依赖】：${nodeExecutableGuidance} ${nodePackagesText}`,
      '3. 【按需原则（先检测已有，有则直接调用，无才下载）】：系统已提前检查全局环境。对于上述已预装的依赖包（如 docx、pptx 等），必须直接编写并调用脚本执行，严禁无故重复下载，绝不要在对话中声称“正在下载/安装依赖”；只有在脚本实际执行报错且确认全局确实缺失某特定依赖时，才允许执行系统全局安装。',
      '4. 严禁在任务工作区内创建任何 Python 虚拟环境（如 venv、.venv、virtualenv 等目录）或生成环境相关配置文件。',
      '5. 严禁使用 pip --target/--prefix/--root 等参数将依赖包装入任务工作区。',
      '6. 若确实缺少上述列表之外的依赖包，严禁在工作区自建虚拟环境，应使用系统全局安装（例如 pip install <包名> 或 npm install -g <包名>），或在最终回复中明确提示用户在系统环境中安装对应依赖。',
      '7. 执行器已在后端配置命令拦截守卫，凡尝试在工作区创建虚拟环境或执行 py install 的命令均会被系统直接拒绝。',
    ].join('\n');

    const fileExecutionConstraintPrompt = isSandbox
      ? [
        '---',
        '【文件生成规范（必须严格遵守）】：',
        '1. 当前运行位于独立的本地 Docker 沙箱。创建、修改、生成或导出文件时，必须通过工具在沙箱内完成，禁止将执行过程视为对物理工作区的直接写入。',
        '2. 沙箱运行成功结束后，应用只会回传文档报告类（.docx/.doc、.xlsx/.xls/.csv、.pptx/.ppt、.pdf、.md/.markdown、.txt）、图片（.png、.jpg/.jpeg、.gif、.svg、.webp）及音视频等交付成果文件（大小写不敏感）；.js、.py、日志和依赖文件仅保留在沙箱目录供执行参考，不得作为成果宣称已交付。',
        '3. 产物文件默认直接保存在工作区根目录（如 /report.docx 或相对路径 report.docx），禁止传入 /workspace/...；除非用户明确要求指定子目录，否则无需专门创建 deliverables 等子文件夹。',
        '4. 用户要求修改、完善、继续编辑、改名或调整已有文件时，必须先用 ls 或 glob 确认唯一的原文件；内容修改应直接 edit_file 原路径，改名必须使用 mv 原路径 新路径，禁止复制后保留原文件。',
        '5. 若未找到原文件或匹配到多个候选文件，必须向用户澄清，不能自行新建替代文件；用户未明确要求修改已有文件时，应视为新建文件，不得删除或覆盖已有文件。',
        '6. 发生改名或删除时，成功执行 mv/rm 后必须写入 /.anybuddy-file-changes.json，格式为 {"changes":[{"type":"rename","sourcePath":"初稿.docx","targetPath":"终稿.docx"}]} 或 {"changes":[{"type":"delete","targetPath":"旧文件.docx"}]}；未提交该清单时应用不会删除宿主机文件。',
        `7. 工具调用使用 Docker 虚拟路径（如 /report.docx）或相对路径（如 report.docx）；在回复中说明产物时，仅需指出文件名或相对路径。严禁自行凭空断言文件已保存到宿主机绝对物理路径，应用在运行完成并成功回传后会自动为用户展示已同步的本地绝对路径。`,
      ].join('\n')
      : [
        '【本地工作区文件规范】：',
        '1. 当前运行直接绑定任务的本地工作区。产物文件默认直接保存在当前工作区根目录（例如直接输出 /report.docx 或在脚本中直接保存为 report.docx）；除非用户明确要求指定子目录，否则无需专门建立 deliverables 文件夹。Shell 命令行与脚本执行时当前工作目录已是该工作区根目录。',
        '2. 在命令行执行脚本或脚本代码内部读写保存文件时，请始终使用相对路径（例如命令行中使用 python gen_script.py，脚本代码中直接保存为 doc.save("xxx.docx") 或 open("xxx.txt")），严禁在脚本代码内使用以 "/" 开头的绝对路径，避免在 Windows 宿主机上被误解析为系统盘驱动器根目录（如 C:\\xxx.docx）。',
        '3. 严禁在未真正发起工具调用生成物理文件的情况下，口头虚构或声称“文件已成功生成”。',
        '4. 只有在工具成功写入并确认物理文件存在后，方可在最终回复中告知用户文件路径（在回复中指出产物文件名或相对路径即可，系统在呈现给用户时会自动转换为宿主机完整绝对物理路径）。',
      ].join('\n');
    const fileWriteCompletionConstraint = fileWriteRequired
      ? [
          '【本轮文件交付硬性要求】用户已明确要求生成或保存文件。',
          '你必须在本轮实际调用 write_file、edit_file 或通过命令行/脚本真实生成目标成果文件，并确认工具返回成功后，才能给出最终答复。',
          '“我先查看目录”“我将保存文件”等过程说明不是最终答复；说明后必须继续调用工具完成写入。',
          '若工具失败，必须如实说明失败原因，不能声称文件已保存。',
        ].join('\n')
      : '';
    const videoGenerationCompletionConstraint = videoGenerationRequired
      ? [
          '【本轮视频生成硬性要求】用户要求实际生成视频，不能只描述准备步骤。',
          '你必须读取已选择的视频技能并真正发起生成任务，取得平台任务 ID、视频 URL 或视频工具成功结果后才能最终答复。',
          '读取技能说明、浏览目录或声称“接下来生成”都不代表任务已经执行。',
        ].join('\n')
      : '';

    console.debug('[DeepAgentSkills] createDeepAgent context', {
      taskSkillIds: context.task.skillIds,
      backendRootDir,
    });

    try {
      throwIfAborted(signal);
      // 3. 实例化 LangChain ChatOpenAI 模型
      const model = new ChatOpenAI({
        model: resolvedModel.modelName,
        apiKey: resolvedModel.apiKey,
        temperature: 0.2,
        useResponsesApi: shouldUseResponsesApi(resolvedModel),
        configuration: {
          baseURL: resolvedModel.baseUrl,
        },
      });

      // 4. 解析并镜像同步需要的 Skill 目录
      const skillSources = await this.resolveSkillSources(
        context.run.id,
        effectiveSkillIds,
        backendRootDir,
        isSandbox && isDockerSandboxBackend(backend) ? backend : undefined,
      );

      // 5. 解析专家团子 Agent 成员配置
      const subagents = (activeExpertTeam?.members ?? []).map(member => ({
        name: member.name,
        description: `${member.role}。${member.specialty}`,
        systemPrompt: [
          `你是 ${member.name} (${member.role})。`,
          `擅长领域: ${member.specialty}`,
          member.systemPrompt ? `角色专属提示词:\n${member.systemPrompt}` : '',
          '请用 Markdown 输出你的独立分析、建议和结论，即使任务较小也不要返回空内容。',
        ].filter(Boolean).join('\n'),
        // 子 Agent 同样注册多模态网关规范化中间件，避免子 Agent 读取 PDF 时触发 400
        middleware: [normalizeGatewayImageMiddleware],
      }));
      // 仅在专家团存在实际成员时才启用 task 子 Agent 工具，避免空列表暴露无可用类型的 task。
      const hasSubagents = subagents.length > 0;
      const delegationConstraintPrompt = hasSubagents
        ? ''
        : '当前没有可用子 Agent。禁止调用 task 工具；涉及新建或修改文件时，请直接使用当前后端提供的文件工具。';

      const skillConfigurationConstraintPrompt = [
        '【技能凭证与配置问题响应规范（必须严格遵守）】：',
        '当工具执行结果提示技能缺少必要 API Key、凭证或环境变量（例如包含 API_KEY=NOT_SET 或 Key 未设置）时：',
        '1. 严禁继续调用 grep、glob、read_file、execute、web_search 或任何其他工具尝试在系统中盲目搜索密钥、寻找替代脚本或循环重试。',
        '2. 必须立即终止所有后续工具调用，直接在 Markdown 回复中清楚告知用户具体缺少什么凭证/配置（如 MINIMAX_API_KEY），并指导用户如何补充。',
        '3. 提醒用户补充完成后直接在当前对话框中回复，你将为其继续执行任务。',
        '4. 用户在后续对话中明确提供凭证值时，先单独执行 `anybuddy-set-env 变量名 凭证值` 保存；该命令无输出，禁止读取、回显或写入凭证文件。保存后再执行技能命令。',
        '5. 已保存的凭证会在后续 Docker 技能命令中自动加载；不得在工作区、生成文件、回复内容或日志中写入凭证。',
      ].join('\n');

      let finalSystemPrompt = `${systemPrompt}\n\n${fileExecutionConstraintPrompt}\n\n${runtimeEnvironmentConstraint}\n\n${fileWriteCompletionConstraint}\n\n${videoGenerationCompletionConstraint}\n\n${skillConfigurationConstraintPrompt}\n\n${delegationConstraintPrompt}`;
      if (hasSubagents && activeExpertTeam) {
        finalSystemPrompt = [
          `你当前以专家团队 ${activeExpertTeam.name} Leader 的身份调度工作。`,
          `团队定位: ${activeExpertTeam.description}`,
          `团队成员:`,
          activeExpertTeam.members.map(m => `- ${m.name} (${m.role}): ${m.specialty}`).join('\n'),
          activeExpertTeam.systemPrompt ? `【团队专属指令与流程规范】:\n${activeExpertTeam.systemPrompt}` : '',
          '专家团智能调度规则（必须严格遵守）：',
          '1. 优先遵循【团队专属指令】以及用户对话中明确指定的专家协作顺序或并发方式。',
          '2. 若未显式指定，请根据成员职责与任务依赖自动选择最佳调度模式：',
          '   - 【串行/流水线模式】：若成员职责存在上下游依赖（如：先设计后编码、先调研后总结），必须按顺序依次调用 task 工具，并将上一专家的成果作为输入传递给下一专家。',
          '   - 【并行/并发模式】：若成员职责相互独立（如：多视角并行评审、独立模块同时开发），可以在单次响应中同时发起多个 task 工具调用。',
          '3. 委派成员时，必须调用 task 工具并将 subagent_type 精确设置为对应的成员名称。',
          '4. 收集完所有相关成员的 Markdown 输出后，综合各专家意见进行评估归纳，得出最终结论。',
          '---',
          systemPrompt,
          fileExecutionConstraintPrompt,
          runtimeEnvironmentConstraint,
          fileWriteCompletionConstraint,
          videoGenerationCompletionConstraint,
          skillConfigurationConstraintPrompt,
        ].filter(Boolean).join('\n');
      } else if (activeExpert) {
        finalSystemPrompt = [
          `你当前以专家 ${activeExpert.name} (专家 ID: ${activeExpert.id}) 的身份工作。`,
          `你的定位/擅长领域: ${activeExpert.description}`,
          activeExpert.systemPrompt ? `专家专属系统提示词:\n${activeExpert.systemPrompt}` : '',
          '你正在同一个任务的共享上下文中继续工作。不要把历史上下文视为新的任务，也不要假设需要将任务拆分给其他专家。',
          '请以当前专家视角继续分析、回答或执行。',
          '---',
          systemPrompt,
          fileExecutionConstraintPrompt,
          runtimeEnvironmentConstraint,
          fileWriteCompletionConstraint,
          videoGenerationCompletionConstraint,
          skillConfigurationConstraintPrompt,
          delegationConstraintPrompt,
        ].filter(Boolean).join('\n');
      }

      // 6. 创建 DeepAgent 实例
      const agent = createDeepAgent({
        model,
        backend,
        // 空子 Agent 列表不传入 DeepAgents，确保不会注册无可调用类型的 task 工具。
        ...(hasSubagents ? { subagents } : {}),
        // 注册网关图片 Block 规范化中间件，兼容 OpenAI 格式
        middleware: hasSubagents
          ? [normalizeGatewayImageMiddleware]
          : [hideTaskToolMiddleware, normalizeGatewayImageMiddleware],
        permissions: this.resolvePermissions(context),
        // 不使用 DeepAgents 内置 interruptOn，命令在所选后端中连续执行。
        tools: tools.map(toolDefinition => this.toDeepAgentTool(toolDefinition, toolExecutionContext)),
        memory: this.resolveMemoryFiles(backendRootDir),
        skills: skillSources,
        systemPrompt: finalSystemPrompt,
      });

      // 6. 准备 Agent 消息流输入；纠偏重试只扩展内存消息，不写入用户历史。
      const baseMessages = await Promise.all((taskContext?.messages ?? []).map(async message => {
        const isUser = message.role === 'user';
        const existingImages = Array.isArray(message.metadata?.images) ? (message.metadata.images as string[]) : [];
        const attachments = Array.isArray(message.metadata?.attachments)
          ? (message.metadata.attachments as Array<{ name?: string; mimeType?: string; agentPath?: string }>)
          : [];
        const attachmentText = attachments.length > 0
          ? [
              '用户上传的附件（可通过文件工具读取；若为 PDF/Office 等二进制文档，请使用 Python/脚本提取内容）：',
              ...attachments.map(attachment => `- ${attachment.name || '未命名文件'}${attachment.mimeType ? ` (${attachment.mimeType})` : ''}: ${attachment.agentPath || '路径不可用'}`),
            ].join('\n')
          : '';

        if (isUser) {
          // 解析用户消息中的 @[文件名](file:相对路径) 与 @[技能名](skill)
          const mentioned = parseUserMessageMentions(message.content || '');
          const mentionedFilesText = mentioned.files.length > 0
            ? [
                '用户明确引用的当前工作区文件（请直接使用文件工具或脚本按以下路径读取）：',
                ...mentioned.files.map(file => `- ${file.name}: /${file.relativePath}`),
              ].join('\n')
            : '';
          const mentionedSkillsText = mentioned.skills.length > 0
            ? `用户明确指定使用的技能：${mentioned.skills.join('、')}`
            : '';

          const mentionedImageUrls = mentioned.files.length > 0
            ? (await Promise.all(
                mentioned.files.map(file => readMentionedWorkspaceImageDataUrl(backendRootDir, file.relativePath)),
              )).filter((item): item is string => Boolean(item))
            : [];
          const images = Array.from(new Set([...existingImages, ...mentionedImageUrls]));
          const mergedText = [
            mentioned.normalizedText,
            mentionedFilesText,
            mentionedSkillsText,
            attachmentText,
          ].filter(Boolean).join('\n\n');

          // 当用户消息包含图片（含 @ 引用的图片）时，转为多模态 Content Block 格式
          if (images.length > 0) {
            const imageBlocks = images.map(url => ({
              type: 'image_url',
              image_url: { url },
            }));
            return {
              role: 'user',
              content: [
                { type: 'text', text: mergedText || '请分析以下发送的图片。' },
                ...imageBlocks,
              ],
            };
          }

          return {
            role: 'user',
            content: mergedText,
          };
        }

        return {
          role: message.role === 'tool' ? 'user' : message.role,
          content: message.role === 'tool'
            ? `Tool result:\n${message.content}`
            : [message.content, attachmentText].filter(Boolean).join('\n\n'),
        };
      }));

      // 临时映射与状态存储变量
      const rawAccumulatedMessagesMap = new Map<string, string>();
      const accumulatedMessagesMap = new Map<string, string>();
      const rawReasoningByMsgId = new Map<string, string>();
      const accumulatedThinkingMap = new Map<string, string>();
      const thinkingStatusByMsgId = new Map<string, 'thinking' | 'done'>();
      // 保留每个流式段的来源，以便运行结束后把已展示内容转为历史消息。
      const streamedMessageMetadataById = new Map<string, {
        namespace: string;
        subagentName?: string;
        createdAt: string;
      }>();
      const toolCallArgsMap = new Map<string, string>();
      const toolCallNameMap = new Map<string, string>();
      const toolCallDisplayMetaMap = new Map<string, { args?: Record<string, unknown> }>();
      // 防止同一工具调用以分块和完整消息两种格式重复上报。
      const reportedToolCallIds = new Set<string>();
      // 工具参数会跨多个 chunk 到达；key 必须包含 index，避免并行 task 调用互相覆盖。
      const activeToolCallIdByStream = new Map<string, string>();
      const streamSegmentBySource = new Map<string, number>();
      const failedToolSummaries: string[] = [];
      let hasSuccessfulRequiredFileWrite = false;
      let hasSuccessfulVideoGeneration = false;
      // 技能缺少 Key 或凭证属于可恢复的配置问题，不应触发产物完成校验或自动重试。
      let hasSkillConfigurationIssue = false;
      const updateNodeSeen = new Set<string>();
      const startedSubagents = new Map<string, string>();
      const toolCallSubagentMap = new Map<string, { subagentType: string; description?: string }>();
      let toolIndex = 0;
      let mainAssistantMessage = '';
      let latestAssistantMessage = '';
      let mainAssistantMessageId: string | undefined;
      let latestAssistantMessageId: string | undefined;

      const resolveSubagentDisplayName = (subagentKey: string) => {
        const toolCallId = subagentKey.startsWith('tool-call:')
          ? subagentKey.slice('tool-call:'.length)
          : undefined;
        const mappedType = toolCallId ? toolCallSubagentMap.get(toolCallId)?.subagentType : undefined;
        const resolvedKey = mappedType ?? subagentKey;
        const member = activeExpertTeam?.members.find(
          m => m.name.toLowerCase() === resolvedKey.toLowerCase() ||
            m.id === resolvedKey ||
            m.role.toLowerCase() === resolvedKey.toLowerCase()
        );
        if (member) {
          return `${member.name} (${member.role})`;
        }
        return activeExpertTeam ? '专家团成员' : resolvedKey;
      };

      const streamingPayloadPatch = {
        ...assistantMetadata,
        runtimeEngine: 'deepagents',
        streaming: true,
      };

      await this.appService.appendRuntimeEvent(context.run.id, 'run_status', {
        status: 'running',
        currentNode: isSandbox ? 'sandbox_ready' : 'local_backend_ready',
        executionEnvironment: isSandbox ? 'sandbox' : 'local',
        runtimeEngine: 'deepagents',
      });

      const consumeAgentStream = async (messages: typeof baseMessages) => {
        onActivity?.();
        const run = await agent.stream({ messages }, {
          streamMode: ['messages', 'updates'],
          subgraphs: true,
          signal,
        });

        // 7. 循环处理流式迭代器返回的事件分块
        for await (const item of run as AsyncIterable<[string[], string, unknown]>) {
        throwIfAborted(signal);
        onActivity?.();
        const [namespace, mode, data] = item;
        // 单专家任务不启用子 Agent 展示；专家团按官方 tools:<toolCallId> namespace 路由。
        const source = hasSubagents ? readNamespaceSource(namespace, toolCallSubagentMap) : 'main';

        // 如果是子 Agent 运行且尚未触发启动事件，向渲染进程发送 subagent_started 事件
        const isResolvedSubagent = source !== 'main' && !source.startsWith('tool-call:');
        if (isResolvedSubagent && !startedSubagents.has(source)) {
          const displayName = resolveSubagentDisplayName(source);
          const taskInfo = Array.from(toolCallSubagentMap.values()).find(
            item => item.subagentType === source || item.subagentType.toLowerCase() === source.toLowerCase()
          );
          const taskDesc = taskInfo?.description ? `：${taskInfo.description}` : '';
          startedSubagents.set(source, displayName);
          await this.appService.appendRuntimeEvent(context.run.id, 'subagent_started', {
            expertId: source,
            subagentName: displayName,
            reason: `专家团子 Agent [${displayName}] 已启动协作子任务${taskDesc}`,
            namespace: source,
            executionEnvironment: isSandbox ? 'sandbox' : 'local',
            runtimeEngine: 'deepagents',
          });
        }

        const currentSubagentName = startedSubagents.get(source) || (isResolvedSubagent ? resolveSubagentDisplayName(source) : undefined);

        // 处理 'messages' 模式事件（模型文本输出、工具调用分块、工具执行结果）
        if (mode === 'messages') {
          const chunks = Array.isArray(data) ? data : [data];
          for (const message of chunks) {
            // 7.1 检查并积累工具调用分块 (tool_call_chunks)
            const toolCallChunks = readToolCallChunks(message);
            if (toolCallChunks.length > 0) {
              for (const chunk of toolCallChunks) {
                const toolCallStreamKey = `${source}:${chunk.index ?? 'default'}`;
                const toolCallId = chunk.id ?? activeToolCallIdByStream.get(toolCallStreamKey) ?? `${source}-${chunk.index ?? toolIndex}`;
                activeToolCallIdByStream.set(toolCallStreamKey, toolCallId);
                if (chunk.name) {
                  toolCallNameMap.set(toolCallId, chunk.name);
                }
                if (chunk.args) {
                  const nextArgs = `${toolCallArgsMap.get(toolCallId) ?? ''}${chunk.args}`;
                  toolCallArgsMap.set(toolCallId, nextArgs);
                }

                const toolName = toolCallNameMap.get(toolCallId);
                if (toolName) {
                  const rawArgs = toolCallArgsMap.get(toolCallId) ?? '';
                  let parsedArgs: Record<string, unknown> = {};
                  const isTaskTool = toolName === 'task' || toolName.endsWith('task');
                  let argsComplete = false;
                  if (rawArgs.trim()) {
                    try {
                      parsedArgs = JSON.parse(rawArgs) as Record<string, unknown>;
                      argsComplete = true;
                    } catch {
                      // 工具参数可能跨多个 chunk，完整 JSON 到达前继续累积。
                      argsComplete = false;
                    }
                  } else if (chunk.args !== undefined && (chunk.args.trim() === '{}' || (isTaskTool && !chunk.args))) {
                    parsedArgs = {};
                    argsComplete = true;
                  }
                  if (!argsComplete) continue;

                  // 若调用的工具为 task，记录 toolCallId 到 subagent_type 和任务描述的关联映射
                  if (isTaskTool) {
                    const subagentType = typeof parsedArgs.subagent_type === 'string'
                      ? parsedArgs.subagent_type
                      : typeof parsedArgs.name === 'string'
                        ? parsedArgs.name
                        : undefined;
                    const description = typeof parsedArgs.description === 'string'
                      ? parsedArgs.description
                      : typeof parsedArgs.prompt === 'string'
                        ? parsedArgs.prompt
                        : undefined;
                    if (subagentType) {
                      toolCallSubagentMap.set(toolCallId, { subagentType, description });
                      if (!startedSubagents.has(subagentType)) {
                        const displayName = resolveSubagentDisplayName(subagentType);
                        startedSubagents.set(subagentType, displayName);
                        await this.appService.appendRuntimeEvent(context.run.id, 'subagent_started', {
                          expertId: subagentType,
                          subagentName: displayName,
                          reason: description ? `已接收协作任务：${description}` : '已接收协作任务，正在启动。',
                          namespace: source,
                          executionEnvironment: isSandbox ? 'sandbox' : 'local',
                          runtimeEngine: 'deepagents',
                        });
                      }
                    }
                  }

                  if (reportedToolCallIds.has(toolCallId)) {
                    toolCallNameMap.delete(toolCallId);
                    toolCallArgsMap.delete(toolCallId);
                    activeToolCallIdByStream.delete(toolCallStreamKey);
                    continue;
                  }

                  // 若当前来源存在正在思考的流式段，发起工具调用前将其标记为已思考完成，触发前端自动折叠
                  for (const [activeMsgId, status] of thinkingStatusByMsgId.entries()) {
                    const activeMeta = streamedMessageMetadataById.get(activeMsgId);
                    if (status === 'thinking' && activeMeta?.namespace === source) {
                      thinkingStatusByMsgId.set(activeMsgId, 'done');
                      const activeContent = accumulatedMessagesMap.get(activeMsgId) ?? '';
                      const activeThinking = accumulatedThinkingMap.get(activeMsgId) ?? '';
                      await this.appService.upsertAgentMessageEvent(context.run.id, `msg-${activeMsgId}`, activeContent, {
                        ...streamingPayloadPatch,
                        namespace: source,
                        subagentName: activeMeta.subagentName,
                        ...(activeThinking ? { thinking: activeThinking, thinkingStatus: 'done' } : {}),
                      });
                    }
                  }

                  const normalizedArgs = isSandbox && isDockerSandboxBackend(backend)
                    ? normalizeSandboxToolArguments(parsedArgs, backend)
                    : parsedArgs;
                  const displayMeta = buildToolDisplayMeta(toolName, normalizedArgs, 'calling');
                  toolCallDisplayMetaMap.set(toolCallId, { args: normalizedArgs });

                  // 触发工具调用运行时事件
                  await this.appService.appendRuntimeEvent(context.run.id, 'tool_called', {
                    toolName,
                    arguments: normalizedArgs,
                    icon: displayMeta.icon,
                    display_title: displayMeta.display_title,
                    runtimeEngine: 'deepagents',
                    namespace: source,
                    subagentName: currentSubagentName,
                    toolCallId,
                    runtimeScope: classifyToolScope(toolName),
                    executionEnvironment: isSandbox ? 'sandbox' : 'local',
                  });
                  reportedToolCallIds.add(toolCallId);
                  toolIndex += 1;
                  toolCallNameMap.delete(toolCallId);
                  toolCallArgsMap.delete(toolCallId);
                  activeToolCallIdByStream.delete(toolCallStreamKey);
                }
              }
            }

            // 7.2 检查并记录工具执行结果消息
            if (isToolResultMessage(message)) {
              const toolName = typeof message.name === 'string' ? message.name : 'unknown';
              const content = typeof message.text === 'string'
                ? message.text
                : normalizeMessageContent(message.content) ?? '';
              const cachedToolCall = message.tool_call_id
                ? toolCallDisplayMetaMap.get(message.tool_call_id)
                : undefined;
              const displayMeta = buildToolDisplayMeta(toolName, cachedToolCall?.args, 'completed');
              await this.appService.appendRuntimeEvent(context.run.id, 'tool_result', {
                toolName,
                result: { text: content },
                summary: content,
                icon: displayMeta.icon,
                display_title: displayMeta.display_title,
                runtimeEngine: 'deepagents',
                namespace: source,
                subagentName: currentSubagentName,
                runtimeScope: classifyToolScope(toolName),
                toolCallId: message.tool_call_id,
                executionEnvironment: isSandbox ? 'sandbox' : 'local',
              });
              const configurationIssue = describeSkillConfigurationIssue(content);
              if (configurationIssue) {
                // 方案一：记录技能配置缺失问题，但不抛出 Error 中断 Agent 循环，
                // 允许工具结果交由 LLM 接收，由 LLM 在对话中自然引导用户补充凭证。
                hasSkillConfigurationIssue = true;
                failedToolSummaries.push(`${toolName}: ${configurationIssue}`);
              } else if (/^Error:/i.test(content.trim())) {
                failedToolSummaries.push(`${toolName}: ${content.trim()}`);
              }
              if (fileWriteRequired && isFileWriteTool(toolName) && isSuccessfulFileWriteResult(content)) {
                hasSuccessfulRequiredFileWrite = true;
              }
              if (videoGenerationRequired && isSuccessfulVideoGenerationResult(toolName, content)) {
                hasSuccessfulVideoGeneration = true;
              }
              streamSegmentBySource.set(source, (streamSegmentBySource.get(source) ?? 0) + 1);
            }

            // 7.3 处理助手流式文本与思考过程输出
            const tokenText = readChunkText(message);
            const thinkingDelta = readChunkThinking(message);
            if ((tokenText || thinkingDelta) && !isToolResultMessage(message)) {
              const chunkMessageId = readMessageId(message);
              const streamSegment = streamSegmentBySource.get(source) ?? 0;
              const msgId = chunkMessageId
                ? `chunk-${chunkMessageId}`
                : `stream-${source}-${streamSegment}`;
              if (thinkingDelta) {
                rawReasoningByMsgId.set(msgId, `${rawReasoningByMsgId.get(msgId) ?? ''}${thinkingDelta}`);
              }
              const nextRawText = `${rawAccumulatedMessagesMap.get(msgId) ?? ''}${tokenText}`;
              rawAccumulatedMessagesMap.set(msgId, nextRawText);
              const containerRoot = isSandbox && isDockerSandboxBackend(backend)
                ? backend.getContainerWorkspaceRoot()
                : undefined;
              const { thinking: inlineThinking, content: visibleRawText, isThinkingOpen } = splitThinkingAndContent(nextRawText);
              const rawReasoning = rawReasoningByMsgId.get(msgId) ?? '';
              const combinedThinking = [rawReasoning.trim(), inlineThinking].filter(Boolean).join('\n\n').trim();
              // 无论沙箱还是本地工作区，均将输出中的虚拟路径及 deliverables/... 相对路径实时转换为宿主机真实绝对路径
              const nextText = normalizeSandboxOutputPaths(
                visibleRawText,
                backendRootDir,
                containerRoot,
              );
              accumulatedMessagesMap.set(msgId, nextText);
              if (combinedThinking) {
                accumulatedThinkingMap.set(msgId, combinedThinking);
              }
              const thinkingStatus: 'thinking' | 'done' | undefined = combinedThinking
                ? (isThinkingOpen || (thinkingDelta.length > 0 && nextText.trim().length === 0) ? 'thinking' : 'done')
                : undefined;
              if (thinkingStatus) {
                thinkingStatusByMsgId.set(msgId, thinkingStatus);
              }
              const previousStreamMetadata = streamedMessageMetadataById.get(msgId);
              streamedMessageMetadataById.set(msgId, {
                namespace: source,
                subagentName: currentSubagentName,
                createdAt: previousStreamMetadata?.createdAt ?? new Date().toISOString(),
              });
              if (nextText.trim().length > 0) {
                latestAssistantMessage = nextText;
                latestAssistantMessageId = msgId;
                if (source === 'main') {
                  mainAssistantMessage = nextText;
                  mainAssistantMessageId = msgId;
                }
              }
              // 实时更新 Agent 消息事件到 AppService（附带思考文本及思考状态）
              await this.appService.upsertAgentMessageEvent(context.run.id, `msg-${msgId}`, nextText, {
                ...streamingPayloadPatch,
                namespace: source,
                subagentName: currentSubagentName,
                ...(combinedThinking ? { thinking: combinedThinking, thinkingStatus } : {}),
              });
            }
          }
        }

        // 处理 'updates' 模式事件（LangGraph 节点切换与状态通知）
        if (mode === 'updates') {
          const nodeNames = readUpdateNodeNames(data);
          for (const nodeName of nodeNames) {
            if (isResolvedSubagent) {
              // 针对子 Agent，持续向前端发送 subagent_progress 进度事件
              let stepDescription = `正在执行步骤 [${nodeName}]`;
              if (nodeName === 'model_request') {
                stepDescription = '正在思考分析与规划...';
              } else if (nodeName === 'tools') {
                stepDescription = '正在调配与执行工具...';
              }
              await this.appService.appendRuntimeEvent(context.run.id, 'subagent_progress', {
                expertId: source,
                subagentName: currentSubagentName,
                stepNode: nodeName,
                stepDescription,
                namespace: source,
                executionEnvironment: isSandbox ? 'sandbox' : 'local',
                runtimeEngine: 'deepagents',
              });
            } else if (source === 'main') {
              const key = `${source}:${nodeName}`;
              if (!updateNodeSeen.has(key)) {
                updateNodeSeen.add(key);
                await this.appService.appendRuntimeEvent(context.run.id, 'run_status', {
                  status: 'running',
                  currentNode: nodeName,
                  runtimeEngine: 'deepagents',
                  namespace: source,
                  subagentName: currentSubagentName,
                  executionEnvironment: isSandbox ? 'sandbox' : 'local',
                });
              }
            }
          }
        }
      }
      };

      await consumeAgentStream(baseMessages);

      if (
        videoGenerationRequired
        && !hasSkillConfigurationIssue
        && !hasSuccessfulVideoGeneration
        && (mainAssistantMessage || latestAssistantMessage)
      ) {
        const incompleteResponse = mainAssistantMessage || latestAssistantMessage;
        mainAssistantMessage = '';
        latestAssistantMessage = '';
        mainAssistantMessageId = undefined;
        latestAssistantMessageId = undefined;
        await this.appService.appendRuntimeEvent(context.run.id, 'run_status', {
          status: 'running',
          currentNode: 'execution_retry',
          reason: 'video_generation_missing_execution_evidence',
        });
        await consumeAgentStream([
          ...baseMessages,
          { role: 'assistant' as const, content: incompleteResponse },
          {
            role: 'user' as const,
            content: '上一条回复只描述了准备动作，但没有实际生成视频。请立即使用已加载的视频技能发起生成任务，取得任务 ID、视频 URL 或视频工具成功结果后再答复。不要再次只说明下一步。',
          },
        ]);
      }

      // 7.4 针对所有运行过的子 Agent 发送 subagent_completed 结束事件
      for (const [subagentKey, displayName] of startedSubagents) {
        await this.appService.appendRuntimeEvent(context.run.id, 'subagent_completed', {
          expertId: subagentKey,
          subagentName: displayName,
          status: 'completed',
          summary: '协作流程已执行完毕',
          namespace: subagentKey,
          executionEnvironment: isSandbox ? 'sandbox' : 'local',
          runtimeEngine: 'deepagents',
        });
      }

      // 8. 汇总产物与最终输出消息
      const finalMessage = mainAssistantMessage || latestAssistantMessage;
      const finalStreamMessageId = mainAssistantMessage
        ? mainAssistantMessageId
        : latestAssistantMessageId;
      if (!finalMessage) {
        return false;
      }

      // 8.1 优先进行本地成果扫描登记或沙箱产物导出，获取本轮实际新增的交付成果文件列表
      let sandboxConflicts: string[] = [];
      let finalExportedPaths: string[] = [];
      if (!isSandbox) {
        localExportedPaths = await recordLocalWorkspaceOutputs(
          backendRootDir,
          localArtifactBaseline ?? {},
          this.appService,
          context.task.id,
          workspaceId,
        );
        localOutputsRecorded = true;
      } else if (isSandbox && isDockerSandboxBackend(backend)) {
        const { exportedPaths, conflicts } = await exportSandboxOutputsToWorkspace(
          backend,
          backendRootDir,
          sandboxOutputBaseline,
          this.appService,
          context.task.id,
          workspaceId,
        );
        sandboxOutputsExported = true;
        finalExportedPaths = exportedPaths ?? [];
        sandboxConflicts = conflicts ?? [];
      }

      // 8.2 校验交付成果：显式调用 write_file/edit_file 工具成功，或在工作区/沙箱中实际产生了合法的新增产物（如脚本生成）
      const actualDeliveredPaths = isSandbox ? finalExportedPaths : localExportedPaths;
      const hasEffectiveFileDelivery = hasSuccessfulRequiredFileWrite || actualDeliveredPaths.length > 0;

      const deliveryValidationMessages: string[] = [];
      // 仅在 Craft 执行模式下执行物理交付校验；Plan（规划）与 Ask（问答）模式严格免除落盘检查
      if (context.task.mode === 'craft' && fileWriteRequired && !hasSkillConfigurationIssue && !hasEffectiveFileDelivery) {
        // 文件未写入且未生成任何有效产物时作为正常对话结束，避免将可重试的交付校验标记为运行异常。
        deliveryValidationMessages.push(
          '本轮未能确认文件已成功生成或保存：未检测到有效的文件生成或写入结果。请检查工具执行结果后重试。',
        );
      }
      if (context.task.mode === 'craft' && videoGenerationRequired && !hasSkillConfigurationIssue && !hasSuccessfulVideoGeneration) {
        // 视频生成未获得有效凭据时同样正常回复，防止外层将其展示为异常堆栈。
        deliveryValidationMessages.push(
          '本轮未能确认视频已成功生成：自动纠偏后仍未获得有效的视频任务 ID、视频 URL 或视频工具成功结果。请稍后重试。',
        );
      }

      // 交付校验失败时不沿用模型可能误报“已完成”的回复，改为明确的用户提示。
      // 若 Agent 已经成功生成并交付了有效文件/成果，且无未解决的技能配置问题，
      // 则执行过程中的自愈性工具报错（如编辑重试、临时异常后修复）不应作为失败原因置顶展示给用户。
      let completedMessage: string;
      if (deliveryValidationMessages.length > 0) {
        // 交付校验未通过（如要求写文件但实际未能生成），展示校验提示，若有工具报错则一并附带以助排查
        completedMessage = [
          deliveryValidationMessages.join('\n\n'),
          failedToolSummaries.length > 0
            ? `工具执行失败原因：\n${failedToolSummaries.map(item => `- ${item}`).join('\n')}`
            : '',
        ].filter(Boolean).join('\n\n');
      } else if (hasSkillConfigurationIssue && failedToolSummaries.length > 0) {
        // 存在未配置的技能问题（如缺少必要的外部服务凭据或密钥），向用户提示失败原因
        completedMessage = [
          `工具执行失败原因：\n${failedToolSummaries.map(item => `- ${item}`).join('\n')}`,
          finalMessage,
        ].filter(Boolean).join('\n\n');
      } else {
        // 成果已成功生成交付或正常交互完成，直接采用最终助手消息，避免被中间自愈过程中的临时报错干扰
        completedMessage = finalMessage;
      }

      // 无论沙箱还是本地模式，均确保最终完成消息中的虚拟路径与 deliverables/... 相对路径转换为本地宿主机真实绝对路径
      const containerWorkspaceRoot = isSandbox && isDockerSandboxBackend(backend)
        ? backend.getContainerWorkspaceRoot()
        : undefined;
      completedMessage = normalizeSandboxOutputPaths(completedMessage, backendRootDir, containerWorkspaceRoot);

      await this.appService.appendRuntimeEvent(context.run.id, 'run_status', {
        status: 'running',
        currentNode: 'stream_completed',
      });

      // 除最终段外，已在前端展示的内容在结束时一次性持久化，避免完成 patch 清理临时态后丢失。
      const intermediateMessages = Array.from(accumulatedMessagesMap.entries())
        .filter(([messageId, messageContent]) => messageId !== finalStreamMessageId && messageContent.trim().length > 0)
        .map(([messageId, messageContent]) => {
          const streamMetadata = streamedMessageMetadataById.get(messageId);
          const normalizedContent = normalizeSandboxOutputPaths(messageContent, backendRootDir, containerWorkspaceRoot);
          const segmentThinking = accumulatedThinkingMap.get(messageId);
          return {
            content: normalizedContent,
            createdAt: streamMetadata?.createdAt ?? new Date().toISOString(),
            metadata: {
              ...assistantMetadata,
              runtimeEngine: 'deepagents',
              source: 'runtime_stream',
              namespace: streamMetadata?.namespace ?? 'main',
              subagentName: streamMetadata?.subagentName,
              streamEventId: `msg-${messageId}`,
              streaming: false,
              final: false,
              ...(segmentThinking ? { thinking: segmentThinking, thinkingStatus: 'done' as const } : {}),
            },
          };
        });

      const finalThinking = finalStreamMessageId ? accumulatedThinkingMap.get(finalStreamMessageId) : undefined;
      const finalMetadata = {
        ...assistantMetadata,
        runtimeEngine: 'deepagents',
        final: true,
        ...(finalStreamMessageId ? { streamEventId: `msg-${finalStreamMessageId}` } : {}),
        ...(finalThinking ? { thinking: finalThinking, thinkingStatus: 'done' as const } : {}),
      };

      // 8.3 追加产物路径展示与路径安全清理
      if (!isSandbox) {
        // 若在正文中尚未包含该产物绝对路径，则向回复末尾清晰追加，确保用户与前端明确知晓完整物理保存路径
        const unmentionedLocalOutputs = localExportedPaths.filter(filePath => !completedMessage.includes(filePath));
        if (unmentionedLocalOutputs.length > 0) {
          completedMessage = [
            completedMessage,
            `已生成到本地工作区：\n${unmentionedLocalOutputs.map(filePath => `- \`${filePath}\``).join('\n')}`,
          ].join('\n\n');
        }
      } else if (isSandbox && isDockerSandboxBackend(backend)) {
        // 若文本中提及外部工作区路径但实际并未成功落盘同步，回退为相对路径并标明未同步
        completedMessage = sanitizeUnexportedHostPaths(completedMessage, backendRootDir, finalExportedPaths);
        for (const msg of intermediateMessages) {
          if (msg.content) {
            msg.content = sanitizeUnexportedHostPaths(msg.content, backendRootDir, finalExportedPaths);
          }
        }
        if (finalExportedPaths.length > 0) {
          completedMessage = [
            completedMessage,
            `已同步到本地工作区：\n${finalExportedPaths.map(filePath => `- \`${filePath}\``).join('\n')}`,
          ].join('\n\n');
        }
        if (sandboxConflicts.length > 0) {
          completedMessage = [
            completedMessage,
            `以下成果在同步前已被其它操作修改，未覆盖：\n${sandboxConflicts.map(filePath => `- \`${filePath}\``).join('\n')}`,
          ].join('\n\n');
        }
      }

      // 取消期间不允许将已取消的运行重新写成 completed。
      throwIfAborted(signal);

      // 9. 结合任务模式完成当前 Run 记录
      if (context.task.mode === 'plan') {
        // Plan 模式方案内容提取：若存在多段流式输出，聚合所有非空文本片段作为完整方案，避免方案被切分截断
        let planFullContent = completedMessage;
        if (accumulatedMessagesMap.size > 1) {
          const allSegments = Array.from(accumulatedMessagesMap.values())
            .map(text => normalizeSandboxOutputPaths(text, backendRootDir, containerWorkspaceRoot).trim())
            .filter(text => text.length > 0);
          const merged = allSegments.join('\n\n');
          if (merged.length > planFullContent.length) {
            planFullContent = merged;
          }
        }
        await this.appService.completeRuntimeRunWithPlanApproval(
          context.run.id,
          planFullContent,
          finalMetadata,
          intermediateMessages,
        );
      } else {
        await this.appService.completeRuntimeRun(
          context.run.id,
          completedMessage,
          finalMetadata,
          intermediateMessages,
        );
      }

      return true;
    } catch (error) {
      // 若包含待用户审批中断，保持返回 true 代表运行挂起非致命失败
      if (isApprovalPendingError(error)) {
        return true;
      }
      const configurationIssue = describeSkillConfigurationIssue(
        error instanceof Error ? error.message : String(error),
      );
      if (configurationIssue) {
        // 技能自身缺少凭证属于可恢复的用户配置问题，作为正常对话回复结束本轮，避免外层将其标记为运行失败。
        await this.appService.completeRuntimeRun(context.run.id, configurationIssue, {
          ...assistantMetadata,
          runtimeEngine: 'deepagents',
          final: true,
          configurationIssue: true,
        });
        return true;
      }
      throw error;
    } finally {
      // 释放运行级沙箱前回收产物；异常、中止和审批挂起时已生成的文件也不会丢失。
      if (isSandbox && isDockerSandboxBackend(backend) && !sandboxOutputsExported) {
        await exportSandboxOutputsToWorkspace(backend, backendRootDir, sandboxOutputBaseline, this.appService, context.task.id, workspaceId);
      }
      if (!isSandbox && !localOutputsRecorded) {
        await recordLocalWorkspaceOutputs(
          backendRootDir,
          localArtifactBaseline ?? {},
          this.appService,
          context.task.id,
          workspaceId,
        );
        localOutputsRecorded = true;
      }

      // 恢复共享后端上本轮临时安装的权限钩子。
      restoreBackend?.();

      // 运行级容器在本轮结束时立即释放，避免占用其他任务的执行资源。
      try {
        if (disposeBackend && 'stop' in backend && typeof (backend as any).stop === 'function') {
          await (backend as any).stop();
        } else if (disposeBackend && 'close' in backend && typeof (backend as any).close === 'function') {
          await (backend as any).close();
        }
      } finally {
        await releaseSandbox?.();
      }
    }
  }

  /**
   * 将 Anybuddy 的 ToolDefinition 转换为 DeepAgent / LangChain 的 tool
   * 
   * @param toolDefinition Anybuddy 工具定义
   * @param context 工具执行上下文
   */
  private toDeepAgentTool(toolDefinition: ToolDefinition, context: ExecuteAgentParams['toolExecutionContext']) {
    const description = toolDefinition.requiresApproval
      ? `${toolDefinition.description} (pauses for confirmation before side effects)`
      : toolDefinition.description;

    return tool(
      async (args: Record<string, unknown>) => {
        const result = await toolDefinition.execute(context, args);
        if (result.data.pendingApproval) {
          throw new AgentApprovalPendingError(toolDefinition.name, result);
        }
        return serializeToolResult(result);
      },
      {
        name: toolDefinition.name,
        description,
        schema: toolDefinition.inputSchema ?? z.object({}).passthrough(),
      },
    );
  }

  /**
   * 解析需要注入的记忆文件列表（如项目根目录的 AGENTS.md）
   * 
   * @param rootDir 根目录物理路径
   * @returns 虚拟相对路径数组
   */
  private resolveMemoryFiles(rootDir: string) {
    let projectAgentFile = path.resolve(process.cwd(), 'AGENTS.md');
    // 打包后优先检查 resources 目录下的 AGENTS.md
    if (!existsSync(projectAgentFile) && process.resourcesPath) {
      const packagedAgentFile = path.join(process.resourcesPath, 'AGENTS.md');
      if (existsSync(packagedAgentFile)) {
        projectAgentFile = packagedAgentFile;
      }
    }
    const virtualPath = this.toBackendVirtualPath(rootDir, projectAgentFile);
    return virtualPath ? [virtualPath] : [];
  }

  /**
   * 解析并准备 Agent 技能列表（自动扫描全局技能或从选定 ID 加载并镜像到后端）
   * 
   * @param runId 运行 ID
   * @param skillIds 声明使用的技能 ID 列表
   * @param rootDir 后端根目录
   * @returns 解析后的后端虚拟路径数组
   */
  private async resolveSkillSources(
    runId: string,
    skillIds: string[],
    rootDir: string,
    sandboxBackend?: DockerSandboxBackendInstance,
  ) {
    let uniqueSkillIds = Array.from(new Set(skillIds.filter(Boolean)));
    const skillsRoot = getGlobalSkillsRoot();

    // 如果前端未选择任何技能，自动扫描全局技能目录下所有包含 SKILL.md 的有效技能并按名称排序传入
    if (uniqueSkillIds.length === 0 && existsSync(skillsRoot)) {
      try {
        const entries = await readdir(skillsRoot, { withFileTypes: true });
        const autoScannedSkillIds: string[] = [];
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const skillFile = path.join(skillsRoot, entry.name, 'SKILL.md');
            if (existsSync(skillFile)) {
              autoScannedSkillIds.push(entry.name);
            }
          }
        }
        uniqueSkillIds = autoScannedSkillIds.sort((a, b) => a.localeCompare(b));
        console.debug('[DeepAgentSkills] 自动扫描并装载全局技能列表:', uniqueSkillIds);
      } catch (error) {
        console.debug('[DeepAgentSkills] 自动扫描全局技能目录失败:', error);
      }
    }

    await this.appService.appendRuntimeEvent(runId, 'run_status', {
      status: 'running',
      currentNode: 'loading_skills',
      runtimeEngine: 'deepagents',
      requestedSkillIds: uniqueSkillIds,
    });

    const resolved: Array<{
      skillId: string
      source: string
      cachedPath: string
      virtualPath: string
    }> = [];

    for (const skillId of uniqueSkillIds) {
      let picked: { source: string; cachedPath: string; virtualPath: string } | null = null;
      const skillDir = path.join(skillsRoot, skillId);
      const skillFile = path.join(skillDir, 'SKILL.md');
      if (existsSync(skillFile)) {
        if (sandboxBackend) {
          const virtualPath = await mirrorSkillIntoRemoteSandboxBackend(sandboxBackend, skillDir, skillId);
          if (virtualPath) {
            picked = { source: skillDir, cachedPath: virtualPath, virtualPath };
          }
        } else {
          // 本地模式通过 LocalShellBackend 就地拦截器直接读取宿主机全局技能，无需向工作区物理复制
          const virtualPath = `/${SYSTEM_SKILL_CACHE_DIRNAME}/${skillId}`;
          picked = { source: skillDir, cachedPath: skillDir, virtualPath };
        }
      }

      if (picked) {
        console.debug('[DeepAgentSkills] resolve hit', picked);
        await this.appService.appendRuntimeEvent(runId, 'run_status', {
          status: 'running',
          currentNode: 'skill_loaded',
          runtimeEngine: 'deepagents',
          skillId,
          source: picked.source,
          cachedPath: picked.cachedPath,
          virtualPath: picked.virtualPath,
          skillsRoot,
        });
        resolved.push({ ...picked, skillId });
      } else {
        console.debug('[DeepAgentSkills] resolve miss', {
          skillId,
          rootDir,
          tried: [skillsRoot],
        });
        await this.appService.appendRuntimeEvent(runId, 'run_status', {
          status: 'running',
          currentNode: 'skill_missing',
          runtimeEngine: 'deepagents',
          skillId,
          tried: [skillsRoot],
        });
      }
    }

    const virtualPaths = resolved.map(item => item.virtualPath);
    console.debug('[DeepAgentSkills] resolve summary', {
      requested: skillIds,
      unique: uniqueSkillIds,
      resolved: virtualPaths,
    });
    await this.appService.appendRuntimeEvent(runId, 'run_status', {
      status: 'running',
      currentNode: 'skills_ready',
      runtimeEngine: 'deepagents',
      requestedCount: uniqueSkillIds.length,
      resolvedCount: virtualPaths.length,
      resolved: virtualPaths,
    });
    return virtualPaths;
  }

  /**
   * 将物理绝对路径转换为沙箱后端使用的虚拟路径格式（以 `/` 开头）
   * 
   * @param rootDir 根目录绝对路径
   * @param absolutePath 目标物理绝对路径
   * @returns 虚拟路径字符串（如 '/.system-skill-cache/my-skill'），跨盘符或越界时返回 null
   */
  private toBackendVirtualPath(rootDir: string, absolutePath: string) {
    const normalizedRoot = path.resolve(rootDir);
    const normalizedTarget = path.resolve(absolutePath);

    if (!isSameDrive(normalizedRoot, normalizedTarget)) {
      return null;
    }

    const relativePath = path.relative(normalizedRoot, normalizedTarget);
    if (!relativePath || relativePath === '') {
      return '/';
    }

    const normalizedRelative = relativePath.replace(/\\/g, '/');
    if (normalizedRelative.startsWith('..')) {
      return null;
    }

    return `/${normalizedRelative}`;
  }

  /**
   * 创建后端：默认权限使用运行级本地 Docker，完全访问权限使用 LocalShellBackend。
   */
  private async createBackend(
    context: ExecuteAgentParams['context'],
    rootDir: string,
    workspaceName: string,
    workspaceId?: string,
    signal?: AbortSignal,
  ) {
    // 无论是本地模式还是 Docker 沙箱模式，执行前均安全清理宿主机工作区遗留的历史技能缓存，恢复干净工作区
    await cleanupLegacyWorkspaceSkillCache(rootDir);

    if (context.task.permissionMode === 'full_access') {
      // 预先组装宿主机完整运行环境：探测真实 Python 与 Node 路径并置顶 PATH，注入全局 node_modules 至 NODE_PATH
      const hostEnvSetup = await buildHostExecutionEnvironment();

      const backend = await LocalShellBackend.create({
        rootDir,
        virtualMode: true,
        inheritEnv: true,
        env: hostEnvSetup.env,
      });
      const restoreRuntimeProvisioningGuard = installWorkspaceRuntimeProvisioningGuard(backend);
      const restoreSkillGuard = installWorkspaceSkillVirtualPathGuard(backend, getGlobalSkillsRoot());
      console.debug('[DeepAgentBackend] 创建完全访问权限后端 LocalShellBackend', {
        runId: context.run.id,
        taskId: context.task.id,
        permissionMode: context.task.permissionMode,
        pythonPath: hostEnvSetup.pythonPath,
        nodePath: hostEnvSetup.nodePath,
        globalNodeModulesPath: hostEnvSetup.globalNodeModulesPath,
      });

      // 非 craft 模式下禁止写文件和修改文件。
      if (context.task.mode !== 'craft') {
        backend.write = async (filePath: string) => ({
          error: context.task.mode.toUpperCase() + ' mode must produce a plan and wait for user approval before writing files. Blocked write: ' + filePath,
          filesUpdate: null,
        });
        backend.edit = async (filePath: string) => ({
          error: context.task.mode.toUpperCase() + ' mode must produce a plan and wait for user approval before editing files. Blocked edit: ' + filePath,
          filesUpdate: null,
        });
      }

      return {
        backend,
        isSandbox: false,
        initialFiles: {} as WorkspaceFileSnapshot,
        localArtifactBaseline: await captureLocalArtifactMetadataSnapshot(rootDir),
        disposeBackend: true,
        releaseSandbox: undefined,
        restoreBackend: () => {
          restoreSkillGuard();
          restoreRuntimeProvisioningGuard();
        },
      };
    }

    // 获取系统设置中的最大任务并发数（默认值为 2）
    const settings = this.appService.getSettings();
    const maxConcurrentTasks = settings?.maxConcurrentRuns || DEFAULT_MAX_CONCURRENT_AGENT_TASKS;

    const sandboxLease = await DockerSandboxBackend.createRunSandbox(
      context.task.id,
      workspaceName,
      workspaceId,
      signal,
      maxConcurrentTasks,
    );
    const { backend } = sandboxLease;
    const restoreRuntimeProvisioningGuard = installWorkspaceRuntimeProvisioningGuard(backend);
    const initialFiles = await loadInitialWorkspaceFiles(rootDir);
    const initialFileUploads: Array<[string, Uint8Array]> = [
      ...Object.entries(initialFiles),
      // 每轮清空旧变更清单，删除/改名必须由本轮 Agent 显式提交。
      [SANDBOX_FILE_CHANGE_MANIFEST, new TextEncoder().encode('{"changes":[]}')],
    ];

    try {
      // task 目录会跨多轮保留；每轮以宿主机为准刷新最新文件，脚本等辅助文件只留在容器内供后续参考。
      const uploadResults = await backend.syncWorkspaceFiles(initialFileUploads);
      const failedUploads = uploadResults.filter(item => item.error);
      if (failedUploads.length > 0) {
        throw new Error('本地 Docker 沙箱初始化文件上传失败：' + failedUploads.map(item => item.path).join(', '));
      }
    } catch (error) {
      restoreRuntimeProvisioningGuard();
      await sandboxLease.release();
      throw error;
    }

    console.debug('[DeepAgentBackend] 使用持久 Docker task 工作目录', {
      runId: context.run.id,
      taskId: context.task.id,
      permissionMode: context.task.permissionMode,
      initialFileCount: Object.keys(initialFiles).length,
    });

    const originalWrite = backend.write;
    const originalEdit = backend.edit;
    if (context.task.mode !== 'craft') {
      backend.write = async (filePath: string) => ({
        error: context.task.mode.toUpperCase() + ' mode must produce a plan and wait for user approval before writing files. Blocked write: ' + filePath,
        filesUpdate: null,
      });
      backend.edit = async (filePath: string) => ({
        error: context.task.mode.toUpperCase() + ' mode must produce a plan and wait for user approval before editing files. Blocked edit: ' + filePath,
        filesUpdate: null,
      });
    }

    return {
      backend,
      isSandbox: true,
      initialFiles,
      localArtifactBaseline: undefined,
      disposeBackend: false,
      releaseSandbox: sandboxLease.release,
      restoreBackend: () => {
        backend.write = originalWrite;
        backend.edit = originalEdit;
        restoreRuntimeProvisioningGuard();
      },
    };
  }

  /**
   * 解析 DeepAgent 权限配置
   * 
   * @param _context 执行上下文
   */
  private resolvePermissions(_context: ExecuteAgentParams['context']) {
    // 默认权限通过运行级本地 Docker 容器隔离执行；完全访问权限使用本地 Shell backend。
    // 不使用 DeepAgents 的逐命令 interruptOn，避免在沙盒运行中请求人工审批。
    return undefined;
  }
}
