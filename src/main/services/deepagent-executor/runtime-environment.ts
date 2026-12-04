/** 全局 Python/Node 运行时探测、依赖清单、环境变量与工作区环境守卫 */
import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { CommandExecutionBackend, CommandExecutionResult } from './types.js';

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
export function installWorkspaceRuntimeProvisioningGuard<TResult extends CommandExecutionResult>(
  backend: CommandExecutionBackend<TResult>,
): () => void {
  const originalExecute = backend.execute.bind(backend);
  backend.execute = async (command: string): Promise<TResult> => {
    const blockReason = getWorkspaceRuntimeProvisioningBlockReason(command);
    if (blockReason) {
      return {
        output: `[Anybuddy] ${blockReason}`,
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
