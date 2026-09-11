import { createMiddleware, tool } from 'langchain';
import { ChatOpenAI } from '@langchain/openai';
import { createDeepAgent, FilesystemBackend, LocalShellBackend, registerHarnessProfile } from 'deepagents/node';
import { Buffer } from 'node:buffer';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { AppService } from './app-service.js';
import type { AgentExecutor, ExecuteAgentParams } from './agent-executor.js';
import { OpenAIModelService } from './openai-model-service.js';
import {
  DOCKER_SANDBOX_WORKDIR,
  isAllowedArtifactFile,
  isRuntimeEnvironmentDirectory,
  DockerSandboxBackend,
  DEFAULT_MAX_CONCURRENT_AGENT_TASKS,
} from './docker-sandbox-backend.js';
import type { ModelMessage, ResolvedModelConfig, ToolDefinition, ToolExecutionResult } from './agent-runtime-types.js';
import { AgentApprovalPendingError, ModelApiModeMismatchError } from './agent-runtime-types.js';

type DockerSandboxBackendInstance = DockerSandboxBackend;

function isDockerSandboxBackend(candidate: unknown): candidate is DockerSandboxBackendInstance {
  return candidate instanceof DockerSandboxBackend;
}

type CommandExecutionResult = {
  output: string;
  exitCode: number | null;
  truncated?: boolean;
};

type CommandExecutionBackend<TResult extends CommandExecutionResult = CommandExecutionResult> = {
  execute(command: string): Promise<TResult>;
};

/** 返回工作区内创建 Python 运行时环境的命令拦截原因。 */
export function getWorkspaceRuntimeProvisioningBlockReason(command: string): string | null {
  const shellSegment = '(?:^|(?:&&|\\|\\||;|\\n)\\s*)';
  const pythonCommand = '(?:python(?:3(?:\\.\\d+)?)?(?:\\.exe)?|py(?:\\.exe)?)';
  const createsVirtualEnvironment = new RegExp(
    `${shellSegment}${pythonCommand}\\s+-m\\s+(?:venv|virtualenv)\\b|` +
      `${shellSegment}(?:virtualenv|uv\\s+venv|poetry\\s+env\\s+use|pipenv\\s+(?:--python|install)|conda\\s+create)\\b`,
    'i',
  );
  const installsPythonPackagesIntoWorkspace = new RegExp(
    `${shellSegment}(?:${pythonCommand}\\s+-m\\s+)?pip(?:3)?\\s+install[^\\r\\n]*(?:--target|--prefix|--root|\\s-t(?:\\s|=))`,
    'i',
  );
  const installsPythonRuntime = new RegExp(
    `${shellSegment}${pythonCommand}\\s+install\\b`,
    'i',
  );

  if (createsVirtualEnvironment.test(command)) {
    return '禁止在任务工作区创建 Python 虚拟环境。系统全局已提供 Python 环境，请直接使用系统环境或按全局规范处理。';
  }
  if (installsPythonPackagesIntoWorkspace.test(command)) {
    return '禁止通过 pip --target/--prefix/--root 将 Python 包安装到任务工作区。请直接使用全局环境或技能自身的外部缓存。';
  }
  if (installsPythonRuntime.test(command)) {
    return '禁止在任务工作区执行 py/python install 下载安装 Python 运行时。系统全局已配置 Python 环境，请直接调用全局路径。';
  }
  return null;
}

/** 在后端层拒绝会把 Python 环境写入任务工作区的命令，避免仅依赖提示词约束。 */
function installWorkspaceRuntimeProvisioningGuard<TResult extends CommandExecutionResult>(
  backend: CommandExecutionBackend<TResult>,
): () => void {
  const originalExecute = backend.execute.bind(backend);
  backend.execute = async (command: string): Promise<TResult> => {
    const blockReason = getWorkspaceRuntimeProvisioningBlockReason(command);
    if (blockReason) {
      return {
        output: `[STclaw] ${blockReason}`,
        exitCode: 1,
        truncated: false,
      } as TResult;
    }
    return originalExecute(command);
  };
  return () => {
    backend.execute = originalExecute;
  };
}

export type RuntimeAvailability = {
  pythonAvailable: boolean;
  nodeAvailable: boolean;
  pythonPath?: string;
  nodePath?: string;
  /** 全局 node_modules 物理绝对路径（如 E:\nodejs\node_modules） */
  globalNodeModulesPath?: string;
  /** 系统全局已检测到的可用 Node 依赖包列表（如 ['docx', 'pptxgenjs']） */
  installedNodePackages?: string[];
  /** 系统全局已检测到的可用 Python 依赖包列表（如 ['docx', 'openpyxl']） */
  installedPythonPackages?: string[];
};

/** 辅助执行探测命令，支持使用 backend 或直接使用宿主机 child_process 执行 */
async function executeProbeCommand(
  cmd: string,
  backend?: CommandExecutionBackend,
): Promise<{ exitCode: number; output: string }> {
  if (backend) {
    const res = await backend.execute(cmd);
    return { exitCode: res.exitCode ?? 1, output: res.output || '' };
  }
  try {
    const output = childProcess.execSync(cmd, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    return { exitCode: 0, output };
  } catch (err: unknown) {
    const errorWithStatus = err as { status?: number; stdout?: unknown };
    return {
      exitCode: typeof errorWithStatus.status === 'number' ? errorWithStatus.status : 1,
      output: errorWithStatus.stdout ? String(errorWithStatus.stdout) : '',
    };
  }
}

/**
 * 探测当前宿主机中真实可用的全局 Python 路径
 */
async function probeGlobalPython(backend?: CommandExecutionBackend): Promise<{ available: boolean; path?: string }> {
  const isWindows = process.platform === 'win32';
  try {
    const probeCmd = isWindows ? 'where.exe python' : 'which python3 || which python';
    const result = await executeProbeCommand(probeCmd, backend);
    if (result.exitCode === 0 && result.output) {
      const lines = result.output.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
      // Windows 下主动排除包含 WindowsApps 的商店占位桩，锁定真实运行环境
      const realPath = lines.find(line => !line.toLowerCase().includes('windowsapps'));
      if (realPath) {
        return { available: true, path: realPath };
      } else if (lines.length > 0) {
        return { available: true, path: lines[0] };
      }
    }
  } catch {
    // 忽略探测异常
  }

  // 兜底探测 py 启动器
  try {
    const pyCheck = await executeProbeCommand('py --version', backend);
    if (pyCheck.exitCode === 0) {
      const pyExec = await executeProbeCommand('py -c "import sys; print(sys.executable)"', backend);
      if (pyExec.exitCode === 0 && pyExec.output) {
        const detected = pyExec.output.split(/[\r\n]+/).map(l => l.trim()).find(Boolean);
        if (detected) return { available: true, path: detected };
      }
      return { available: true };
    }
  } catch {
    // 忽略异常
  }

  // 兜底扫描 Windows 常见全局安装路径
  if (isWindows) {
    const candidatePaths = [
      'C:\\Program Files\\Python312\\python.exe',
      'C:\\Program Files\\Python311\\python.exe',
      'C:\\Program Files\\Python310\\python.exe',
    ];
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidatePaths.push(
        path.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
        path.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
        path.join(localAppData, 'Programs', 'Python', 'Python310', 'python.exe'),
      );
    }
    for (const candidate of candidatePaths) {
      if (existsSync(candidate)) {
        return { available: true, path: candidate };
      }
    }
  }

  return { available: false };
}

/**
 * 探测当前宿主机中真实可用的全局 Node.js 路径
 */
async function probeGlobalNode(backend?: CommandExecutionBackend): Promise<{ available: boolean; path?: string }> {
  const isWindows = process.platform === 'win32';
  try {
    const probeCmd = isWindows ? 'where.exe node' : 'which node';
    const result = await executeProbeCommand(probeCmd, backend);
    if (result.exitCode === 0 && result.output) {
      const lines = result.output.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
      if (lines.length > 0) {
        return { available: true, path: lines[0] };
      }
    }
  } catch {
    // 忽略探测异常
  }

  // 兜底扫描 Windows 常见全局安装路径
  if (isWindows) {
    const candidatePaths = [
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Program Files (x86)\\nodejs\\node.exe',
    ];
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidatePaths.push(path.join(localAppData, 'Programs', 'node', 'node.exe'));
    }
    for (const candidate of candidatePaths) {
      if (existsSync(candidate)) {
        return { available: true, path: candidate };
      }
    }
  }

  return { available: false };
}

/**
 * 方案 A：缺失全局环境时，尝试通过系统包管理器（Windows 下优先使用 winget）全局静默安装 Python
 */
async function attemptInstallGlobalPython(backend: CommandExecutionBackend): Promise<{ available: boolean; path?: string }> {
  const isWindows = process.platform === 'win32';
  console.log('[RuntimeProvisioning] 宿主机全局未检测到 Python 环境，正在尝试调用系统包管理器全局安装...');

  try {
    if (isWindows) {
      // 检查 winget 包管理器是否可用
      const wingetCheck = await backend.execute('winget --version');
      if (wingetCheck.exitCode === 0) {
        console.log('[RuntimeProvisioning] 正在通过 winget 静默安装 Python.Python.3.12...');
        await backend.execute('winget install --id Python.Python.3.12 --exact --silent --accept-source-agreements --accept-package-agreements');
      }
    } else {
      // Linux 下若具备 apt，尝试全局安装
      const whichApt = await backend.execute('which apt-get');
      if (whichApt.exitCode === 0) {
        await backend.execute('sudo apt-get update && sudo apt-get install -y python3 python3-pip');
      }
    }
  } catch (error) {
    console.warn('[RuntimeProvisioning] 全局安装 Python 尝试失败:', error);
  }

  // 安装完成后再次探测，确认是否已成功可用并获取其真实物理路径
  return probeGlobalPython(backend);
}

/**
 * 方案 A：缺失全局环境时，尝试通过系统包管理器（Windows 下优先使用 winget）全局静默安装 Node.js
 */
async function attemptInstallGlobalNode(backend: CommandExecutionBackend): Promise<{ available: boolean; path?: string }> {
  const isWindows = process.platform === 'win32';
  console.log('[RuntimeProvisioning] 宿主机全局未检测到 Node.js 环境，正在尝试调用系统包管理器全局安装...');

  try {
    if (isWindows) {
      // 检查 winget 包管理器是否可用
      const wingetCheck = await backend.execute('winget --version');
      if (wingetCheck.exitCode === 0) {
        console.log('[RuntimeProvisioning] 正在通过 winget 静默安装 OpenJS.NodeJS.LTS...');
        await backend.execute('winget install --id OpenJS.NodeJS.LTS --exact --silent --accept-source-agreements --accept-package-agreements');
      }
    } else {
      const whichApt = await backend.execute('which apt-get');
      if (whichApt.exitCode === 0) {
        await backend.execute('sudo apt-get update && sudo apt-get install -y nodejs npm');
      }
    }
  } catch (error) {
    console.warn('[RuntimeProvisioning] 全局安装 Node.js 尝试失败:', error);
  }

  // 安装完成后再次探测
  return probeGlobalNode(backend);
}

/**
 * 探测或推导当前宿主机全局 npm node_modules 目录绝对路径
 * 
 * @param backend 可选的命令执行后端
 * @param nodePath 可选的已探测 Node 真实路径
 * @returns 全局 node_modules 物理绝对路径
 */
export async function resolveGlobalNodeModulesPath(
  backend?: CommandExecutionBackend,
  nodePath?: string,
): Promise<string | undefined> {
  // 1. 若提供了已探测到的 nodePath，优先基于其安装目录推导全局 node_modules（速度最快且最准）
  if (nodePath) {
    const directModules = path.join(path.dirname(nodePath), 'node_modules');
    if (existsSync(directModules)) {
      return directModules;
    }
  }

  // 2. 通过 backend 尝试执行 npm root -g
  if (backend) {
    try {
      const result = await backend.execute('npm root -g');
      if (result.exitCode === 0 && result.output) {
        const detected = result.output.split(/[\r\n]+/).map(l => l.trim()).find(Boolean);
        if (detected && existsSync(detected)) {
          return detected;
        }
      }
    } catch {
      // 忽略探测异常
    }
  }

  // 3. 检查系统当前已有的 NODE_PATH 环境变量
  if (process.env.NODE_PATH && existsSync(process.env.NODE_PATH)) {
    return process.env.NODE_PATH;
  }

  // 4. 兜底扫描常见全局安装路径
  const isWindows = process.platform === 'win32';
  if (isWindows) {
    const candidatePaths = [
      'E:\\nodejs\\node_modules',
      'C:\\Program Files\\nodejs\\node_modules',
      'C:\\Program Files (x86)\\nodejs\\node_modules',
    ];
    const appData = process.env.APPDATA;
    if (appData) {
      candidatePaths.push(path.join(appData, 'npm', 'node_modules'));
    }
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      candidatePaths.push(path.join(localAppData, 'Programs', 'node', 'node_modules'));
    }
    for (const cand of candidatePaths) {
      if (cand && existsSync(cand)) {
        return cand;
      }
    }
  } else {
    const candidatePaths = [
      '/usr/local/lib/node_modules',
      '/usr/lib/node_modules',
    ];
    for (const cand of candidatePaths) {
      if (existsSync(cand)) {
        return cand;
      }
    }
  }

  return undefined;
}

/**
 * 组装宿主机运行环境的完整环境变量。
 * 确保真实全局 Python、Scripts (pip)、Node 目录前置置顶于 PATH，
 * 并注入宿主机全局 node_modules 路径至 NODE_PATH。
 */
export async function buildHostExecutionEnvironment(
  backend?: CommandExecutionBackend,
): Promise<{
  env: Record<string, string>;
  pythonPath?: string;
  nodePath?: string;
  globalNodeModulesPath?: string;
}> {
  const hostEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
  };

  // 1. 探测宿主机全局 Python 真实路径（自动排除 WindowsApps 占位桩）
  const pythonProbe = await probeGlobalPython(backend);
  // 2. 探测宿主机全局 Node.js 真实路径
  const nodeProbe = await probeGlobalNode(backend);
  // 3. 探测宿主机全局 node_modules 物理绝对路径
  const globalNodeModulesPath = await resolveGlobalNodeModulesPath(backend, nodeProbe.path);

  // 4. 将全局 Python 及 Scripts (pip) 目录、Node 目录置顶注入 PATH 前端
  const prependPaths: string[] = [];
  if (pythonProbe.available && pythonProbe.path) {
    const pyDir = path.dirname(pythonProbe.path);
    prependPaths.push(pyDir);
    const pyScriptsDir = path.join(pyDir, 'Scripts');
    if (existsSync(pyScriptsDir)) {
      prependPaths.push(pyScriptsDir);
    }
  }
  if (nodeProbe.available && nodeProbe.path) {
    const nodeDir = path.dirname(nodeProbe.path);
    prependPaths.push(nodeDir);
  }

  if (prependPaths.length > 0) {
    const currentPath = hostEnv.PATH || hostEnv.Path || '';
    const newPath = [...prependPaths, currentPath].filter(Boolean).join(path.delimiter);
    hostEnv.PATH = newPath;
    hostEnv.Path = newPath;
  }

  // 5. 注入全局 NODE_PATH，确保 Node 脚本能够直接 require 全局安装的 docx / pptxgenjs 等包
  if (globalNodeModulesPath) {
    hostEnv.NODE_PATH = hostEnv.NODE_PATH
      ? `${globalNodeModulesPath}${path.delimiter}${hostEnv.NODE_PATH}`
      : globalNodeModulesPath;
  }

  return {
    env: hostEnv,
    pythonPath: pythonProbe.path,
    nodePath: nodeProbe.path,
    globalNodeModulesPath,
  };
}

/**
 * 提前检测全局 node_modules 中已存在的常用依赖包
 */
export function inspectInstalledNodePackages(globalNodeModulesPath?: string): string[] {
  if (!globalNodeModulesPath || !existsSync(globalNodeModulesPath)) {
    return [];
  }
  const commonPackages = ['docx', 'pptxgenjs', 'xlsx', 'exceljs', 'pdf-lib', 'sharp'];
  const installed: string[] = [];
  for (const pkg of commonPackages) {
    if (existsSync(path.join(globalNodeModulesPath, pkg))) {
      installed.push(pkg);
    }
  }
  return installed;
}

/**
 * 提前检测全局 Python 环境中已存在的常用依赖包
 */
export async function inspectInstalledPythonPackages(
  backend: CommandExecutionBackend,
  pythonPath?: string,
): Promise<string[]> {
  if (!pythonPath) {
    return [];
  }
  const commonPackages = ['docx', 'openpyxl', 'pptx', 'pandas', 'pypdf', 'reportlab', 'requests'];
  try {
    const pkgArgs = commonPackages.join(' ');
    const probeCmd = `"${pythonPath}" -c "import importlib.util, sys; print(','.join([p for p in sys.argv[1:] if importlib.util.find_spec(p) is not None]))" ${pkgArgs}`;
    const result = await backend.execute(probeCmd);
    if (result.exitCode === 0 && result.output) {
      const outputLine = result.output.split(/[\r\n]+/).map(l => l.trim()).find(Boolean);
      if (outputLine) {
        return outputLine.split(',').map(p => p.trim()).filter(Boolean);
      }
    }
  } catch {
    // 忽略异常
  }
  return [];
}

/**
 * 执行前动态检测当前电脑中真实可用的 Python 与 Node 全局绝对路径以及已预装的常用依赖包。
 * 遵循规范：先检测系统全局环境；已有则直接使用避免重复安装；
 * 若全局缺失对应环境，则通过系统包管理器（方案A）全局安装到系统目录并直接复用。
 */
export async function inspectRuntimeAvailability(backend: CommandExecutionBackend): Promise<RuntimeAvailability> {
  // 1. 探测当前机器的全局 Python 真实绝对路径
  let pythonProbe = await probeGlobalPython(backend);
  if (!pythonProbe.available) {
    // 全局未找到对应环境路径：自动尝试通过系统包管理器全局安装，并确保可用供后续复用
    pythonProbe = await attemptInstallGlobalPython(backend);
  }

  // 2. 探测当前机器的全局 Node 真实绝对路径
  let nodeProbe = await probeGlobalNode(backend);
  if (!nodeProbe.available) {
    // 全局未找到对应环境路径：自动尝试通过系统包管理器全局安装，并确保可用供后续复用
    nodeProbe = await attemptInstallGlobalNode(backend);
  }

  // 3. 探测全局 Node node_modules 路径及已安装常用依赖
  const globalNodeModulesPath = await resolveGlobalNodeModulesPath(backend, nodeProbe.path);
  const installedNodePackages = inspectInstalledNodePackages(globalNodeModulesPath);

  // 4. 探测全局 Python 已安装常用依赖
  const installedPythonPackages = await inspectInstalledPythonPackages(backend, pythonProbe.path);

  return {
    pythonAvailable: pythonProbe.available,
    nodeAvailable: nodeProbe.available,
    pythonPath: pythonProbe.path,
    nodePath: nodeProbe.path,
    globalNodeModulesPath,
    installedNodePackages,
    installedPythonPackages,
  };
}

// STclaw 只允许显式专家团成员作为子 Agent，禁用 DeepAgents 默认通用子 Agent。
registerHarnessProfile('openai', {
  generalPurposeSubagent: { enabled: false },
});

function isTaskTool(candidate: unknown): candidate is { name: string } {
  return Boolean(candidate && typeof candidate === 'object' && 'name' in candidate && candidate.name === 'task');
}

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

// 单专家模式从模型可见工具中移除 task，确保不会触发子 Agent 调度。
const hideTaskToolMiddleware = createMiddleware({
  name: 'STclawHideTaskTool',
  wrapModelCall(request, handler) {
    return handler({
      ...request,
      tools: request.tools?.filter(candidate => !isTaskTool(candidate)),
    });
  },
});

type GatewayContentBlock = Record<string, unknown>;

/** 将图片、文件等多模态 Block 转换为 OpenAI / LiteLLM 兼容网关接受的格式 */
export function normalizeGatewayImageContent(content: unknown, defaultFilename?: string): unknown {
  if (!Array.isArray(content)) return content;

  let changed = false;
  const normalizedContent = content.map(item => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    const block = item as GatewayContentBlock;

    // 1. 处理文件类型 Block (如 deepagents 的 read_file 读取 PDF 等非文本文件产生的 Block)
    if (block.type === 'file') {
      changed = true;
      const fileObj = (block.file && typeof block.file === 'object') ? (block.file as Record<string, unknown>) : null;

      // 1.1 如果已经包含了合规的 file_id 或 file_data，保持结构完整
      if (fileObj && (fileObj.file_id || fileObj.file_data)) {
        return block;
      }

      // 1.2 如果根级直接带有 file_id
      if (typeof block.file_id === 'string' && block.file_id) {
        return {
          type: 'file',
          file: {
            file_id: block.file_id,
            ...(typeof block.filename === 'string' ? { filename: block.filename } : {}),
          },
        };
      }

      // 1.3 提取 base64 数据与 MIME 类型，构造符合 OpenAI / LiteLLM 规范的 file_data
      const rawData = typeof block.data === 'string' && block.data
        ? block.data
        : (typeof fileObj?.data === 'string' && fileObj.data ? fileObj.data : '');
      const rawFileData = typeof block.file_data === 'string' && block.file_data
        ? block.file_data
        : (typeof fileObj?.file_data === 'string' && fileObj.file_data ? fileObj.file_data : '');

      const filename = (typeof (block.metadata as Record<string, unknown> | undefined)?.filename === 'string' && (block.metadata as Record<string, unknown>).filename)
        || (typeof block.filename === 'string' && block.filename)
        || (typeof fileObj?.filename === 'string' && fileObj.filename)
        || (typeof block.name === 'string' && block.name)
        || defaultFilename
        || 'document.pdf';

      if (rawFileData) {
        return {
          type: 'file',
          file: {
            file_data: rawFileData,
            filename,
          },
        };
      }

      if (rawData) {
        const mimeType = (typeof block.mimeType === 'string' && block.mimeType)
          || (typeof block.mime_type === 'string' && block.mime_type)
          || (typeof fileObj?.mimeType === 'string' && fileObj.mimeType)
          || (typeof fileObj?.mime_type === 'string' && fileObj.mime_type)
          || 'application/pdf';
        const fileData = rawData.startsWith('data:') ? rawData : `data:${mimeType};base64,${rawData}`;
        return {
          type: 'file',
          file: {
            file_data: fileData,
            filename,
          },
        };
      }

      // 1.4 无有效数据时降级为文本占位，避免网关请求直接抛出 400 .messages: file must have a file_id or file_data
      return {
        type: 'text',
        text: `[文件附件读取完成但内容未包含有效数据: ${(block.name as string) || (block.filename as string) || defaultFilename || '未命名文件'}]`,
      };
    }

    // 2. 处理标准 image 类型 Block，转换为 OpenAI 兼容的 image_url
    if (block.type === 'image') {
      changed = true;
      if (typeof block.url === 'string' && block.url) {
        return {
          type: 'image_url',
          image_url: { url: block.url },
        };
      }
      if (typeof block.data === 'string' && block.data) {
        const mimeType = typeof block.mimeType === 'string' && block.mimeType
          ? block.mimeType
          : (typeof block.mime_type === 'string' && block.mime_type ? block.mime_type : 'image/png');
        return {
          type: 'image_url',
          image_url: { url: `data:${mimeType};base64,${block.data}` },
        };
      }
      // 不完整或缺少实际数据的图片块降级为文本占位，避免网关请求直接报错
      return {
        type: 'text',
        text: '[图片内容不可用，已忽略]',
      };
    }

    // 3. 处理 audio 类型 Block，转换为 OpenAI 兼容的 input_audio
    if (block.type === 'audio') {
      changed = true;
      if (typeof block.data === 'string' && block.data) {
        const mimeType = typeof block.mimeType === 'string' && block.mimeType
          ? block.mimeType
          : (typeof block.mime_type === 'string' && block.mime_type ? block.mime_type : 'audio/wav');
        const format = mimeType.replace(/^audio\//, '') || 'wav';
        return {
          type: 'input_audio',
          input_audio: {
            data: block.data,
            format: format === 'mp3' ? 'mp3' : 'wav',
          },
        };
      }
      return {
        type: 'text',
        text: '[音频内容不可用，已忽略]',
      };
    }

    return item;
  });

  return changed ? normalizedContent : content;
}

/** 在模型请求发出前统一适配多模态（图片/文件）Block，兼容 OpenAI / LiteLLM 格式规范 */
const normalizeGatewayImageMiddleware = createMiddleware({
  name: 'STclawNormalizeGatewayImage',
  wrapModelCall(request, handler) {
    // 建立工具调用与文件名称映射，方便为 ToolMessage 附件推导更有意义的文件名
    const toolCallFilenameMap = new Map<string, string>();
    for (const msg of request.messages || []) {
      const recordMsg = msg as unknown as Record<string, unknown>;
      if (recordMsg && typeof recordMsg === 'object' && 'tool_calls' in recordMsg && Array.isArray(recordMsg.tool_calls)) {
        for (const tc of recordMsg.tool_calls as Array<{ id?: string; args?: Record<string, unknown> }>) {
          if (tc && tc.id && tc.args && typeof tc.args === 'object' && typeof tc.args.file_path === 'string') {
            const baseName = path.basename(tc.args.file_path);
            if (baseName) {
              toolCallFilenameMap.set(tc.id, baseName);
            }
          }
        }
      }
    }

    const normalizedMessages = (request.messages || []).map(message => {
      if (!message) return message;
      if (Array.isArray(message.content)) {
        const recordMsg = message as unknown as Record<string, unknown>;
        const toolCallId = recordMsg.tool_call_id as string | undefined;
        const defaultFilename = toolCallId ? toolCallFilenameMap.get(toolCallId) : undefined;
        const normalizedContent = normalizeGatewayImageContent(message.content, defaultFilename);
        if (normalizedContent !== message.content) {
          try {
            message.content = normalizedContent as typeof message.content;
            return message;
          } catch {
            return Object.assign(Object.create(Object.getPrototypeOf(message)), message, {
              content: normalizedContent,
            });
          }
        }
      }
      return message;
    });

    return handler({
      ...request,
      messages: normalizedMessages,
    });
  },
});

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
 * 规范化消息内容为字符串或 null
 * 
 * @param content 原始消息内容（可能为字符串或多模态数组）
 * @returns 提取合并后的字符串内容，无效内容返回 null
 */
function normalizeMessageContent(content: unknown): string | null {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return null;
  }

  const text = content
    .map(item => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      if ('text' in item && typeof item.text === 'string') {
        return item.text;
      }

      if ('content' in item && typeof item.content === 'string') {
        return item.content;
      }

      return '';
    })
    .join('')
    .trim();

  return text || null;
}

/**
 * 移除推理模型（如 DeepSeek-R1、Qwen-Reasoning 等）意外写入正文的 <think> 块，避免思维链进入消息流与持久化记录。
 */
export function stripThinkingContent(content: string): string {
  const withoutThinkBlocks = content
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<think\b[^>]*$/gi, '');

  // 流式分块可能将 <think> 标签切开，暂时隐藏标签前缀，等下一块到达后再统一处理。
  return withoutThinkBlocks.replace(/<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i, '').trim();
}

/** 将用户可见文本中的 Docker 路径与相对产物路径（如 deliverables/xxx）映射为真实本地工作区绝对路径。 */
export function normalizeSandboxOutputPaths(
  content: string,
  workspaceRoot: string,
  containerWorkspaceRoot = DOCKER_SANDBOX_WORKDIR,
): string {
  if (!content) return content;
  const localWorkspaceRoot = path.resolve(workspaceRoot);
  const mapDockerPath = (value: string, dockerRoot: string) => {
    const escapedDockerRoot = dockerRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const dockerPathPattern = new RegExp(`${escapedDockerRoot}(?:/[^\\s\`"'<>()[\\]{}，。；：！？]*)?`, 'g');
    return value.replace(dockerPathPattern, dockerPath => {
      const relativePath = dockerPath.slice(dockerRoot.length).replace(/^\//, '');
      // 若该相对路径为具体文件且属于不可同步的非产物格式，则不映射为外部工作区路径，避免误报保存至外部目录
      if (relativePath && path.posix.extname(relativePath) && !isAllowedArtifactFile(relativePath)) {
        return relativePath;
      }
      return relativePath
        ? localWorkspaceRoot + path.sep + relativePath.replace(/\//g, path.sep)
        : localWorkspaceRoot;
    });
  };

  // 1. 兼容当前容器工作区与旧的共享 Docker 根目录，确保用户不会看到容器内部路径。
  let normalized = containerWorkspaceRoot
    ? mapDockerPath(content, containerWorkspaceRoot)
    : content;
  normalized = mapDockerPath(normalized, DOCKER_SANDBOX_WORKDIR);

  // 2. 将 deliverables/...、/deliverables/...、./deliverables/... 等相对产物路径映射为宿主机真实完整路径
  const relativeDeliverablesPattern = /(^|[^a-zA-Z0-9_\-\\/])(?:\.\/|\/|\.\\|\\)?(deliverables[\\/][^\s\`"'<>()\[\]{}，。；：！？]+)/g;
  normalized = normalized.replace(relativeDeliverablesPattern, (match, prefix, relativePath) => {
    const normalizedRelative = relativePath.replace(/\\/g, '/');
    const ext = path.posix.extname(normalizedRelative);
    // 若包含扩展名且属于不可作为交付成果的文件格式，则保持原样不映射
    if (ext && !isAllowedArtifactFile(normalizedRelative)) {
      return match;
    }
    const fullPath = localWorkspaceRoot + path.sep + normalizedRelative.replace(/\//g, path.sep);
    return `${prefix}${fullPath}`;
  });

  // 3. 兼容匹配根目录下的虚拟相对产物路径（如 ./report.docx、/report.docx）并映射为宿主机绝对路径
  const rootRelativePattern = /(^|[^a-zA-Z0-9_\-\\/])(?:\.\/|\/|\.\\)([^\s\`"'<>()\[\]{}，。；：！？\\/]+\.(?:docx?|xlsx?|pptx?|pdf|txt|csv|md|markdown))\b/gi;
  normalized = normalized.replace(rootRelativePattern, (match, prefix, fileName) => {
    if (!isAllowedArtifactFile(fileName)) {
      return match;
    }
    const fullPath = localWorkspaceRoot + path.sep + fileName;
    return `${prefix}${fullPath}`;
  });

  return normalized;
}

/**
 * 校验并优化助手消息中的外部工作区路径展示：
 * 若文本中声称某个文件保存在宿主机外部工作区目录，但该文件并未实际同步（既不在 exportedPaths 中，也不在本地磁盘上），
 * 则将其替换为相对路径并标明未同步到外部工作区，避免误导用户。
 */
export function sanitizeUnexportedHostPaths(
  content: string,
  workspaceRoot: string,
  exportedPaths: string[],
): string {
  if (!content) return content;
  const localWorkspaceRoot = path.resolve(workspaceRoot);
  const exportedNormalized = new Set(exportedPaths.map(p => path.resolve(p).toLowerCase()));

  // 匹配宿主机绝对路径，如 C:\Users\...\xxx 或 /home/.../xxx
  const escapedRoot = localWorkspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pathPattern = new RegExp(`${escapedRoot}([\\\\/][^\\s\`"'<>()[\\]{}，。；：！？]+)`, 'g');

  return content.replace(pathPattern, (fullMatch, subPath) => {
    const candidatePath = path.resolve(localWorkspaceRoot, subPath.replace(/^[\\/]/, ''));
    const ext = path.extname(candidatePath);
    // 仅针对包含扩展名的文件路径进行校验
    if (!ext) {
      return fullMatch;
    }
    // 如果已在导出的产物清单中，或者宿主机物理磁盘上真实存在，则保留该外部绝对路径
    if (exportedNormalized.has(candidatePath.toLowerCase()) || existsSync(candidatePath)) {
      return fullMatch;
    }
    // 未实际成功导出至外部工作区：将其回退为相对路径并清晰标明未同步
    const relPath = path.relative(localWorkspaceRoot, candidatePath).replace(/\\/g, '/');
    return `${relPath}（未同步到外部工作区）`;
  });
}

/**
 * 规范化角色标识为标准的 ModelMessage 角色类型。
 *
 * @param role 原始角色字符串
 * @returns 标准角色类型标识或 null
 */
function normalizeRole(role: string): ModelMessage['role'] | null {
  switch (role) {
    case 'assistant':
    case 'ai':
      return 'assistant';
    case 'user':
    case 'human':
      return 'user';
    case 'system':
      return 'system';
    case 'tool':
      return 'tool';
    default:
      return null;
  }
}

/**
 * 获取 Windows 绝对路径中的盘符字母（小写）
 * 
 * @param absolutePath 绝对路径
 * @returns 盘符字母小写（如 'c'、'd'），若无盘符则返回空字符串
 */
function getDriveLetter(absolutePath: string): string {
  const normalized = path.resolve(absolutePath);
  const parsed = path.parse(normalized);
  if (parsed.root) {
    const drive = parsed.root.replace(/[/\\]+$/, '').charAt(0);
    if (drive) return drive.toLowerCase();
  }
  return '';
}

/**
 * 检查两个绝对路径是否位于同一个盘符下
 * 
 * @param a 路径 A
 * @param b 路径 B
 * @returns 是否相同盘符
 */
function isSameDrive(a: string, b: string): boolean {
  const driveA = getDriveLetter(a);
  const driveB = getDriveLetter(b);
  if (!driveA || !driveB) return false;
  return driveA === driveB;
}

import { CONFIG_DIR_NAME } from '../../shared/constants.js';

/**
 * 递归读取物理工作区目录文件，生成远程沙盒初始化所需的相对路径文件字典
 * 
 * @param rootDir 工作区物理根目录
 * @param maxFiles 文件加载上限（防止内存开销过大）
 * @param maxFileSize 单文件读取最大体积限制（默认 2MB）
 */
type WorkspaceFileSnapshot = Record<string, Uint8Array>;
type SandboxArtifactBackend = Pick<DockerSandboxBackendInstance, 'downloadWorkspaceFiles'> & {
  downloadFiles?: DockerSandboxBackendInstance['downloadFiles'];
  getContainerWorkspaceRoot?: () => string;
};

/** 沙箱向宿主机提交成果时使用的显式变更清单。 */
export type FileChange = {
  type: 'create' | 'modify' | 'rename' | 'delete';
  sourcePath?: string;
  targetPath: string;
  baselineHash?: string;
};

type SandboxArtifactFile = {
  containerPath: string;
  virtualPath: string;
  relativePath: string;
  content: Uint8Array;
};

type SandboxOutputSyncResult = {
  exportedPaths: string[];
  conflicts: string[];
};

const SANDBOX_FILE_CHANGE_MANIFEST = '/.stclaw-file-changes.json';

const workspacePathLocks = new Map<string, Promise<void>>();

/** 比较文件原始字节，避免文本解码破坏二进制产物。 */
function fileContentEquals(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength !== right.byteLength) return false;
  return left.every((value, index) => value === right[index]);
}

/** 使用内容哈希确认宿主机文件未被用户或其它 task 修改。 */
function hashFileContent(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

async function readFileIfExists(filePath: string): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 同一目标路径的写入和改名串行，任务之间不会锁住整个工作区。 */
async function withWorkspacePathLocks<T>(paths: string[], operation: () => Promise<T>): Promise<T> {
  const lockPaths = Array.from(new Set(paths.map(filePath => path.resolve(filePath)))).sort();
  const releases: Array<() => void> = [];

  try {
    for (const lockPath of lockPaths) {
      const previous = workspacePathLocks.get(lockPath) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const hold = new Promise<void>(resolve => {
        release = resolve;
      });
      const current = previous.catch(() => undefined).then(() => hold);
      workspacePathLocks.set(lockPath, current);
      await previous.catch(() => undefined);
      releases.push(() => {
        release();
        if (workspacePathLocks.get(lockPath) === current) {
          workspacePathLocks.delete(lockPath);
        }
      });
    }
    return await operation();
  } finally {
    for (const release of releases.reverse()) {
      release();
    }
  }
}

/** 在同一目录中写入临时文件后原子替换目标文件，避免中断时留下半成品。 */
async function writeFileAtomically(filePath: string, content: Uint8Array): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.stclaw-${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporaryPath, content);
    await rename(temporaryPath, filePath);
  } catch (error) {
    // 临时文件不属于用户成果；写入失败时保留原目标文件，不进行关联删除。
    try {
      if (await readFileIfExists(temporaryPath)) await unlink(temporaryPath);
    } catch {
      // 清理临时文件失败不应覆盖原始写入异常。
    }
    throw error;
  }
}

async function loadInitialWorkspaceFiles(rootDir: string, maxFiles = 2000, maxFileSize = 2 * 1024 * 1024): Promise<WorkspaceFileSnapshot> {
  const initialFiles: WorkspaceFileSnapshot = {};
  const ignoredDirs = new Set(['node_modules', '.git', 'out', 'dist', '.vite', '.tmp-tests', 'userData', 'brain', STCLAW_DIRNAME, '.culclaw', SYSTEM_SKILL_CACHE_DIRNAME]);

  async function walk(dir: string) {
    if (Object.keys(initialFiles).length >= maxFiles) return;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (Object.keys(initialFiles).length >= maxFiles) break;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // 附件暂存目录虽为隐藏目录，但需要同步到 Docker 后端供 Agent 读取；运行时环境目录一律排除。
          if (
            ((!ignoredDirs.has(entry.name) && !isRuntimeEnvironmentDirectory(entry.name) && !entry.name.startsWith('.'))
              || entry.name === '.stclaw-inputs')
          ) {
            await walk(fullPath);
          }
        } else if (entry.isFile()) {
          try {
            const fileStat = await stat(fullPath);
            const relative = path.relative(rootDir, fullPath).replace(/\\/g, '/');
            // 上传附件允许达到应用的 50 MB 单文件上限，不能沿用普通工作区文件的 2 MB 限制。
            const fileSizeLimit = relative.startsWith('.stclaw-inputs/')
              ? 50 * 1024 * 1024
              : maxFileSize;
            if (fileStat.size <= fileSizeLimit) {
              const virtualPath = `/${relative}`;
              const content = await readFile(fullPath);
              initialFiles[virtualPath] = new Uint8Array(content);
            }
          } catch {
            // 忽略读取失败的单文件
          }
        }
      }
    } catch {
      // 忽略读取失败的目录
    }
  }

  await walk(rootDir);
  return initialFiles;
}

/** 本地物理工作区交付成果快照元数据（用于零内存开销快速识别新增/变更产物） */
export type LocalArtifactMetadata = {
  mtimeMs: number;
  size: number;
};
export type LocalArtifactMetadataSnapshot = Record<string, LocalArtifactMetadata>;

/**
 * 快速扫描本地物理工作区中符合用户交付成果白名单的文件元数据。
 * 注意：严禁在此处读取文件内容字节流，仅对符合 isAllowedArtifactFile 的交付文件记录 mtime 与 size，
 * 彻底避免因工作区存在海量代码或 Python 依赖导致 Electron 主进程 I/O 卡死的问题。
 */
export async function captureLocalArtifactMetadataSnapshot(
  rootDir: string,
  maxFiles = 3000,
): Promise<LocalArtifactMetadataSnapshot> {
  const metadataMap: LocalArtifactMetadataSnapshot = {};
  const ignoredDirs = new Set(['node_modules', '.git', 'out', 'dist', '.vite', '.tmp-tests', 'userData', 'brain', STCLAW_DIRNAME, '.culclaw', SYSTEM_SKILL_CACHE_DIRNAME]);

  async function walk(dir: string) {
    if (Object.keys(metadataMap).length >= maxFiles) return;
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (Object.keys(metadataMap).length >= maxFiles) break;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // 遇到运行时环境目录、隐藏目录直接跳过，绝不递归
          if (
            ((!ignoredDirs.has(entry.name) && !isRuntimeEnvironmentDirectory(entry.name) && !entry.name.startsWith('.'))
              || entry.name === '.stclaw-inputs')
          ) {
            await walk(fullPath);
          }
        } else if (entry.isFile()) {
          const relative = path.relative(rootDir, fullPath).replace(/\\/g, '/');
          // 核心过滤：若非允许的用户交付成果白名单后缀（如 .py, .js, .ts 等代码文件），直接跳过，不进行 stat
          if (!isAllowedArtifactFile(relative)) {
            continue;
          }
          try {
            const fileStat = await stat(fullPath);
            metadataMap[relative] = {
              mtimeMs: fileStat.mtimeMs,
              size: fileStat.size,
            };
          } catch {
            // 忽略访问失败的单文件
          }
        }
      }
    } catch {
      // 忽略读取失败的目录
    }
  }

  await walk(rootDir);
  return metadataMap;
}

/**
 * 登记 LocalShellBackend 本轮新增或修改的用户成果。
 * LocalShellBackend 直接写入物理工作区，不经过 Docker 的导出流程，
 * 采用轻量元数据（mtime + size）比对补齐任务产物索引，完全避免读取文件内容造成卡死。
 */
async function recordLocalWorkspaceOutputs(
  rootDir: string,
  baselineMetadata: LocalArtifactMetadataSnapshot,
  appService: AppService,
  taskId: string,
  workspaceId?: string,
): Promise<string[]> {
  const recordedPaths: string[] = [];
  // 兼容测试替身或旧版服务实现；缺少索引接口时仍保留文件本身，不阻断 Agent。
  if (typeof appService.recordTaskArtifact !== 'function') return recordedPaths;

  let currentMetadata: LocalArtifactMetadataSnapshot;
  try {
    currentMetadata = await captureLocalArtifactMetadataSnapshot(rootDir);
  } catch (error) {
    console.warn('[DeepAgentBackend] 获取本地工作区执行后轻量快照失败:', error);
    return recordedPaths;
  }

  for (const [relativePath, currentMeta] of Object.entries(currentMetadata)) {
    if (!isAllowedArtifactFile(relativePath)) continue;

    const baselineMeta = baselineMetadata ? baselineMetadata[relativePath] : undefined;
    // 如果基线中存在且修改时间和文件大小均一致，说明本轮未发生改动
    if (baselineMeta && baselineMeta.mtimeMs === currentMeta.mtimeMs && baselineMeta.size === currentMeta.size) {
      continue;
    }

    const targetPath = resolveWorkspaceArtifactPath(rootDir, relativePath);
    if (!targetPath || !existsSync(targetPath)) continue;
    try {
      await appService.recordTaskArtifact(taskId, targetPath, workspaceId);
      recordedPaths.push(targetPath);
    } catch (error) {
      // 文件已经落盘；索引失败不应覆盖本轮 Agent 的执行结果。
      console.warn('[DeepAgentBackend] 登记本地工作区成果失败:', { targetPath, error });
    }
  }
  return recordedPaths;
}

/**
 * 提取沙盒内可回传的产物，统一完成路径与二进制内容规范化。
 */
async function collectSandboxArtifactFiles(backend: SandboxArtifactBackend): Promise<SandboxArtifactFile[]> {
  const downloaded = await backend.downloadWorkspaceFiles();
  return downloaded.flatMap(item => {
    if (item.error || item.content === null || item.content === undefined) return [];

    // downloadWorkspaceFiles 返回 Docker 真实路径；仅接受工作目录内的文件，避免越界写回宿主机。
    const containerPath = path.posix.normalize(item.path.replace(/\\/g, '/'));
    const workspaceRoot = backend.getContainerWorkspaceRoot?.() ?? DOCKER_SANDBOX_WORKDIR;
    const relativePath = path.posix.relative(workspaceRoot, containerPath);
    if (!relativePath || relativePath.startsWith('../') || path.posix.isAbsolute(relativePath)) return [];

    const virtualPath = `/${relativePath}`;
    if (virtualPath.startsWith('/.system-skill-cache')) return [];
    if (!relativePath || !isAllowedArtifactFile(relativePath)) return [];

    const content = typeof item.content === 'string'
      ? new TextEncoder().encode(item.content)
      : item.content;
    return [{ containerPath, virtualPath, relativePath, content }];
  });
}

/** 将沙箱相对路径安全映射为物理工作区路径。 */
function resolveWorkspaceArtifactPath(rootDir: string, relativePath: string): string | null {
  const resolvedRootDir = path.resolve(rootDir);
  const destPath = path.resolve(resolvedRootDir, relativePath);
  const destinationRelativePath = path.relative(resolvedRootDir, destPath);
  if (
    destinationRelativePath === '..'
    || destinationRelativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(destinationRelativePath)
  ) {
    return null;
  }
  return destPath;
}

/** 读取 Agent 显式提交的改名/删除清单；缺失或无效时仅回传新增、修改成果。 */
async function readSandboxFileChanges(backend: SandboxArtifactBackend): Promise<FileChange[]> {
  if (!backend.downloadFiles) return [];
  try {
    const [manifest] = await backend.downloadFiles([SANDBOX_FILE_CHANGE_MANIFEST]);
    if (!manifest || manifest.error || !manifest.content) return [];
    const raw = Buffer.from(manifest.content).toString('utf8');
    const parsed = JSON.parse(raw) as { changes?: unknown };
    if (!Array.isArray(parsed.changes)) return [];

    return parsed.changes.flatMap((candidate): FileChange[] => {
      if (!candidate || typeof candidate !== 'object') return [];
      const change = candidate as Partial<FileChange>;
      const type = change.type;
      if ((type !== 'rename' && type !== 'delete') || typeof change.targetPath !== 'string') return [];
      if (type === 'rename' && typeof change.sourcePath !== 'string') return [];
      const paths = [change.targetPath, ...(change.sourcePath ? [change.sourcePath] : [])];
      if (paths.some(filePath => !isAllowedArtifactFile(filePath) || filePath.startsWith('/') || filePath.split('/').includes('..'))) {
        return [];
      }
      if (type === 'rename' && change.sourcePath === change.targetPath) return [];
      return [{
        type,
        ...(change.sourcePath ? { sourcePath: change.sourcePath } : {}),
        targetPath: change.targetPath,
        ...(typeof change.baselineHash === 'string' ? { baselineHash: change.baselineHash } : {}),
      }];
    });
  } catch (error) {
    console.warn('[DeepAgentBackend] 读取成果变更清单失败，本轮不会同步删除:', error);
    return [];
  }
}

/** 根据本轮快照与 Agent 显式清单生成同步计划；容器文件消失不会自行删除宿主机文件。 */
function buildArtifactChangeManifest(
  baselineFiles: WorkspaceFileSnapshot,
  sandboxFiles: SandboxArtifactFile[],
  explicitChanges: FileChange[],
): FileChange[] {
  const explicitRenames = new Map(
    explicitChanges
      .filter(change => change.type === 'rename' && change.sourcePath)
      .map(change => [change.targetPath, change]),
  );
  const changes: FileChange[] = [];

  for (const artifact of sandboxFiles) {
    const baselineContent = baselineFiles[artifact.virtualPath];
    if (baselineContent && fileContentEquals(baselineContent, artifact.content)) continue;

    const explicitRename = explicitRenames.get(artifact.relativePath);
    if (explicitRename) {
      const sourceVirtualPath = `/${explicitRename.sourcePath}`;
      const sourceBaseline = baselineFiles[sourceVirtualPath];
      if (sourceBaseline) {
        changes.push({
          type: 'rename',
          sourcePath: explicitRename.sourcePath,
          targetPath: artifact.relativePath,
          baselineHash: hashFileContent(sourceBaseline),
        });
        continue;
      }
    }

    if (baselineContent) {
      changes.push({
        type: 'modify',
        targetPath: artifact.relativePath,
        baselineHash: hashFileContent(baselineContent),
      });
      continue;
    }

    changes.push({ type: 'create', targetPath: artifact.relativePath });
  }
  for (const change of explicitChanges) {
    if (change.type !== 'delete') continue;
    if (sandboxFiles.some(artifact => artifact.relativePath === change.targetPath)) continue;
    const baselineContent = baselineFiles[`/${change.targetPath}`];
    if (!baselineContent) continue;
    changes.push({
      type: 'delete',
      targetPath: change.targetPath,
      baselineHash: hashFileContent(baselineContent),
    });
  }
  return changes;
}

/**
 * 在 Agent 开始前记录容器真实的产物状态，避免共享/复用容器时误用主机快照作为差异基线。
 * 快照失败时回退到主机初始文件，不能阻断本轮 Agent 执行。
 */
export async function captureSandboxArtifactSnapshot(
  backend: SandboxArtifactBackend,
  fallbackFiles: WorkspaceFileSnapshot,
): Promise<WorkspaceFileSnapshot> {
  try {
    const snapshot: WorkspaceFileSnapshot = {};
    for (const { virtualPath, content } of await collectSandboxArtifactFiles(backend)) {
      snapshot[virtualPath] = content;
    }
    return snapshot;
  } catch (error) {
    console.warn('[DeepAgentBackend] 获取沙盒执行前产物快照失败，改用主机工作区快照:', error);
    return fallbackFiles;
  }
}

/**
 * 将全局 Skill 直接镜像到远程沙盒，避免默认权限模式在物理工作区创建技能缓存。
 *
 * @param backend 当前运行独立的本地 Docker 沙箱后端
 * @param sourceSkillDir 全局 Skill 源目录
 * @param skillId Skill 标识
 * @returns 沙盒内 Skill 目录路径；同步失败时返回 null
 */
async function mirrorSkillIntoRemoteSandboxBackend(
  backend: DockerSandboxBackendInstance,
  sourceSkillDir: string,
  skillId: string,
): Promise<string | null> {
  const virtualSkillDir = `/${SYSTEM_SKILL_CACHE_DIRNAME}/${skillId}`;
  const filesToUpload: Array<[string, Uint8Array]> = [];

  try {
    async function walk(dir: string) {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile()) {
          const relativePath = path.relative(sourceSkillDir, fullPath).replace(/\\/g, '/');
          const content = await readFile(fullPath);
          filesToUpload.push([`${virtualSkillDir}/${relativePath}`, new Uint8Array(content)]);
        }
      }
    }

    await walk(sourceSkillDir);
    if (filesToUpload.length === 0) {
      return null;
    }

    const uploadResults = await backend.uploadFiles(filesToUpload);
    if (uploadResults.some(item => item.error)) {
      return null;
    }
    console.debug('[DeepAgentBackend] 同步全局 Skill 到本地 Docker 沙箱成功:', filesToUpload.length);
    return virtualSkillDir;
  } catch (error) {
    console.debug('[DeepAgentBackend] 同步全局 Skill 到本地 Docker 沙箱失败:', error);
    return null;
  }
}

/**
 * 将本地 Docker 沙箱运行完成后的新增、修改及删除产物同步到物理工作区
 * 
 * @param backend 远程 Docker 沙盒后端
 * @param rootDir 工作区物理根目录
 * @param baselineFiles 本轮容器执行前的产物内容字典
 * @param appService 应用服务实例（可选，用于关联任务产物）
 * @param taskId 任务 ID（可选，用于关联任务产物）
 * @param workspaceId 工作区 ID（可选，用于避免向已删除工作区回写）
 */
export async function exportSandboxOutputsToWorkspace(
  backend: SandboxArtifactBackend,
  rootDir: string,
  baselineFiles: WorkspaceFileSnapshot,
  appService?: AppService,
  taskId?: string,
  workspaceId?: string,
): Promise<SandboxOutputSyncResult> {
  const result: SandboxOutputSyncResult = { exportedPaths: [], conflicts: [] };
  // 工作区已开始删除时，不允许运行结束后的产物重新写回。
  if (workspaceId && appService && !appService.isWorkspaceActive(workspaceId)) {
    return result;
  }
  try {
    const sandboxFiles = await collectSandboxArtifactFiles(backend);
    const explicitChanges = await readSandboxFileChanges(backend);
    const changes = buildArtifactChangeManifest(baselineFiles, sandboxFiles, explicitChanges);
    for (const change of changes) {
      if (workspaceId && appService && !appService.isWorkspaceActive(workspaceId)) return result;
      const artifact = sandboxFiles.find(item => item.relativePath === change.targetPath);
      const targetPath = resolveWorkspaceArtifactPath(rootDir, change.targetPath);
      const sourcePath = change.sourcePath
        ? resolveWorkspaceArtifactPath(rootDir, change.sourcePath)
        : undefined;
      if ((change.type !== 'delete' && !artifact) || !targetPath || (change.sourcePath && !sourcePath)) {
        console.warn('[DeepAgentBackend] 忽略无效的成果变更清单项:', change);
        continue;
      }

      await withWorkspacePathLocks([targetPath, ...(sourcePath ? [sourcePath] : [])], async () => {
        const hostTargetContent = await readFileIfExists(targetPath);
        const hostSourceContent = sourcePath ? await readFileIfExists(sourcePath) : undefined;
        const baselineMatchesSource = !change.baselineHash
          || (hostSourceContent !== undefined && hashFileContent(hostSourceContent) === change.baselineHash);
        const baselineMatchesTarget = !change.baselineHash
          || (hostTargetContent !== undefined && hashFileContent(hostTargetContent) === change.baselineHash);

        if (change.type === 'delete') {
          if (!baselineMatchesTarget) {
            result.conflicts.push(targetPath);
            console.warn('[DeepAgentBackend] 待删除的宿主机文件已变化，拒绝删除:', targetPath);
            return;
          }
          try {
            if (hostTargetContent) await unlink(targetPath);
            if (appService && taskId && (!workspaceId || appService.isWorkspaceActive(workspaceId))) {
              await appService.removeTaskArtifact(taskId, targetPath);
            }
          } catch (error) {
            console.warn('[DeepAgentBackend] 按显式清单删除成果失败:', { change, targetPath, error });
          }
          return;
        }

        const artifactContent = artifact!.content;

        if (change.type === 'modify' && !baselineMatchesTarget) {
          result.conflicts.push(targetPath);
          console.warn('[DeepAgentBackend] 宿主机文件已被其它操作修改，拒绝覆盖:', targetPath);
          return;
        }
        if (change.type === 'create' && hostTargetContent && !fileContentEquals(hostTargetContent, artifactContent)) {
          result.conflicts.push(targetPath);
          console.warn('[DeepAgentBackend] 新建成果的目标路径已存在且内容不同，拒绝覆盖:', targetPath);
          return;
        }
        if (change.type === 'rename') {
          if (!baselineMatchesSource) {
            result.conflicts.push(sourcePath!);
            console.warn('[DeepAgentBackend] 改名前的宿主机文件已变化，拒绝删除:', sourcePath);
            return;
          }
          if (hostTargetContent && !fileContentEquals(hostTargetContent, artifactContent)) {
            result.conflicts.push(targetPath);
            console.warn('[DeepAgentBackend] 改名目标已被其它操作占用，拒绝覆盖:', targetPath);
            return;
          }
        }

        try {
          if (!hostTargetContent || !fileContentEquals(hostTargetContent, artifactContent)) {
            await writeFileAtomically(targetPath, artifactContent);
          }
          // 仅来自显式 rename 变更清单的源文件允许删除；成功写入新文件后才执行。
          if (change.type === 'rename' && sourcePath && sourcePath !== targetPath) {
            await unlink(sourcePath);
          }
        } catch (error) {
          console.warn('[DeepAgentBackend] 写入 Docker 成果失败，未执行关联删除:', { change, targetPath, error });
          return;
        }

        result.exportedPaths.push(targetPath);
        try {
          if (appService && taskId && (!workspaceId || appService.isWorkspaceActive(workspaceId))) {
            await appService.recordTaskArtifact(taskId, targetPath);
            if (change.type === 'rename' && sourcePath) {
              await appService.removeTaskArtifact(taskId, sourcePath);
            }
          }
        } catch (error) {
          // 文件已原子写入；任务产物索引失败仅记录日志，不回滚用户成果。
          console.warn('[DeepAgentBackend] 更新任务成果索引失败:', { targetPath, error });
        }
      });
    }
  } catch (error) {
    console.warn('[DeepAgentBackend] 导出本地 Docker 沙箱输出物到工作区失败:', error);
  }
  return result;
}

/** 应用全局配置/数据目录名称 */
const STCLAW_DIRNAME = CONFIG_DIR_NAME;
/** 系统技能缓存目录名称 */
const SYSTEM_SKILL_CACHE_DIRNAME = '.system-skill-cache';
/** 全局技能存储子目录名称 */
const GLOBAL_SKILLS_DIRNAME = 'skills';

/**
 * 获取系统用户全局技能存储根目录
 * 优先使用 ~/.stclaw/cache/skills，若不存在则回退兼容 ~/.stclaw/skills
 */
function getGlobalSkillsRoot() {
  const cacheSkillsRoot = path.join(os.homedir(), STCLAW_DIRNAME, 'cache', GLOBAL_SKILLS_DIRNAME);
  if (existsSync(cacheSkillsRoot)) {
    return cacheSkillsRoot;
  }
  return path.join(os.homedir(), STCLAW_DIRNAME, GLOBAL_SKILLS_DIRNAME);
}

/**
 * 清理工作区内遗留的历史技能缓存目录（.system-skill-cache），净化用户工作区并释放磁盘空间
 * 
 * @param rootDir 工作区物理根路径
 */
async function cleanupLegacyWorkspaceSkillCache(rootDir: string): Promise<void> {
  try {
    const legacyDir = path.join(rootDir, SYSTEM_SKILL_CACHE_DIRNAME);
    if (existsSync(legacyDir)) {
      await rm(legacyDir, { recursive: true, force: true });
      console.debug('[DeepAgentSkills] 已成功清理工作区历史遗留技能缓存目录:', legacyDir);
    }
  } catch (error) {
    console.debug('[DeepAgentSkills] 清理工作区历史技能缓存失败 (非致命):', error);
  }
}

/**
 * 为 LocalShellBackend 安装技能虚拟路径就地拦截器
 * 
 * 将所有针对 `/.system-skill-cache/` 的读取、列举、搜索操作就地重定向至宿主机全局技能目录，
 * 避免在用户工作区内物理生成缓存文件，彻底净化用户工作区并节省磁盘空间。
 * 
 * @param backend 本地 Shell 执行后端实例
 * @param globalSkillsRoot 全局技能存储根路径
 * @returns 还原拦截的卸载函数
 */
function installWorkspaceSkillVirtualPathGuard(
  backend: LocalShellBackend,
  globalSkillsRoot: string,
): () => void {
  const skillsBackend = new FilesystemBackend({
    rootDir: globalSkillsRoot,
    virtualMode: true,
  });

  const skillCachePrefix = `/${SYSTEM_SKILL_CACHE_DIRNAME}/`;
  const skillCacheExact = `/${SYSTEM_SKILL_CACHE_DIRNAME}`;
  const normalizedGlobalRoot = globalSkillsRoot.replace(/\\/g, '/');

  // 1. 拦截 read 方法
  const originalRead = backend.read.bind(backend);
  backend.read = async (filePath: string, offset?: number, limit?: number) => {
    if (filePath.startsWith(skillCachePrefix)) {
      const subPath = filePath.slice(skillCachePrefix.length - 1);
      return skillsBackend.read(subPath, offset, limit);
    }
    return originalRead(filePath, offset, limit);
  };

  // 2. 拦截 readRaw 方法
  const originalReadRaw = backend.readRaw.bind(backend);
  backend.readRaw = async (filePath: string) => {
    if (filePath.startsWith(skillCachePrefix)) {
      const subPath = filePath.slice(skillCachePrefix.length - 1);
      return skillsBackend.readRaw(subPath);
    }
    return originalReadRaw(filePath);
  };

  // 3. 拦截 ls 方法
  const originalLs = backend.ls.bind(backend);
  backend.ls = async (dirPath: string) => {
    const normalizedDir = dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
    if (normalizedDir.startsWith(skillCachePrefix) || dirPath === skillCacheExact) {
      const subPath = dirPath === skillCacheExact || normalizedDir === skillCachePrefix
        ? '/'
        : normalizedDir.slice(skillCachePrefix.length - 1);
      const result = await skillsBackend.ls(subPath);
      if (result.files) {
        return {
          files: result.files.map(file => ({
            ...file,
            path: `${skillCacheExact}${file.path.startsWith('/') ? file.path : `/${file.path}`}`,
          })),
        };
      }
      return result;
    }
    return originalLs(dirPath);
  };

  // 4. 拦截 glob 方法
  const originalGlob = backend.glob.bind(backend);
  backend.glob = async (pattern: string, searchPath: string = '/') => {
    const normalizedSearch = searchPath.endsWith('/') ? searchPath : `${searchPath}/`;
    if (normalizedSearch.startsWith(skillCachePrefix) || searchPath === skillCacheExact) {
      const subSearch = searchPath === skillCacheExact || normalizedSearch === skillCachePrefix
        ? '/'
        : normalizedSearch.slice(skillCachePrefix.length - 1);
      const result = await skillsBackend.glob(pattern, subSearch);
      if (result.files) {
        return {
          files: result.files.map(file => ({
            ...file,
            path: `${skillCacheExact}${file.path.startsWith('/') ? file.path : `/${file.path}`}`,
          })),
        };
      }
      return result;
    }
    return originalGlob(pattern, searchPath);
  };

  // 5. 拦截 grep 方法
  const originalGrep = backend.grep.bind(backend);
  backend.grep = async (pattern: string, searchPath: string = '/') => {
    const normalizedSearch = searchPath.endsWith('/') ? searchPath : `${searchPath}/`;
    if (normalizedSearch.startsWith(skillCachePrefix) || searchPath === skillCacheExact) {
      const subSearch = searchPath === skillCacheExact || normalizedSearch === skillCachePrefix
        ? '/'
        : normalizedSearch.slice(skillCachePrefix.length - 1);
      const result = await skillsBackend.grep(pattern, subSearch);
      if (result.matches) {
        return {
          matches: result.matches.map(match => ({
            ...match,
            path: `${skillCacheExact}${match.path.startsWith('/') ? match.path : `/${match.path}`}`,
          })),
        };
      }
      return result;
    }
    return originalGrep(pattern, searchPath);
  };

  // 6. 拦截 execute 方法（自动将 Shell 命令中的虚拟技能路径替换为宿主机物理绝对路径）
  const originalExecute = backend.execute.bind(backend);
  backend.execute = async (command: string) => {
    let normalizedCommand = command;
    if (normalizedCommand.includes(skillCachePrefix) || normalizedCommand.includes(skillCacheExact)) {
      normalizedCommand = normalizedCommand
        .split(skillCachePrefix)
        .join(`${normalizedGlobalRoot}/`)
        .split(skillCacheExact)
        .join(normalizedGlobalRoot);
    }
    return originalExecute(normalizedCommand);
  };

  return () => {
    backend.read = originalRead;
    backend.readRaw = originalReadRaw;
    backend.ls = originalLs;
    backend.glob = originalGlob;
    backend.grep = originalGrep;
    backend.execute = originalExecute;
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
 * 将全局技能镜像同步到后端工作区根目录下的 `.system-skill-cache` 目录中
 * 
 * @param backendRootDir 后端运行根目录
 * @param sourceSkillDir 技能源目录绝对路径
 * @param skillId 技能 ID
 * @returns 缓存目录物理路径，同步失败时返回 null
 */
async function mirrorSkillIntoBackend(backendRootDir: string, sourceSkillDir: string, skillId: string): Promise<string | null> {
  const cacheRoot = path.join(backendRootDir, SYSTEM_SKILL_CACHE_DIRNAME);
  const cacheDir = path.join(cacheRoot, skillId);

  try {
    const sourceStat = await stat(sourceSkillDir);
    if (!sourceStat.isDirectory()) return null;

    let needsCopy = true;
    try {
      const cacheStat = await stat(cacheDir);
      if (cacheStat.isDirectory()) {
        const sourceSkillFile = path.join(sourceSkillDir, 'SKILL.md');
        const cachedSkillFile = path.join(cacheDir, 'SKILL.md');
        const [sourceMeta, cachedMeta] = await Promise.all([
          stat(sourceSkillFile).catch(() => null),
          stat(cachedSkillFile).catch(() => null),
        ]);
        if (sourceMeta && cachedMeta && sourceMeta.mtimeMs <= cachedMeta.mtimeMs) {
          needsCopy = false;
        }
      }
    } catch {
      // 缓存目录不存在，需要执行复制
    }

    if (needsCopy) {
      await mkdir(cacheRoot, { recursive: true });
      await cp(sourceSkillDir, cacheDir, {
        recursive: true,
        // Skill 只需要说明、脚本和资产；不能把本地虚拟环境或依赖镜像进工作区缓存。
        filter: sourcePath => sourcePath === sourceSkillDir || !isRuntimeEnvironmentDirectory(path.basename(sourcePath)),
      });
    }

    return cacheDir;
  } catch (error) {
    console.debug('[DeepAgentSkills] mirror failed', {
      skillId,
      source: sourceSkillDir,
      backendRootDir,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 从未知返回结果中提取规范化的模型消息列表
 * 
 * @param result 原始执行结果
 * @returns 解析出来的模型消息数组
 */
function extractMessages(result: unknown): ModelMessage[] {
  if (!result || typeof result !== 'object') {
    return [];
  }

  if ('messages' in result && Array.isArray(result.messages)) {
    return result.messages.flatMap(message => extractMessage(message));
  }

  return extractMessage(result);
}

/**
 * 从单个消息数据结构中解析规范化的模型消息
 * 
 * @param message 原始消息节点
 * @returns 提取的 ModelMessage 数组
 */
function extractMessage(message: unknown): ModelMessage[] {
  if (!message || typeof message !== 'object') {
    return [];
  }

  const directRole = (message as { role?: unknown }).role;
  const role = typeof directRole === 'string' ? normalizeRole(directRole) : null;
  const content = normalizeMessageContent((message as { content?: unknown }).content);
  if (!role || content === null) {
    return [];
  }

  return [{ role, content }];
}

/**
 * 从流式分块消息中读取文本增量
 * 
 * @param message 消息分块对象
 * @returns 文本内容字符串
 */
function readChunkText(message: unknown): string {
  if (!message || typeof message !== 'object') {
    return '';
  }

  const directText = (message as { text?: unknown }).text;
  if (typeof directText === 'string') {
    return directText;
  }

  const content = normalizeMessageContent((message as { content?: unknown }).content);
  return content ?? '';
}

/**
 * 从流式消息中提取工具调用参数，兼容分块与完整工具调用格式。
 * 
 * @param message 消息分块对象
 * @returns 工具调用分块数组
 */
function readToolCallChunks(message: unknown): Array<{ id?: string; name?: string; args?: string; index?: number }> {
  if (!message || typeof message !== 'object') {
    return [];
  }

  const chunks = (message as { tool_call_chunks?: unknown }).tool_call_chunks;
  if (Array.isArray(chunks) && chunks.length > 0) {
    return chunks.map(chunk => {
      if (!chunk || typeof chunk !== 'object') {
        return {};
      }
      return {
        id: typeof (chunk as { id?: unknown }).id === 'string' ? (chunk as { id?: string }).id : undefined,
        name: typeof (chunk as { name?: unknown }).name === 'string' ? (chunk as { name?: string }).name : undefined,
        args: typeof (chunk as { args?: unknown }).args === 'string' ? (chunk as { args?: string }).args : undefined,
        // 同一条模型消息中的并行工具调用依赖 index 区分，不能只按 source 关联。
        index: typeof (chunk as { index?: unknown }).index === 'number' ? (chunk as { index?: number }).index : undefined,
      };
    });
  }

  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(toolCalls)) {
    return [];
  }

  return toolCalls.map((toolCall, index) => {
    if (!toolCall || typeof toolCall !== 'object') {
      return {};
    }

    const call = toolCall as {
      id?: unknown;
      name?: unknown;
      args?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const rawArgs = call.args ?? call.function?.arguments;
    let args: string | undefined;
    if (typeof rawArgs === 'string') {
      args = rawArgs;
    } else if (rawArgs !== undefined) {
      try {
        args = JSON.stringify(rawArgs);
      } catch {
        args = undefined;
      }
    }

    return {
      id: typeof call.id === 'string' ? call.id : undefined,
      name: typeof call.name === 'string'
        ? call.name
        : typeof call.function?.name === 'string'
          ? call.function.name
          : undefined,
      args,
      index,
    };
  });
}

/**
 * 判断消息是否为工具执行结果类型（tool result）
 *
 * @param message 消息对象
 * @returns 是否为工具结果消息
 */
function isToolResultMessage(message: unknown): message is { name?: string; text?: string; content?: unknown; tool_call_id?: string } {
  if (!message || typeof message !== 'object') {
    return false;
  }

  const type = (message as { type?: unknown }).type;
  return type === 'tool';
}

/**
 * 从命名空间路径数组中提取来源标识（子 Agent 类型或主流程 'main'）
 * 
 * @param namespace 命名空间数组
 * @param toolCallSubagentMap 工具调用 ID 到子 Agent 类型的映射字典
 * @returns 来源标识名称
 */
function readNamespaceSource(
  namespace: string[],
  toolCallSubagentMap?: Map<string, { subagentType: string; description?: string }>
): string {
  if (!namespace || !Array.isArray(namespace) || namespace.length === 0) {
    return 'main';
  }

  // 官方 namespace 使用 tools:<toolCallId> 标识子 Agent，名称需由 task 调用参数映射。
  for (const seg of namespace) {
    const str = String(seg).trim();
    if (!str.startsWith('tools:')) continue;
    const toolCallId = str.slice('tools:'.length).trim();
    const mapped = toolCallSubagentMap?.get(toolCallId);
    if (mapped) {
      return mapped.subagentType;
    }
    return `tool-call:${toolCallId}`;
  }
  return 'main';
}

/**
 * 从更新事件数据中提取发生的节点名称列表
 * 
 * @param data 节点更新事件载荷
 * @returns 节点名称列表
 */
function readUpdateNodeNames(data: unknown): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return [];
  }
  return Object.keys(data as Record<string, unknown>);
}

/**
 * 提取消息对象的 ID 标识
 * 
 * @param message 消息对象
 * @returns 消息 ID 或 undefined
 */
function readMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') {
    return undefined;
  }

  const id = (message as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : undefined;
}

/** 判断消息是否属于 Plan 方案确认类型 */
export function isPlanApprovalMessage(message?: { content?: string; metadata?: Record<string, unknown> } | null): boolean {
  if (!message) return false;
  if (message.metadata?.eventType === 'plan_approved') return true;
  const text = (message.content ?? '').trim();
  return /^我已确认(?:以下)?执行方案/i.test(text);
}

/** 判断内容是否明确表示属于纯文本创作或无需写入落盘文件 */
export function isExplicitPlainTextOrNoFileRequest(content: string): boolean {
  return /(?:纯文本|纯文字|无需|不需|不用|不要|未要求).{0,15}(?:调用文件|创建文件|生成文件|保存文件|写入文件|存文件|存为文件|落盘)|(?:默认直接在对话中输出|在聊天中直接展示|无需调用文件|未要求存文件)/i.test(content);
}

/**
 * 判断用户或当前任务是否明确要求把本轮结果写入真实文件。
 * 针对 Plan 模式方案确认、否定句、纯文本免文件说明进行了针对性校准，避免误伤纯文本创作。
 */
export function requiresFileWrite(
  content: string | undefined,
  options?: {
    messages?: Array<{ role: string; content?: string; metadata?: Record<string, unknown> }>;
  },
): boolean {
  if (!content) return false;

  // 1. 若当前为 Plan 方案确认消息（以模板开头或带有 plan_approved 元数据）
  if (isPlanApprovalMessage({ content, metadata: options?.messages?.[options.messages.length - 1]?.metadata })) {
    // 方案本身若明确说明是纯文本任务或无需生成文件，则直接不要求写文件
    if (isExplicitPlainTextOrNoFileRequest(content)) {
      return false;
    }

    // 回溯寻找方案确认之前的真实用户原始意图，优先以用户的原始诉求为准
    const userMessages = (options?.messages ?? []).filter(m => m.role === 'user');
    const priorUserMessage = [...userMessages]
      .reverse()
      .find(m => !isPlanApprovalMessage(m));

    if (priorUserMessage?.content) {
      return requiresFileWrite(priorUserMessage.content);
    }
  }

  // 2. 检查文本中是否已明确说明纯文本或无需文件写入
  if (isExplicitPlainTextOrNoFileRequest(content)) {
    return false;
  }

  // 3. 过滤掉提示中的假设条件句，如“如需保存为文件”、“若您想保存为 .md”等，避免误当成命令
  const cleanedContent = content
    .replace(/(?:如需|若需|如您要求|若您想|若想|可以|可先).{0,20}(?:保存|存为|生成|导出).{0,10}(?:文件|文档|\.md|\.txt)/gi, '')
    .replace(/(?:未要求|无需|不用|不需|不要).{0,15}(?:存文件|保存文件|生成文件|写入文件|创建文件)/gi, '');

  // 4. 精确检测正向文件生成诉求：
  // 4.1 检测包含明确交付物扩展名的目标路径（如 deliverables/summary.docx、report.md 等）
  const fileWithExtensionPattern = /(?:保存|输出|生成|创建|写入|导出|落盘|存至|另存|写一个|编辑|修改).{0,30}?[a-zA-Z0-9_\u4e00-\u9fa5\-\.\/\\\\]+\.(?:md|markdown|docx?|xlsx?|pptx?|pdf|txt|csv)\b/i;
  // 4.2 检测包含文件/文档/表格/报表等实体词的正向操作
  const fileEntityPattern = /(?:保存|输出|生成|创建|写入|导出|落盘|存至|另存)\s*(?:至|到|成|为)?\s*.{0,15}?(?:文件|文档|表格|报表|幻灯片|演示文稿|代码文件|\.?(?:md|markdown|docx?|xlsx?|pptx?|pdf|txt|csv)\b)/i;

  return fileWithExtensionPattern.test(cleanedContent) || fileEntityPattern.test(cleanedContent);
}

/** 判断当前请求是否要求通过已选择的视频技能真正发起生成任务。 */
export function requiresVideoGeneration(content: string | undefined, skillIds: string[]): boolean {
  if (!content || !skillIds.some(skillId => /(?:video|jimeng|kling|seedance)/i.test(skillId))) {
    return false;
  }
  return /(?:生成|制作|创建|produce|generate|create).{0,24}(?:视频|video)|(?:视频|video).{0,24}(?:生成|制作|创建|produce|generate|create)/i.test(content);
}

/** 识别视频平台返回的任务 ID、成品 URL 或专用视频工具成功结果。 */
export function isSuccessfulVideoGenerationResult(toolName: string, content: string): boolean {
  const normalizedToolName = toolName.toLowerCase();
  const normalizedContent = content.trim();
  if (
    !normalizedContent ||
    /^error:/i.test(normalizedContent) ||
    /(?:command failed with exit code|http\s+[45]\d\d)/i.test(normalizedContent)
  ) {
    return false;
  }
  if (/(?:video|jimeng|kling|seedance).*(?:generate|create)|(?:generate|create).*(?:video|jimeng|kling|seedance)/i.test(normalizedToolName)) {
    return true;
  }
  if (!/(?:execute|command|shell|bash|powershell|cmd)/i.test(normalizedToolName)) {
    return false;
  }
  return /(?:\bcgt-[a-z0-9-]+\b|https?:\/\/\S+\.(?:mp4|webm|mov)(?:\?\S*)?|["']?(?:video(?:[_ -]?url)|videoUrl)["']?\s*[:=]\s*["']?https?:\/\/\S+|["']?(?:task(?:[_ -]?id)|taskId|job(?:[_ -]?id)|jobId|request(?:[_ -]?id)|requestId|operation(?:[_ -]?id)|operationId)["']?\s*(?::|=|\s)\s*["']?[a-z0-9][a-z0-9._:-]{3,})/i.test(normalizedContent);
}

/**
 * 将技能返回的配置问题转换为面向用户的提示。
 * 不能依赖某个具体技能，避免配置缺失后 Agent 继续无意义地等待或重试。
 */
export function describeSkillConfigurationIssue(content: string): string | null {
  const normalizedContent = content.trim();
  if (!normalizedContent) return null;

  if (/(?:skill|SKILL\.md).{0,160}(?:does not follow|invalid|specification|格式(?:不正确|无效)|不符合规范)/is.test(normalizedContent)) {
    return '检测到所选技能的 SKILL.md 配置无效，无法继续执行。请修复该技能的 frontmatter 与 Agent Skills 规范后重新发起任务。';
  }

  const configurationMissing = /(?:\b[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CONFIG)\s*=\s*(?:NOT_SET|UNSET|MISSING|EMPTY)\b|(?:api[ _-]?key|access[ _-]?token|credential|credentials|environment variable|环境变量|配置项).{0,80}(?:not set|not configured|missing|unset|未设置|未配置|缺失|为空))/is.test(normalizedContent);
  if (!configurationMissing) return null;

  const configurationNames = Array.from(new Set(
    Array.from(normalizedContent.matchAll(/\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD|CONFIG))\b/g), match => match[1]),
  )).slice(0, 3);
  const configurationLabel = configurationNames.length > 0
    ? `：${configurationNames.join('、')}`
    : '';
  return `检测到技能缺少必要配置${configurationLabel}。请按该技能 SKILL.md 的说明补充环境变量或凭证后，再重新发起任务。`;
}

/** 仅将实际文件写入工具视为完成文件输出请求的有效操作。 */
function isFileWriteTool(toolName: string): boolean {
  return toolName === 'write_file' || toolName === 'edit_file';
}

/** DeepAgents 文件工具成功返回的稳定文本格式。 */
function isSuccessfulFileWriteResult(content: string): boolean {
  return /^Successfully (?:wrote|replaced)\b/i.test(content.trim());
}

/**
 * 判断抛出的错误是否属于等待人工确认挂起（AgentApprovalPendingError）
 * 
 * @param error 捕获到的错误实例或数据
 * @returns 是否属于等待审批错误
 */
function isApprovalPendingError(error: unknown): boolean {
  if (error instanceof AgentApprovalPendingError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/Tool paused for confirmation/i.test(message) || /AgentApprovalPendingError/i.test(message)) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause ? isApprovalPendingError(cause) : false;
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
    // 仅在 Craft 执行模式下要求物理文件与视频落盘交付；Plan（规划）与 Ask（问答）模式严格免除物理交付校验
    const isExecutionCraftMode = context.task.mode === 'craft';
    const fileWriteRequired = isExecutionCraftMode && requiresFileWrite(latestUserMessage?.content, {
      messages: taskContext?.messages,
    });
    const videoGenerationRequired = isExecutionCraftMode && requiresVideoGeneration(latestUserMessage?.content, context.task.skillIds);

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
        '6. 发生改名或删除时，成功执行 mv/rm 后必须写入 /.stclaw-file-changes.json，格式为 {"changes":[{"type":"rename","sourcePath":"初稿.docx","targetPath":"终稿.docx"}]} 或 {"changes":[{"type":"delete","targetPath":"旧文件.docx"}]}；未提交该清单时应用不会删除宿主机文件。',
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
        context.task.skillIds,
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
        '4. 用户在后续对话中明确提供凭证值时，先单独执行 `stclaw-set-env 变量名 凭证值` 保存；该命令无输出，禁止读取、回显或写入凭证文件。保存后再执行技能命令。',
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
      const baseMessages = (taskContext?.messages ?? []).map(message => {
        const isUser = message.role === 'user'
        const images = Array.isArray(message.metadata?.images) ? (message.metadata.images as string[]) : []
        const attachments = Array.isArray(message.metadata?.attachments)
          ? (message.metadata.attachments as Array<{ name?: string; mimeType?: string; agentPath?: string }>)
          : []
        const attachmentText = attachments.length > 0
          ? [
              '用户上传的附件（可通过文件工具读取）：',
              ...attachments.map(attachment => `- ${attachment.name || '未命名文件'}${attachment.mimeType ? ` (${attachment.mimeType})` : ''}: ${attachment.agentPath || '路径不可用'}`),
            ].join('\n')
          : ''

        // 当用户消息包含图片时，转为多模态 Content Block 格式
        if (isUser && images.length > 0) {
          const imageBlocks = images.map(url => ({
            type: 'image_url',
            image_url: { url },
          }))
          return {
            role: 'user',
            content: [
              { type: 'text', text: [message.content || '请分析以下发送的图片。', attachmentText].filter(Boolean).join('\n\n') },
              ...imageBlocks,
            ],
          }
        }

        return {
          role: message.role === 'tool' ? 'user' : message.role,
          content: message.role === 'tool'
            ? `Tool result:\n${message.content}`
            : [message.content, attachmentText].filter(Boolean).join('\n\n'),
        }
      })

      // 临时映射与状态存储变量
      const rawAccumulatedMessagesMap = new Map<string, string>();
      const accumulatedMessagesMap = new Map<string, string>();
      // 保留每个流式段的来源，以便运行结束后把已展示内容转为历史消息。
      const streamedMessageMetadataById = new Map<string, {
        namespace: string;
        subagentName?: string;
        createdAt: string;
      }>();
      const toolCallArgsMap = new Map<string, string>();
      const toolCallNameMap = new Map<string, string>();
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

                  // 触发工具调用运行时事件
                  await this.appService.appendRuntimeEvent(context.run.id, 'tool_called', {
                    toolName,
                    arguments: isSandbox && isDockerSandboxBackend(backend)
                      ? normalizeSandboxToolArguments(parsedArgs, backend)
                      : parsedArgs,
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
              await this.appService.appendRuntimeEvent(context.run.id, 'tool_result', {
                toolName,
                result: { text: content },
                summary: content,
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

            // 7.3 处理助手流式文本 Token 输出
            const tokenText = readChunkText(message);
            if (tokenText && !isToolResultMessage(message)) {
              const chunkMessageId = readMessageId(message);
              const streamSegment = streamSegmentBySource.get(source) ?? 0;
              const msgId = chunkMessageId
                ? `chunk-${chunkMessageId}`
                : `stream-${source}-${streamSegment}`;
              const nextRawText = `${rawAccumulatedMessagesMap.get(msgId) ?? ''}${tokenText}`;
              rawAccumulatedMessagesMap.set(msgId, nextRawText);
              const containerRoot = isSandbox && isDockerSandboxBackend(backend)
                ? backend.getContainerWorkspaceRoot()
                : undefined;
              // 无论沙箱还是本地工作区，均将输出中的虚拟路径及 deliverables/... 相对路径实时转换为宿主机真实绝对路径
              const nextText = normalizeSandboxOutputPaths(
                stripThinkingContent(nextRawText),
                backendRootDir,
                containerRoot,
              );
              accumulatedMessagesMap.set(msgId, nextText);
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
              // 实时更新 Agent 消息事件到 AppService
              await this.appService.upsertAgentMessageEvent(context.run.id, `msg-${msgId}`, nextText, {
                ...streamingPayloadPatch,
                namespace: source,
                subagentName: currentSubagentName,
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
            },
          };
        });

      const finalMetadata = {
        ...assistantMetadata,
        runtimeEngine: 'deepagents',
        final: true,
        ...(finalStreamMessageId ? { streamEventId: `msg-${finalStreamMessageId}` } : {}),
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
   * 将 STclaw 的 ToolDefinition 转换为 DeepAgent / LangChain 的 tool
   * 
   * @param toolDefinition STclaw 工具定义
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

    // 如果前端未选择任何技能，自动扫描系统全局技能目录 ~/.stclaw/skills 下所有包含 SKILL.md 的有效技能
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
        uniqueSkillIds = autoScannedSkillIds;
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
