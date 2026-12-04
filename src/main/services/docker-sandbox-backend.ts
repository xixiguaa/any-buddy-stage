import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Writable } from 'node:stream';
import {
  BaseSandbox,
  type ExecuteResponse,
  type FileDownloadResponse,
  type FileOperationError,
  type FileUploadResponse,
} from 'deepagents/node';
import { readSandboxIni } from '../config/sandbox-ini-config.js';
import type { CommandExecutor, CommandResult, InputWriter } from './executors/command-executor.js';
import { LocalCommandExecutor } from './executors/local-command-executor.js';

const IGNORED_ARTIFACT_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'out',
  'dist',
  '.vite',
  '.tmp-tests',
  'userData',
  'brain',
  '.system-skill-cache',
  // DeepAgents 框架用于超长工具结果自动截断转存的内部临时目录，禁止作为产物同步或登记
  'large_tool_results',
]);

const IGNORED_ARTIFACT_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'pnpm-lock.yml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);

/** 不属于用户成果的运行时环境、依赖与解释器缓存目录。 */
const RUNTIME_ENVIRONMENT_DIRECTORIES = new Set([
  'python',
  'node_modules',
  'venv',
  '.venv',
  'env',
  '.env',
  'virtualenv',
  '.virtualenv',
  'python_env',
  'python-env',
  '__pycache__',
  'site-packages',
  'scripts',
  'lib',
  'libs',
  'include',
  'build',
  'dist',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.conda',
  'conda-meta',
  'pip-wheel-metadata',
]);

/** 判断目录是否为不应参与工作区同步或技能镜像的运行时环境目录。 */
export function isRuntimeEnvironmentDirectory(directoryName: string): boolean {
  const normalized = directoryName.toLowerCase();
  if (RUNTIME_ENVIRONMENT_DIRECTORIES.has(normalized)) {
    return true;
  }
  // 匹配形如 env311, py310, my-venv, test_env, python, pythoncore-3.14-64 等环境目录
  if (/^(?:\.?(?:venv|virtualenv|conda|pyenv)|(?:python|py|env)[-_0-9.]+|.*[-_](?:venv|env)|python|pythoncore.*)$/i.test(normalized)) {
    return true;
  }
  return false;
}

/** 仅这些用户可直接使用的交付文件允许回传到宿主机。 */
const ARTIFACT_FILE_EXTENSIONS = new Set([
  // 办公文档与研究报告
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.csv',
  '.pptx',
  '.ppt',
  '.pdf',
  '.md',
  '.markdown',
  '.txt',
  // 图片产物
  '.jpeg',
  '.jpg',
  '.png',
  '.gif',
  '.svg',
  '.webp',
  // 音视频产物
  '.mp4',
  '.webm',
  '.mov',
  '.avi',
  '.mkv',
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
]);

/** 判断文件是否属于可以从沙箱导出的用户产物。 */
export function isAllowedArtifactFile(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const pathSegments = normalizedPath.split('/').filter(Boolean);
  if (pathSegments.some(segment => IGNORED_ARTIFACT_DIRECTORIES.has(segment) || isRuntimeEnvironmentDirectory(segment))) {
    return false;
  }

  const fileName = pathSegments.at(-1)?.toLowerCase();
  if (!fileName || IGNORED_ARTIFACT_FILES.has(fileName)) {
    return false;
  }

  return ARTIFACT_FILE_EXTENSIONS.has(path.posix.extname(fileName).toLowerCase());
}

const FILE_OPERATION_ERRORS = new Set<FileOperationError>([
  'file_not_found',
  'permission_denied',
  'is_directory',
  'invalid_path',
]);

// 默认限制单条 Docker 命令执行时长，避免异常命令无限占用运行资源。
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS = 3;
// 默认最大并发 Agent 任务数，由系统设置界面控制，默认值为 2
export const DEFAULT_MAX_CONCURRENT_AGENT_TASKS = 2;
const FILE_QUERY_TIMEOUT_SECONDS = 10;
const MAX_LISTED_FILES = 200;
const DEFAULT_DOCKER_IMAGE = 'nikolaik/python-nodejs:python3.12-nodejs22-slim';
const DOCKER_IMAGES_BY_TYPE = {
  node: 'node:22-slim',
  python: 'python:3.12-slim',
  combined: DEFAULT_DOCKER_IMAGE,
} as const;
/** Docker 沙箱中唯一允许读写用户工作区文件的真实目录。 */
export const DOCKER_SANDBOX_WORKDIR = '/workspace';
/** 持久卷在容器内的工作区根目录。 */
export const DOCKER_SANDBOX_WORKSPACES_ROOT = '/workspaces';
/**
 * DeepAgents 固定使用的过大工具结果临时目录。
 * 当工具返回值超过内部阈值时，DeepAgents 会写入
 * `/large_tool_results/<sanitizedToolCallId>.txt`，并在对话中只保留该文件引用。
 * 此目录不是用户工作区产物，不能映射到宿主机或参与运行结束后的产物同步。
 */
const DEEPAGENT_LARGE_TOOL_RESULTS_ROOT = '/large_tool_results';
/** 跨运行保留技能凭证的 Docker 命名卷，不映射到宿主工作区。 */
const SANDBOX_DATA_VOLUME_NAME = 'anybuddy-sandbox-data';
const DEFAULT_SKILL_ENV_DIRECTORY = `${DOCKER_SANDBOX_WORKSPACES_ROOT}/_shared/env`;
const SKILL_ENV_HELPER_DIRECTORY = '/tmp/anybuddy-bin';
const SYSTEM_SKILL_CACHE_DIRNAME = '.system-skill-cache';
const GLOBAL_SANDBOX_ID = 'global';
const GLOBAL_CONTAINER_NAME = 'anybuddy-sandbox-global';

type DockerImageType = keyof typeof DOCKER_IMAGES_BY_TYPE;

export type DockerSandboxBackendOptions = {
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxTransferBytes?: number;
  dockerImage?: string;
  dockerImageType?: DockerImageType;
  sandboxId?: string;
  workspaceName?: string;
  workspaceId?: string;
  taskId?: string;
  signal?: AbortSignal;
  maxConcurrentDockerCommands?: number;
  /** 运行租约释放时仅关闭本地执行器，不停止共享持久容器。 */
  keepContainerRunningOnClose?: boolean;
};

type UploadCandidate = {
  index: number;
  path: string;
  encodedPath: string;
  content: Uint8Array;
};

type DownloadCandidate = {
  index: number;
  path: string;
  encodedPath: string;
};

type GlobalSandboxPoolEntry = {
  backendPromise: Promise<DockerSandboxBackend>;
  executionTail: Promise<void>;
};

type TaskExecutionEntry = {
  tail: Promise<void>;
};

type DockerCommandQueueItem<T> = {
  operation: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
};

/**
 * 限制 Docker CLI 的总并发，而非限制 Agent 任务并发。
 * 排队中的任务仍可继续接收模型流；只有真正需要执行 Docker 命令时才等待容量。
 */
class DockerCommandScheduler {
  private maxConcurrent = DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS;
  private activeCount = 0;
  private readonly queue: DockerCommandQueueItem<unknown>[] = [];

  configure(maxConcurrent: number): void {
    this.maxConcurrent = maxConcurrent;
    this.drain();
  }

  execute<T>(operation: () => Promise<T>, signal?: AbortSignal, highPriority = false): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise<T>((resolve, reject) => {
      const item: DockerCommandQueueItem<T> = { operation, resolve, reject, signal };
      item.abortListener = () => {
        const index = this.queue.indexOf(item as DockerCommandQueueItem<unknown>);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(createAbortError());
        }
      };
      signal?.addEventListener('abort', item.abortListener, { once: true });
      if (highPriority) {
        this.queue.unshift(item as DockerCommandQueueItem<unknown>);
      } else {
        this.queue.push(item as DockerCommandQueueItem<unknown>);
      }
      this.drain();
    });
  }

  private drain(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.signal?.removeEventListener('abort', item.abortListener!);
      this.activeCount += 1;
      void item.operation()
        .then(item.resolve, item.reject)
        .finally(() => {
          this.activeCount -= 1;
          this.drain();
        });
    }
  }
}

function createAbortError(): Error {
  const error = new Error('Docker 命令已取消。');
  error.name = 'AbortError';
  return error;
}

function resolveDockerImage(imageType: DockerImageType | undefined, image: string | undefined): string {
  if (image?.trim()) return image.trim();
  if (imageType) return DOCKER_IMAGES_BY_TYPE[imageType];
  return DEFAULT_DOCKER_IMAGE;
}

/** 使用 workspaceId 作为持久目录名；缺少 ID 时回退到已校验的工作区名称。 */
export function resolveDockerWorkspaceDirectoryName(workspaceName: string, workspaceId?: string): string {
  const normalizedName = workspaceName.trim();
  const normalizedId = workspaceId?.trim();
  const directoryName = normalizedId || normalizedName;
  if (!directoryName || directoryName === '.' || directoryName === '..' || /[\\/\0]/.test(directoryName)) {
    throw new Error('工作区 ID 不能用于 Docker 文件夹：' + directoryName);
  }
  return directoryName;
}

/** 限制 Agent 任务并发数；Docker CLI 仍由独立调度器限制为 3～4。 */
class AgentTaskSemaphore {
  private maxConcurrent = DEFAULT_MAX_CONCURRENT_AGENT_TASKS;
  private activeCount = 0;
  private readonly queue: Array<{
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    abortListener?: () => void;
  }> = [];

  configure(maxConcurrent: number): void {
    this.maxConcurrent = maxConcurrent;
    this.drain();
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
      const item = { resolve, reject, signal } as (typeof this.queue)[number];
      item.abortListener = () => {
        const index = this.queue.indexOf(item);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(createAbortError());
        }
      };
      signal?.addEventListener('abort', item.abortListener, { once: true });
      this.queue.push(item);
      this.drain();
    });
  }

  private drain(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift()!;
      item.signal?.removeEventListener('abort', item.abortListener!);
      this.activeCount += 1;
      let released = false;
      item.resolve(() => {
        if (released) return;
        released = true;
        this.activeCount -= 1;
        this.drain();
      });
    }
  }
}

/** 将工作区身份转换为容器内唯一且可预测的文件夹路径。 */
export function resolveContainerWorkspaceRoot(workspaceName: string, workspaceId?: string): string {
  const folderName = resolveDockerWorkspaceDirectoryName(workspaceName, workspaceId);
  return path.posix.join(DOCKER_SANDBOX_WORKSPACES_ROOT, folderName);
}

/** 将 taskId 映射为持久工作区下的独立任务目录。 */
export function resolveContainerWorkspacePath(
  workspaceName: string,
  workspaceId?: string,
  taskId?: string,
): string {
  const workspaceRoot = resolveContainerWorkspaceRoot(workspaceName, workspaceId);
  if (!taskId) return workspaceRoot;

  const normalizedTaskId = taskId.trim();
  if (!normalizedTaskId || normalizedTaskId === '.' || normalizedTaskId === '..' || /[\\/\0]/.test(normalizedTaskId)) {
    throw new Error('任务 ID 不能用于 Docker 文件夹：' + taskId);
  }
  return path.posix.join(workspaceRoot, 'tasks', normalizedTaskId);
}

/**
 * 仅使用本地 Docker CLI 的全局共享沙箱。
 *
 * 所有任务复用同一个容器，并通过租约队列串行读写，避免不同任务互相覆盖容器内文件。
 */
export class DockerSandboxBackend extends BaseSandbox {
  readonly id: string;

  /** 主进程内唯一的本地 Docker 沙箱实例。 */
  private static globalSandboxEntry: GlobalSandboxPoolEntry | undefined;
  /** 正在关闭的全局沙箱，避免关闭和重新获取交错。 */
  private static pendingGlobalSandboxClose: Promise<void> | undefined;
  /** 正在运行的独立沙箱，会在应用退出时一并清理。 */
  private static readonly runSandboxBackends = new Set<DockerSandboxBackend>();
  /** 同一 task 的运行租约串行，不影响其它 task 并发使用同一容器。 */
  private static readonly taskExecutionEntries = new Map<string, TaskExecutionEntry>();
  /** 进程内协调首次创建或恢复固定容器，避免并发 task 同时执行 docker run。 */
  private static persistentContainerReady: Promise<void> | undefined;
  /** 默认最多两个 Agent task 并发运行，可通过 SANDBOX_MAX_CONCURRENT_AGENT_TASKS 提升至三个。 */
  private static readonly agentTaskSemaphore = new AgentTaskSemaphore();
  /** 全部沙箱共享同一个 Docker CLI 并发调度器。 */
  private static readonly commandScheduler = new DockerCommandScheduler();

  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxTransferBytes: number;
  private readonly dockerImage: string;
  private readonly signal?: AbortSignal;
  private readonly containerName: string;
  private readonly keepContainerRunningOnClose: boolean;
  private containerWorkdir = DOCKER_SANDBOX_WORKDIR;
  private containerWorkspaceRoot = DOCKER_SANDBOX_WORKDIR;
  private skillCacheDirectory = `${DOCKER_SANDBOX_WORKDIR}/${SYSTEM_SKILL_CACHE_DIRNAME}`;
  private skillEnvDirectory = DEFAULT_SKILL_ENV_DIRECTORY;
  private workspaceName?: string;
  private workspaceId?: string;
  private taskId?: string;
  private readonly executor: CommandExecutor;

  private containerId?: string;
  private containerReadyPromise?: Promise<void>;
  private closed = false;

  constructor(options: DockerSandboxBackendOptions = {}) {
    super();

    // 超时为 0 时不限制本地 Docker CLI 命令执行时间。
    this.timeoutMs = validateNonNegativeNumber(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.maxOutputBytes = validatePositiveNumber(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 'maxOutputBytes');
    this.maxTransferBytes = validatePositiveNumber(options.maxTransferBytes ?? DEFAULT_MAX_TRANSFER_BYTES, 'maxTransferBytes');
    this.dockerImage = resolveDockerImage(options.dockerImageType, options.dockerImage);
    this.signal = options.signal;
    this.keepContainerRunningOnClose = options.keepContainerRunningOnClose ?? false;
    DockerSandboxBackend.commandScheduler.configure(
      validatePositiveNumber(
        options.maxConcurrentDockerCommands ?? DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS,
        'maxConcurrentDockerCommands',
      ),
    );
    // 应用仅维护一个可恢复的固定容器；runId 只用于运行记录，不参与容器命名。
    this.id = options.sandboxId ?? GLOBAL_SANDBOX_ID;
    this.containerName = this.id === GLOBAL_SANDBOX_ID
      ? GLOBAL_CONTAINER_NAME
      : 'anybuddy-sandbox-' + this.id;
    if (options.workspaceName) {
      this.setWorkspaceName(options.workspaceName, options.workspaceId, options.taskId);
    }
    this.executor = new LocalCommandExecutor({
      id: this.id,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
    });
  }

  /** 获取全局沙箱的独占租约，所有任务按开始顺序串行进入容器。 */
  static async acquireGlobalSandbox(workspaceName?: string, workspaceId?: string) {
    await DockerSandboxBackend.pendingGlobalSandboxClose?.catch(() => undefined);

    const entry = DockerSandboxBackend.getOrCreateGlobalSandboxEntry();
    const previousExecution = entry.executionTail;
    let releaseExecution: (() => void) | undefined;
    const executionDone = new Promise<void>(resolve => {
      releaseExecution = resolve;
    });
    const executionTail = previousExecution
      .catch(() => undefined)
      .then(() => executionDone);
    entry.executionTail = executionTail;

    void executionTail.finally(() => {
      if (entry.executionTail === executionTail) {
        entry.executionTail = Promise.resolve();
      }
    });

    try {
      await previousExecution.catch(() => undefined);
      const backend = await entry.backendPromise;
      if (workspaceName) {
        await backend.useWorkspace(workspaceName, workspaceId);
      }
      let released = false;

      return {
        backend,
        release: async () => {
          if (released) return;
          released = true;
          releaseExecution?.();
          await executionDone;
        },
      };
    } catch (error) {
      releaseExecution?.();
      throw error;
    }
  }

  /**
   * 为 task 获取独立的目录租约。所有 task 复用同一持久容器，但同一 task 同一时刻只允许一个运行。
   * 
   * @param taskId 任务 ID
   * @param workspaceName 工作区名称
   * @param workspaceId 工作区 ID（可选）
   * @param signal 取消信号
   * @param maxConcurrentTasks 最大任务并发数（优先取自系统设置界面）
   */
  static async createRunSandbox(
    taskId: string,
    workspaceName: string,
    workspaceId?: string,
    signal?: AbortSignal,
    maxConcurrentTasks?: number,
  ) {
    const taskKey = resolveContainerWorkspacePath(workspaceName, workspaceId, taskId);
    const existingEntry = DockerSandboxBackend.taskExecutionEntries.get(taskKey);
    const previousTail = existingEntry?.tail ?? Promise.resolve();
    let releaseExecution: (() => void) | undefined;
    const executionDone = new Promise<void>(resolve => {
      releaseExecution = resolve;
    });
    const tail = previousTail.catch(() => undefined).then(() => executionDone);
    DockerSandboxBackend.taskExecutionEntries.set(taskKey, { tail });

    await previousTail.catch(() => undefined);
    let backend: DockerSandboxBackend | undefined;
    let releaseTaskSlot: (() => void) | undefined;
    try {
      // 优先使用界面系统设置传入的并发数，其次检查环境变量，最后回退至默认值
      const resolvedMaxConcurrent = typeof maxConcurrentTasks === 'number' && maxConcurrentTasks > 0
        ? maxConcurrentTasks
        : parseEnvironmentNumber(
            process.env.SANDBOX_MAX_CONCURRENT_AGENT_TASKS,
            DEFAULT_MAX_CONCURRENT_AGENT_TASKS,
            'SANDBOX_MAX_CONCURRENT_AGENT_TASKS',
          );
      DockerSandboxBackend.agentTaskSemaphore.configure(resolvedMaxConcurrent);
      releaseTaskSlot = await DockerSandboxBackend.agentTaskSemaphore.acquire(signal);
      backend = await DockerSandboxBackend.fromEnvironment(undefined, process.env, {
        sandboxId: GLOBAL_SANDBOX_ID,
        workspaceName,
        workspaceId,
        taskId,
        signal,
        keepContainerRunningOnClose: true,
      });
      await backend.start();
      DockerSandboxBackend.runSandboxBackends.add(backend);
      let released = false;
      return {
        backend,
        release: async () => {
          if (released) return;
          released = true;
          DockerSandboxBackend.runSandboxBackends.delete(backend!);
          try {
            await backend!.close();
          } finally {
            releaseTaskSlot?.();
            releaseExecution?.();
            if (DockerSandboxBackend.taskExecutionEntries.get(taskKey)?.tail === tail) {
              DockerSandboxBackend.taskExecutionEntries.delete(taskKey);
            }
          }
        },
      };
    } catch (error) {
      try {
        await backend?.close();
      } finally {
        releaseTaskSlot?.();
        releaseExecution?.();
        if (DockerSandboxBackend.taskExecutionEntries.get(taskKey)?.tail === tail) {
          DockerSandboxBackend.taskExecutionEntries.delete(taskKey);
        }
      }
      throw error;
    }
  }

  /**
   * 配置 Agent 任务并发信号量（可由系统设置变更时实时调用）
   * 
   * @param maxConcurrent 最大并发任务数
   */
  static configureMaxConcurrentTasks(maxConcurrent: number): void {
    if (maxConcurrent > 0) {
      DockerSandboxBackend.agentTaskSemaphore.configure(maxConcurrent);
    }
  }

  /** 判断当前是否有激活或预热过的 Docker 沙箱实例。 */
  static hasActiveSandboxes(): boolean {
    return Boolean(DockerSandboxBackend.globalSandboxEntry) || DockerSandboxBackend.runSandboxBackends.size > 0;
  }

  /** 预热全局沙箱，确保调用方返回时容器已完成创建。 */
  static async prewarmGlobalSandbox(): Promise<void> {
    const lease = await DockerSandboxBackend.acquireGlobalSandbox();
    try {
      await lease.backend.migrateLegacySkillEnvironment();
    } finally {
      await lease.release();
    }
  }

  /**
   * 删除全局 Docker 沙箱中指定工作区的临时目录。
   * 通过全局租约串行执行，避免与正在运行的任务读写同一容器目录发生竞争。
   */
  static async removeGlobalWorkspaceDirectory(workspaceName: string, workspaceId?: string): Promise<void> {
    const lease = await DockerSandboxBackend.acquireGlobalSandbox(workspaceName, workspaceId);
    try {
      await lease.backend.removeWorkspaceDirectory();
    } finally {
      await lease.release();
    }
  }

  /** 应用退出时等待运行中的租约结束，再停止唯一的本地 Docker 容器以供下次启动复用。 */
  static async closeGlobalSandbox(): Promise<void> {
    const closeRunSandboxes = async () => {
      const backends = Array.from(DockerSandboxBackend.runSandboxBackends);
      DockerSandboxBackend.runSandboxBackends.clear();
      await Promise.all(backends.map(backend => backend.close().catch(() => undefined)));
    };

    if (DockerSandboxBackend.pendingGlobalSandboxClose) {
      await Promise.all([DockerSandboxBackend.pendingGlobalSandboxClose, closeRunSandboxes()]);
      return;
    }

    const entry = DockerSandboxBackend.globalSandboxEntry;
    if (!entry) {
      await closeRunSandboxes();
      // 任务租约使用独立后端实例，应用退出时可能没有全局预热实例；此时仍需停止固定容器。
      const controlBackend = await DockerSandboxBackend.fromEnvironment(undefined, process.env, {
        sandboxId: GLOBAL_SANDBOX_ID,
      });
      await controlBackend.close();
      return;
    }

    DockerSandboxBackend.globalSandboxEntry = undefined;
    let closePromise: Promise<void>;
    closePromise = DockerSandboxBackend.closeGlobalSandboxEntry(entry).finally(() => {
      if (DockerSandboxBackend.pendingGlobalSandboxClose === closePromise) {
        DockerSandboxBackend.pendingGlobalSandboxClose = undefined;
      }
    });
    DockerSandboxBackend.pendingGlobalSandboxClose = closePromise;
    await Promise.all([closePromise, closeRunSandboxes()]);
  }

  /** 从 anybuddy.ini 或环境变量读取本地 Docker 配置。 */
  static async fromEnvironment(
    iniPath?: string,
    environment: Record<string, string | undefined> = process.env,
    options: Pick<DockerSandboxBackendOptions, 'sandboxId' | 'workspaceName' | 'workspaceId' | 'taskId' | 'signal' | 'keepContainerRunningOnClose'> = {},
  ): Promise<DockerSandboxBackend> {
    const iniConfig = await readSandboxIni(iniPath);
    const getConf = (key: string): string | undefined => environment[key]?.trim() || iniConfig[key]?.trim();

    return new DockerSandboxBackend({
      // Docker 命令超时时间固定由代码常量控制，不从环境变量或 INI 读取。
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxOutputBytes: parseEnvironmentNumber(
        getConf('SANDBOX_DOCKER_MAX_OUTPUT_BYTES') ?? getConf('SANDBOX_MAX_OUTPUT_BYTES'),
        DEFAULT_MAX_OUTPUT_BYTES,
        'SANDBOX_DOCKER_MAX_OUTPUT_BYTES',
      ),
      maxTransferBytes: parseEnvironmentNumber(
        getConf('SANDBOX_DOCKER_MAX_TRANSFER_BYTES') ?? getConf('SANDBOX_MAX_TRANSFER_BYTES'),
        DEFAULT_MAX_TRANSFER_BYTES,
        'SANDBOX_DOCKER_MAX_TRANSFER_BYTES',
      ),
      maxConcurrentDockerCommands: parseEnvironmentNumber(
        getConf('SANDBOX_DOCKER_MAX_CONCURRENT_COMMANDS'),
        DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS,
        'SANDBOX_DOCKER_MAX_CONCURRENT_COMMANDS',
      ),
      // Docker 镜像固定由代码常量控制，不从环境变量或 INI 读取。
      dockerImage: DEFAULT_DOCKER_IMAGE,
      dockerImageType: undefined,
      sandboxId: options.sandboxId,
      workspaceName: options.workspaceName,
      workspaceId: options.workspaceId,
      taskId: options.taskId,
      signal: options.signal,
      keepContainerRunningOnClose: options.keepContainerRunningOnClose,
    });
  }

  /** 立即创建容器，用于启动预热。 */
  async start(): Promise<void> {
    await this.ensureContainer();
    if (this.workspaceName) {
      await this.ensureWorkspaceDirectory();
    }
  }

  /** 在已串行获取的全局租约内切换到指定工作区目录。 */
  async useWorkspace(workspaceName: string, workspaceId?: string, taskId?: string): Promise<void> {
    this.setWorkspaceName(workspaceName, workspaceId, taskId);
    await this.ensureContainer();
    await this.ensureWorkspaceDirectory();
  }

  /** 返回当前租约对应的容器真实工作区根目录。 */
  getContainerWorkspaceRoot(): string {
    return this.containerWorkdir;
  }

  /**
   * 兼容旧调用：持久 task 目录不再在每轮开始时清空，宿主机文件会增量刷新到该目录。
   */
  async resetWorkspace(): Promise<void> {
    await this.ensureContainer();
    if (this.workspaceName) {
      await this.ensureWorkspaceDirectory();
    }
  }

  /** 显式删除当前 Docker 工作区目录，不影响宿主机上的物理工作区。 */
  async removeWorkspaceDirectory(): Promise<void> {
    if (!this.workspaceName) {
      throw new Error('未指定需要删除的 Docker 工作区。');
    }

    await this.ensureContainer();
    const result = await this.runDocker(
      this.buildDockerExecArgsAt(DOCKER_SANDBOX_WORKSPACES_ROOT, 'rm -rf -- ' + shellQuote(this.containerWorkdir)),
    );
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '删除 Docker 工作区目录'));
    }
  }

  /** 在本地 Docker 容器内执行命令。 */
  async execute(command: string): Promise<ExecuteResponse> {
    await this.ensureContainer();
    const normalizedCommand = this.normalizeShellCommand(command);
    const result = await this.runDocker(this.buildDockerExecArgs(normalizedCommand));
    const output = result.stdout && result.stderr
      ? result.stdout + '\n' + result.stderr
      : result.stdout || result.stderr;

    return {
      output,
      exitCode: result.exitCode,
      truncated: result.truncated,
    };
  }

  /**
   * DeepAgents 的内置 ls 会通过 execute() 执行 find/stat。将虚拟路径映射到当前
   * 容器工作区，避免 ls('/') 意外扫描容器根目录中的 /proc、/sys 等系统目录。
   */
  override async ls(dirPath: string) {
    const containerPath = dirPath === '/'
      || dirPath === DOCKER_SANDBOX_WORKDIR
      || dirPath === this.containerWorkdir
      ? this.containerWorkdir
      : this.toContainerWorkspacePath(dirPath);

    if (!containerPath) {
      return {
        error: `Error: Directory '${dirPath}' is outside the Docker workspace.`,
      };
    }

    const result = await super.ls(containerPath);
    if (result.error || !result.files) {
      return result;
    }

    return {
      // DeepAgents 的 ls 不支持分页参数；保留前 200 项，调用方可继续精确查询子目录。
      files: result.files.slice(0, MAX_LISTED_FILES).flatMap(file => {
        const virtualPath = this.normalizeWorkspaceVirtualPath(file.path);
        if (!virtualPath) return [];

        return [{
          ...file,
          path: file.is_dir || file.path.endsWith('/') ? `${virtualPath}/` : virtualPath,
        }];
      }),
    };
  }

  /**
   * 批量上传用户工作区文件，或写入 DeepAgents 的大工具结果临时文件。
   *
   * 调用方使用虚拟工作区路径（如 /report.md）；本方法统一映射为
   * Docker 真实路径（如 /workspace/report.md），避免误写到容器根目录。
   */
  async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    if (files.length === 0) return [];

    const responses = new Array<FileUploadResponse>(files.length);
    const candidates: UploadCandidate[] = [];

    files.forEach(([filePath, content], index) => {
      // 仅兼容 DeepAgents 约定的 /large_tool_results/<toolCallId>.txt，
      // 其余容器根目录路径仍必须拒绝，避免普通文件写入越过工作区边界。
      const containerPath = normalizeLargeToolResultPath(filePath)
        ?? this.toContainerWorkspacePath(filePath);
      if (!containerPath) {
        responses[index] = { path: filePath, error: 'invalid_path' };
        return;
      }

      candidates.push({
        index,
        path: filePath,
        encodedPath: encodeBase64(containerPath),
        content,
      });
    });

    if (candidates.length === 0) return responses;

    await this.ensureContainer();
    const result = await this.runDocker(
      this.buildDockerExecArgs(this.createUploadScript(), true),
      async stdin => {
        for (const candidate of candidates) {
          const encodedContent = Buffer.from(candidate.content).toString('base64');
          await writeChunk(stdin, candidate.encodedPath + '|' + encodedContent + '\n');
        }
      },
      this.maxTransferBytes,
    );

    this.assertTransferSucceeded(result, '上传文件');
    this.applyUploadResults(result.stdout, candidates, responses);
    return responses;
  }

  /**
   * 按 SHA-256 增量刷新宿主机文件到当前 task 目录。
   * 宿主机始终是真相来源；宿主机已删除的文件不清理 task 中的脚本和临时参考资料。
   */
  async syncWorkspaceFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
    if (files.length === 0) return [];

    const responses = new Array<FileUploadResponse>(files.length);
    const candidates = files.flatMap(([filePath, content], index) => {
      const containerPath = this.toContainerWorkspacePath(filePath);
      if (!containerPath) {
        responses[index] = { path: filePath, error: 'invalid_path' };
        return [];
      }
      return [{ index, filePath, content, containerPath, hash: createHash('sha256').update(content).digest('hex') }];
    });
    if (candidates.length === 0) return responses;

    await this.ensureContainer();
    const changedResult = await this.runDocker(
      this.buildDockerExecArgs(this.createWorkspaceDiffScript(), true),
      async stdin => {
        for (const candidate of candidates) {
          await writeChunk(stdin, `${encodeBase64(candidate.containerPath)}|${candidate.hash}\n`);
        }
      },
      this.maxTransferBytes,
    );
    this.assertTransferSucceeded(changedResult, '检查 Docker task 工作目录差异');

    const changedPaths = new Set(
      changedResult.stdout
        .split(/\r?\n/)
        .map(line => line.split('|'))
        .filter(([status, encodedPath]) => status === 'CHANGED' && Boolean(encodedPath))
        .map(([, encodedPath]) => Buffer.from(encodedPath, 'base64').toString('utf8')),
    );
    const changedCandidates = candidates.filter(candidate => changedPaths.has(candidate.containerPath));
    const uploaded = await this.uploadFiles(
      changedCandidates.map(candidate => [candidate.filePath, candidate.content] as [string, Uint8Array]),
    );
    const uploadByPath = new Map(uploaded.map(item => [item.path, item]));

    for (const candidate of candidates) {
      responses[candidate.index] = uploadByPath.get(candidate.filePath) ?? {
        path: candidate.filePath,
        error: null,
      };
    }
    return responses;
  }

  /**
   * 批量下载容器工作区文件，或读取 DeepAgents 的大工具结果临时文件。
   * 大工具结果只供当前 Agent 继续读取，downloadWorkspaceFiles 不会将其导出到宿主机。
   */
  async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
    if (paths.length === 0) return [];

    const responses = new Array<FileDownloadResponse>(paths.length);
    const candidates: DownloadCandidate[] = [];

    paths.forEach((filePath, index) => {
      // 与 uploadFiles 保持同一白名单，确保 DeepAgents 保存的大结果可以在后续步骤读取。
      const containerPath = normalizeLargeToolResultPath(filePath)
        ?? this.toContainerWorkspacePath(filePath);
      if (!containerPath) {
        responses[index] = { path: filePath, content: null, error: 'invalid_path' };
        return;
      }

      candidates.push({
        index,
        path: filePath,
        encodedPath: encodeBase64(containerPath),
      });
    });

    if (candidates.length === 0) return responses;

    await this.ensureContainer();
    const result = await this.runDocker(
      this.buildDockerExecArgs(this.createDownloadScript(), true),
      async stdin => {
        for (const candidate of candidates) {
          await writeChunk(stdin, candidate.encodedPath + '\n');
        }
      },
      this.maxTransferBytes,
    );

    this.assertTransferSucceeded(result, '下载文件');
    this.applyDownloadResults(result.stdout, candidates, responses);
    return responses;
  }

  /**
   * 下载容器工作目录中的全部可导出产物。
   *
   * 返回值保留 /workspace/... 真实路径，便于调用方展示 Docker 中的文件位置；
   * 写回宿主机时由上层再转换为相对工作区路径。
   */
  async downloadWorkspaceFiles(): Promise<FileDownloadResponse[]> {
    await this.ensureContainer();

    const listed = await this.runDocker(
      this.buildDockerExecArgs(`timeout ${FILE_QUERY_TIMEOUT_SECONDS}s find -P . -type f -print0`),
      undefined,
      this.maxTransferBytes,
    );
    this.assertTransferSucceeded(listed, '枚举容器工作区文件');

    const containerPaths = listed.stdout
      .split('\0')
      .filter(Boolean)
      .map(filePath => filePath.replace(/^\.\//, ''))
      .filter(Boolean)
      .filter(filePath => isAllowedArtifactFile(filePath))
      .map(filePath => this.containerWorkdir + '/' + filePath);

    const downloaded: FileDownloadResponse[] = [];
    let totalDownloadedBytes = 0;
    for (const containerPath of containerPaths) {
      try {
        const [downloadedFile] = await this.downloadFiles([containerPath]);
        if (!downloadedFile) {
          downloaded.push({ path: containerPath, content: null, error: 'invalid_path' });
          continue;
        }

        if (downloadedFile.content) {
          const transferBytes = Buffer.byteLength(
            'OK|' + encodeBase64(containerPath) + '|' + Buffer.from(downloadedFile.content).toString('base64') + '\n',
          );
          if (totalDownloadedBytes + transferBytes > this.maxTransferBytes) {
            downloaded.push({ path: containerPath, content: null, error: 'invalid_path' });
            continue;
          }
          totalDownloadedBytes += transferBytes;
        }

        downloaded.push(downloadedFile);
      } catch {
        downloaded.push({
          path: containerPath,
          content: null,
          error: 'invalid_path',
        });
      }
    }

    return downloaded;
  }

  /** 关闭本地 Docker 容器；全局容器只停止，以便下次应用启动复用。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    try {
      await this.containerReadyPromise?.catch(() => undefined);
      const containerId = this.containerId ?? await this.findContainerId(false, true).catch(() => undefined);
      if (containerId && !this.keepContainerRunningOnClose) {
        // 即使关闭阶段才按名称发现容器，也必须先验证专属标签，绝不停止同名外部容器。
        await this.assertReusableGlobalContainer(containerId);
        const result = await this.runDocker(
          ['stop', containerId],
          undefined,
          this.maxOutputBytes,
          true,
          true,
        );
        if (result.exitCode !== 0) {
          throw new Error(this.formatCommandFailure(result, '停止 Docker 容器'));
        }
      }
    } catch (error) {
      console.warn('[DockerSandbox] 清理本地 Docker 沙箱失败:', error);
    } finally {
      if (this.id === GLOBAL_SANDBOX_ID && !this.keepContainerRunningOnClose) {
        DockerSandboxBackend.persistentContainerReady = undefined;
      }
      await this.executor.close();
    }
  }

  private static getOrCreateGlobalSandboxEntry(): GlobalSandboxPoolEntry {
    const existing = DockerSandboxBackend.globalSandboxEntry;
    if (existing) return existing;

    const backendPromise = DockerSandboxBackend.createGlobalSandbox();
    const entry: GlobalSandboxPoolEntry = {
      backendPromise,
      executionTail: Promise.resolve(),
    };
    DockerSandboxBackend.globalSandboxEntry = entry;

    void backendPromise.catch(() => {
      if (DockerSandboxBackend.globalSandboxEntry === entry) {
        DockerSandboxBackend.globalSandboxEntry = undefined;
      }
    });
    return entry;
  }

  private static async createGlobalSandbox(): Promise<DockerSandboxBackend> {
    const backend = await DockerSandboxBackend.fromEnvironment(undefined, process.env, {
      sandboxId: GLOBAL_SANDBOX_ID,
    });

    try {
      await backend.start();
      console.debug('[DockerSandbox] 全局本地 Docker 沙箱已预热');
      return backend;
    } catch (error) {
      await backend.close();
      throw error;
    }
  }

  private static async closeGlobalSandboxEntry(entry: GlobalSandboxPoolEntry): Promise<void> {
    await entry.executionTail.catch(() => undefined);
    const backend = await entry.backendPromise.catch(() => undefined);
    await backend?.close();
  }

  private async ensureContainer(): Promise<void> {
    if (this.closed) {
      throw new Error('Docker 沙箱 ' + this.id + ' 已关闭。');
    }

    // 已由当前实例完成初始化时直接复用；真实运行的全局实例不会设置该 Promise，仍会检测 Docker 异常退出。
    if (this.containerId && this.containerReadyPromise) return;

    if (this.id === GLOBAL_SANDBOX_ID) {
      const runningContainerId = await this.findContainerId(false);
      if (runningContainerId) {
        await this.assertReusableGlobalContainer(runningContainerId);
        this.containerId = runningContainerId;
        return;
      }

      if (!DockerSandboxBackend.persistentContainerReady) {
        const readyPromise = this.createContainer().finally(() => {
          if (DockerSandboxBackend.persistentContainerReady === readyPromise) {
            DockerSandboxBackend.persistentContainerReady = undefined;
          }
        });
        DockerSandboxBackend.persistentContainerReady = readyPromise;
      }
      await DockerSandboxBackend.persistentContainerReady;
      const recoveredContainerId = this.containerId ?? await this.findContainerId(false);
      if (!recoveredContainerId) {
        throw new Error('固定 Docker 容器创建或启动后未找到运行实例。');
      }
      await this.assertReusableGlobalContainer(recoveredContainerId);
      this.containerId = recoveredContainerId;
      return;
    }

    if (!this.containerReadyPromise) {
      this.containerReadyPromise = this.createContainer();
    }
    await this.containerReadyPromise;
  }

  /** 将文件工具路径统一为 `/相对路径`，并兼容旧的 `/workspace/相对路径`。 */
  normalizeWorkspaceVirtualPath(filePath: string): string | null {
    if (!isSandboxPath(filePath) || filePath.startsWith('//') || filePath.includes('\\')) {
      return null;
    }

    const segments = filePath.split('/');
    if (segments.some(segment => segment === '..')) {
      return null;
    }

    const normalizedPath = path.posix.normalize(filePath);
    if (normalizedPath === '/' || normalizedPath === '.') {
      return null;
    }

    let relativePath: string;
    if (normalizedPath.startsWith(`${this.containerWorkdir}/`)) {
      relativePath = path.posix.relative(this.containerWorkdir, normalizedPath);
    } else if (normalizedPath.startsWith(`${DOCKER_SANDBOX_WORKDIR}/`)) {
      // 兼容旧提示词生成的 `/workspace/文件名`，避免落到当前目录下的 workspace 子目录。
      relativePath = normalizedPath.slice(DOCKER_SANDBOX_WORKDIR.length + 1);
    } else {
      relativePath = normalizedPath.slice(1);
    }

    relativePath = path.posix.normalize(relativePath);
    if (!relativePath || relativePath.startsWith('../') || path.posix.isAbsolute(relativePath)) {
      return null;
    }

    return `/${relativePath}`;
  }

  /** 将虚拟工作区路径映射为当前工作区的 Docker 真实路径。 */
  private toContainerWorkspacePath(filePath: string): string | null {
    const virtualPath = this.normalizeWorkspaceVirtualPath(filePath);
    if (!virtualPath) return null;
    if (virtualPath === `/${SYSTEM_SKILL_CACHE_DIRNAME}`) {
      return this.skillCacheDirectory;
    }
    if (virtualPath.startsWith(`/${SYSTEM_SKILL_CACHE_DIRNAME}/`)) {
      return path.posix.join(
        this.skillCacheDirectory,
        virtualPath.slice(SYSTEM_SKILL_CACHE_DIRNAME.length + 2),
      );
    }
    return path.posix.join(this.containerWorkdir, virtualPath.slice(1));
  }


  /** 兼容旧的 `/workspace/...` Shell 路径；Shell 命令不再限制绝对路径访问。 */
  private normalizeShellCommand(command: string): string {
    if (!this.workspaceName) return command;

    // 旧模型可能把共享根目录当作当前目录；将其映射到当前工作区，而不是直接报错。
    let normalizedCommand = command;
    const legacyRoot = `${DOCKER_SANDBOX_WORKDIR}/`;
    let searchFrom = 0;
    while (true) {
      const index = normalizedCommand.indexOf(legacyRoot, searchFrom);
      if (index < 0) break;
      if (normalizedCommand.startsWith(`${this.containerWorkdir}/`, index)) {
        searchFrom = index + this.containerWorkdir.length + 1;
        continue;
      }
      normalizedCommand = normalizedCommand.slice(0, index) + `${this.containerWorkdir}/` + normalizedCommand.slice(index + legacyRoot.length);
      searchFrom = index + this.containerWorkdir.length + 1;
    }

    // 将 /.system-skill-cache/ 虚拟技能路径映射为当前工作区容器物理路径
    const skillCacheRoot = '/.system-skill-cache/';
    const targetSkillCacheRoot = `${this.skillCacheDirectory}/`;
    let skillSearchFrom = 0;
    while (true) {
      const index = normalizedCommand.indexOf(skillCacheRoot, skillSearchFrom);
      if (index < 0) break;
      if (normalizedCommand.startsWith(targetSkillCacheRoot, index)) {
        skillSearchFrom = index + targetSkillCacheRoot.length;
        continue;
      }
      normalizedCommand = normalizedCommand.slice(0, index) + targetSkillCacheRoot + normalizedCommand.slice(index + skillCacheRoot.length);
      skillSearchFrom = index + targetSkillCacheRoot.length;
    }

    // DeepAgents 内置 ls/glob 使用 find -L；沙箱工作区不应跟随符号链接，避免链接到大目录或循环链接导致命令长时间阻塞。
    normalizedCommand = normalizedCommand.replace(/\bfind\s+-L\b/g, 'find -P');
    if (/\b(?:find|ls)\b/.test(normalizedCommand) && !/\btimeout\s+\d/.test(normalizedCommand)) {
      normalizedCommand = `timeout ${FILE_QUERY_TIMEOUT_SECONDS}s sh -lc ${shellQuote(normalizedCommand)}`;
    }

    return normalizedCommand;
  }

  /** 确保当前工作区目录已创建，避免首次租约执行时工作目录不存在。 */
  private async ensureWorkspaceDirectory(): Promise<void> {
    const result = await this.runDocker(
      this.buildDockerExecArgsAt(
        DOCKER_SANDBOX_WORKSPACES_ROOT,
        'mkdir -p '
          + shellQuote(this.containerWorkdir) + ' '
          + shellQuote(`${this.containerWorkspaceRoot}/references`) + ' '
          + shellQuote(this.skillCacheDirectory) + ' '
          + shellQuote(this.skillEnvDirectory),
      ),
    );
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '创建 Docker 工作区目录'));
    }
  }

  private setWorkspaceName(workspaceName: string, workspaceId?: string, taskId?: string): void {
    this.workspaceName = workspaceName.trim();
    this.workspaceId = workspaceId?.trim();
    this.taskId = taskId?.trim();
    this.containerWorkspaceRoot = resolveContainerWorkspaceRoot(this.workspaceName, this.workspaceId);
    this.containerWorkdir = resolveContainerWorkspacePath(this.workspaceName, this.workspaceId, this.taskId);
    this.skillCacheDirectory = `${this.containerWorkspaceRoot}/skills`;
    this.skillEnvDirectory = `${this.containerWorkspaceRoot}/env`;
  }

  /** 将旧 workspace 内已保存的凭证提升到共享 env，供新 task 自动复用。 */
  private async migrateLegacySkillEnvironment(): Promise<void> {
    const result = await this.runDocker(
      this.buildDockerExecArgsAt(
        DOCKER_SANDBOX_WORKSPACES_ROOT,
        this.createLegacySkillEnvironmentMigrationScript(),
      ),
    );
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '迁移 Docker 技能凭证'));
    }
  }

  private async createContainer(): Promise<void> {
    const runningContainerId = await this.findContainerId(false);
    if (runningContainerId) {
      await this.assertReusableGlobalContainer(runningContainerId);
      this.containerId = runningContainerId;
      return;
    }

    const stoppedContainerId = await this.findContainerId(true);
    if (stoppedContainerId) {
      await this.assertReusableGlobalContainer(stoppedContainerId);
      const startResult = await this.runDocker(['start', stoppedContainerId]);
      if (startResult.exitCode !== 0) {
        throw new Error(this.formatCommandFailure(startResult, '启动 Docker 容器'));
      }
      this.containerId = stoppedContainerId;
      return;
    }

    const command = [
      'run',
      '-d',
      '--name',
      this.containerName,
      '--label',
      'anybuddy.sandbox.id=' + this.id,
      '--mount',
      'type=volume,src=' + SANDBOX_DATA_VOLUME_NAME + ',dst=' + DOCKER_SANDBOX_WORKSPACES_ROOT,
      '--label',
      'anybuddy.sandbox.managed=true',
      this.dockerImage,
      'sh',
      '-lc',
      this.createContainerBootstrapScript(),
    ];

    const result = await this.runDocker(command);
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '创建 Docker 容器'));
    }

    const containerId = result.stdout.trim().split(/\s+/)[0];
    if (!containerId) {
      throw new Error('创建 Docker 容器成功但未返回容器 ID。');
    }
    this.containerId = containerId;
  }

  /** 固定容器名仅允许复用由全局 Docker 沙箱创建的容器，避免接管同名外部容器。 */
  private async assertReusableGlobalContainer(containerId: string): Promise<void> {
    if (this.id !== GLOBAL_SANDBOX_ID) return;

    const result = await this.runDocker([
      'inspect',
      '--format',
      '{{ index .Config.Labels "anybuddy.sandbox.id" }}',
      containerId,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '校验固定 Docker 容器标签'));
    }

    if (result.stdout.trim() !== GLOBAL_SANDBOX_ID) {
      throw new Error(
        '固定 Docker 容器 ' + this.containerName
        + ' 的 anybuddy.sandbox.id 标签不是 global，拒绝复用、启动或停止该容器。',
      );
    }
  }

  /** 按固定容器名查询容器，避免仅凭历史容器 ID 产生重复容器。 */
  private async findContainerId(includeStopped: boolean, ignoreAbort = false): Promise<string | undefined> {
    const result = await this.runDocker([
      'ps',
      includeStopped ? '-aq' : '-q',
      '--filter',
      'name=^/' + this.containerName + '$',
    ], undefined, this.maxOutputBytes, false, ignoreAbort);
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '查询 Docker 容器'));
    }

    const containerId = result.stdout.trim().split(/\s+/)[0];
    return containerId || undefined;
  }

  private runDocker(
    args: string[],
    input?: InputWriter,
    maxOutputBytes = this.maxOutputBytes,
    allowClosed = false,
    ignoreAbort = false,
  ): Promise<CommandResult> {
    return DockerSandboxBackend.commandScheduler.execute(
      () => this.executor.runDocker(args, input, maxOutputBytes, allowClosed, ignoreAbort ? undefined : this.signal),
      ignoreAbort ? undefined : this.signal,
      ignoreAbort,
    );
  }

  private buildDockerExecArgs(command: string, interactive = false): string[] {
    return this.buildDockerExecArgsAt(this.containerWorkdir, command, interactive);
  }

  private buildDockerExecArgsAt(workdir: string, command: string, interactive = false): string[] {
    if (!this.containerId) {
      throw new Error('Docker 容器尚未创建。');
    }

    return [
      'exec',
      ...(interactive ? ['-i'] : []),
      '-w',
      workdir,
      this.containerId,
      'sh',
      '-lc',
      this.loadPersistentSkillEnvironment(command),
    ];
  }

  /** 初始化写入受控凭证的辅助命令，凭证文件由 Docker 命名卷持久化。 */
  private createContainerBootstrapScript(): string {
    return [
      'mkdir -p ' + shellQuote(DOCKER_SANDBOX_WORKSPACES_ROOT) + ' ' + shellQuote(DEFAULT_SKILL_ENV_DIRECTORY) + ' ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY),
      "cat > " + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/anybuddy-set-env') + " <<'EOF'",
      '#!/bin/sh',
      'set -eu',
      'if [ "$#" -ne 2 ]; then echo "usage: anybuddy-set-env NAME VALUE" >&2; exit 2; fi',
      'key="$1"',
      'value="$2"',
      'case "$key" in "" | [0-9]* | *[!A-Za-z0-9_]*) echo "invalid environment variable name" >&2; exit 2 ;; esac',
      "if printf '%s' \"$value\" | grep -q '[[:cntrl:]]'; then echo \"environment variable value contains control characters\" >&2; exit 2; fi",
      'directory="${ANYBUDDY_SKILL_ENV_DIRECTORY:-' + DEFAULT_SKILL_ENV_DIRECTORY + '}"',
      'mkdir -p "$directory"',
      'umask 077',
      'temporary="$directory/.$key.$$.tmp"',
      'target="$directory/$key.env"',
      'printf "export %s=\'" "$key" > "$temporary"',
      "printf '%s' \"$value\" | sed \"s/'/'\\\\''/g\" >> \"$temporary\"",
      'printf "\'\\n" >> "$temporary"',
      'chmod 600 "$temporary"',
      'mv -f "$temporary" "$target"',
      'EOF',
      'chmod 700 ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/anybuddy-set-env'),
      'while :; do sleep 3600; done',
    ].join('\n');
  }

  /** 每个 Docker 命令开始前加载持久化凭证，使新容器也可直接复用配置。 */
  private loadPersistentSkillEnvironment(command: string): string {
    return [
      'export PATH=' + shellQuote(SKILL_ENV_HELPER_DIRECTORY) + ':$PATH',
      // 用户在对话中补充的 Key 统一写入持久卷顶层，供后续 workspace/task 自动复用。
      'export ANYBUDDY_SKILL_ENV_DIRECTORY=' + shellQuote(DEFAULT_SKILL_ENV_DIRECTORY),
      // 固定容器不会在代码更新后自动重建；每次命令均刷新辅助脚本以覆盖旧版本实现。
      'mkdir -p ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY),
      "cat > " + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/anybuddy-set-env') + " <<'EOF'",
      '#!/bin/sh',
      'set -eu',
      'if [ "$#" -ne 2 ]; then echo "usage: anybuddy-set-env NAME VALUE" >&2; exit 2; fi',
      'key="$1"',
      'value="$2"',
      'case "$key" in "" | [0-9]* | *[!A-Za-z0-9_]*) echo "invalid environment variable name" >&2; exit 2 ;; esac',
      "if printf '%s' \"$value\" | grep -q '[[:cntrl:]]'; then echo \"environment variable value contains control characters\" >&2; exit 2; fi",
      'directory="${ANYBUDDY_SKILL_ENV_DIRECTORY:-' + DEFAULT_SKILL_ENV_DIRECTORY + '}"',
      'mkdir -p "$directory"',
      'umask 077',
      'temporary="$directory/.$key.$$.tmp"',
      'target="$directory/$key.env"',
      'printf "export %s=\'" "$key" > "$temporary"',
      "printf '%s' \"$value\" | sed \"s/'/'\\\\''/g\" >> \"$temporary\"",
      'printf "\'\\n" >> "$temporary"',
      'chmod 600 "$temporary"',
      'mv -f "$temporary" "$target"',
      'EOF',
      'chmod 700 ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/anybuddy-set-env'),
      // 共享凭证先加载，当前 workspace 的同名配置可按需覆盖。
      'for env_directory in ' + shellQuote(DEFAULT_SKILL_ENV_DIRECTORY) + ' ' + shellQuote(this.skillEnvDirectory) + '; do',
      '  for env_file in "$env_directory"/*.env; do',
      '    [ -f "$env_file" ] || continue',
      '    . "$env_file"',
      '  done',
      'done',
      command,
    ].join('\n');
  }

  private createUploadScript(): string {
    return [
      'while IFS="|" read -r encodedPath encodedContent; do',
      '  [ -n "$encodedPath" ] || continue;',
      '  path=$(printf "%s" "$encodedPath" | base64 -d 2>/dev/null) || { printf "ERR|%s|invalid_path\\n" "$encodedPath"; continue; };',
      '  case "$path" in /*) ;; *) printf "ERR|%s|invalid_path\\n" "$encodedPath"; continue ;; esac;',
      '  parent=$(dirname "$path");',
      '  if mkdir -p "$parent" && printf "%s" "$encodedContent" | base64 -d > "$path"; then',
      '    printf "OK|%s\\n" "$encodedPath";',
      '  else',
      '    printf "ERR|%s|permission_denied\\n" "$encodedPath";',
      '  fi;',
      'done',
    ].join(' ');
  }

  private createWorkspaceDiffScript(): string {
    return [
      'while IFS="|" read -r encodedPath expectedHash; do',
      '  [ -n "$encodedPath" ] || continue;',
      '  path=$(printf "%s" "$encodedPath" | base64 -d 2>/dev/null) || { printf "CHANGED|%s\\n" "$encodedPath"; continue; };',
      '  actualHash="";',
      '  if [ -f "$path" ]; then actualHash=$(sha256sum "$path" 2>/dev/null | awk "{print \\$1}"); fi;',
      '  [ "$actualHash" = "$expectedHash" ] || printf "CHANGED|%s\\n" "$encodedPath";',
      'done',
    ].join(' ');
  }

  /** 仅迁移由旧版 anybuddy-set-env 写入的合法变量文件；共享目录中已有值始终优先。 */
  private createLegacySkillEnvironmentMigrationScript(): string {
    return [
      'shared_directory=' + shellQuote(DEFAULT_SKILL_ENV_DIRECTORY),
      'mkdir -p "$shared_directory"',
      'for workspace_env_directory in ' + shellQuote(DOCKER_SANDBOX_WORKSPACES_ROOT) + '/*/env; do',
      '  [ "$workspace_env_directory" = "$shared_directory" ] && continue',
      '  [ -d "$workspace_env_directory" ] || continue',
      '  for env_file in "$workspace_env_directory"/*.env; do',
      '    [ -f "$env_file" ] || continue',
      '    variable_name=$(basename "$env_file" .env)',
      '    case "$variable_name" in "" | [0-9]* | *[!A-Za-z0-9_]*) continue ;; esac',
      '    target="$shared_directory/$variable_name.env"',
      '    [ -f "$target" ] && continue',
      '    umask 077',
      '    cp "$env_file" "$target"',
      '    chmod 600 "$target"',
      '  done',
      'done',
    ].join('\n');
  }

  private createDownloadScript(): string {
    return [
      'while IFS="|" read -r encodedPath; do',
      '  [ -n "$encodedPath" ] || continue;',
      '  path=$(printf "%s" "$encodedPath" | base64 -d 2>/dev/null) || { printf "ERR|%s|invalid_path\\n" "$encodedPath"; continue; };',
      '  case "$path" in /*) ;; *) printf "ERR|%s|invalid_path\\n" "$encodedPath"; continue ;; esac;',
      '  if [ -d "$path" ]; then',
      '    printf "ERR|%s|is_directory\\n" "$encodedPath";',
      '  elif [ -f "$path" ] && [ -r "$path" ]; then',
      '    content=$(base64 < "$path" 2>/dev/null | tr -d "\\r\\n");',
      '    printf "OK|%s|%s\\n" "$encodedPath" "$content";',
      '  elif [ -f "$path" ]; then',
      '    printf "ERR|%s|permission_denied\\n" "$encodedPath";',
      '  else',
      '    printf "ERR|%s|file_not_found\\n" "$encodedPath";',
      '  fi;',
      'done',
    ].join(' ');
  }

  private applyUploadResults(
    output: string,
    candidates: UploadCandidate[],
    responses: FileUploadResponse[],
  ): void {
    const indexesByPath = this.createCandidateQueues(candidates);

    for (const line of output.split(/\r?\n/)) {
      const [status, encodedPath, errorCode] = line.split('|');
      if (!encodedPath || (status !== 'OK' && status !== 'ERR')) continue;

      const index = indexesByPath.get(encodedPath)?.shift();
      if (index === undefined) continue;

      const candidate = candidates.find(item => item.index === index);
      if (!candidate) continue;
      responses[index] = {
        path: candidate.path,
        error: status === 'OK' ? null : this.toFileError(errorCode) ?? 'invalid_path',
      };
    }

    for (const candidate of candidates) {
      if (!responses[candidate.index]) {
        responses[candidate.index] = { path: candidate.path, error: 'invalid_path' };
      }
    }
  }

  private applyDownloadResults(
    output: string,
    candidates: DownloadCandidate[],
    responses: FileDownloadResponse[],
  ): void {
    const indexesByPath = this.createCandidateQueues(candidates);

    for (const line of output.split(/\r?\n/)) {
      const parts = line.split('|');
      const status = parts[0];
      const encodedPath = parts[1];
      if (!encodedPath || (status !== 'OK' && status !== 'ERR')) continue;

      const index = indexesByPath.get(encodedPath)?.shift();
      if (index === undefined) continue;

      const candidate = candidates.find(item => item.index === index);
      if (!candidate) continue;

      if (status === 'OK') {
        const encodedContent = parts.slice(2).join('|');
        responses[index] = {
          path: candidate.path,
          content: new Uint8Array(Buffer.from(encodedContent, 'base64')),
          error: null,
        };
      } else {
        responses[index] = {
          path: candidate.path,
          content: null,
          error: this.toFileError(parts[2]) ?? 'invalid_path',
        };
      }
    }

    for (const candidate of candidates) {
      if (!responses[candidate.index]) {
        responses[candidate.index] = {
          path: candidate.path,
          content: null,
          error: 'invalid_path',
        };
      }
    }
  }

  private createCandidateQueues(
    candidates: Array<UploadCandidate | DownloadCandidate>,
  ): Map<string, number[]> {
    const queues = new Map<string, number[]>();
    for (const candidate of candidates) {
      const queue = queues.get(candidate.encodedPath) ?? [];
      queue.push(candidate.index);
      queues.set(candidate.encodedPath, queue);
    }
    return queues;
  }

  private assertTransferSucceeded(result: CommandResult, operation: string): void {
    if (result.truncated) {
      throw new Error(operation + '响应超过 SANDBOX_DOCKER_MAX_TRANSFER_BYTES 限制。');
    }
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, operation));
    }
  }

  private formatCommandFailure(result: CommandResult, operation: string): string {
    const detail = (result.stderr || result.stdout).trim().slice(0, 500);
    let message = operation + '失败，Docker exit code ' + (result.exitCode ?? 'unknown');
    if (detail) {
      message += '：' + detail;
    }
    if (isDockerUnavailableError(detail) || isDockerUnavailableError(message)) {
      message += '（提示：本机 Docker Desktop 或 Docker 服务未启动，请先打开 Docker 并确保 Engine 处于 Running 状态；如无需 Docker 运行，可在任务设置中将权限模式切换为“完全访问权限”。）';
    }
    return message;
  }

  private toFileError(value: unknown): FileOperationError | null {
    if (value === null || value === undefined) return null;
    return typeof value === 'string' && FILE_OPERATION_ERRORS.has(value as FileOperationError)
      ? value as FileOperationError
      : 'invalid_path';
  }
}

async function writeChunk(stream: Writable, chunk: string | Uint8Array): Promise<void> {
  if (stream.destroyed) {
    throw new Error('输入流已关闭。');
  }
  if (stream.write(chunk)) return;

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('输入流已关闭。'));
    };

    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

function encodeBase64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Shell 参数不能包含 NUL 字符。');
  }
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function isSandboxPath(value: string): boolean {
  return value.startsWith('/') && !value.includes('\0');
}

/**
 * 校验 DeepAgents 固定的大工具结果路径。
 * 仅允许 /large_tool_results/ 下的单个文件在 uploadFiles/downloadFiles 中读写；
 * 其它容器根目录路径和路径穿越均拒绝，且该目录不参与用户工作区产物导出。
 */
function normalizeLargeToolResultPath(filePath: string): string | null {
  if (!isSandboxPath(filePath) || filePath.startsWith('//') || filePath.includes('\\')) {
    return null;
  }

  if (filePath.split('/').some(segment => segment === '..')) {
    return null;
  }

  const normalizedPath = path.posix.normalize(filePath);
  return normalizedPath.startsWith(`${DEEPAGENT_LARGE_TOOL_RESULTS_ROOT}/`)
    ? normalizedPath
    : null;
}

function validatePositiveNumber(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(name + ' 必须是大于 0 的数字。');
  }
  return value;
}

/** 本地 Docker 命令超时允许为 0，表示不设置超时。 */
function validateNonNegativeNumber(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(name + ' 必须是大于或等于 0 的数字。');
  }
  return value;
}

function parseEnvironmentNumber(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(name + ' 必须是大于 0 的数字。');
  }
  return parsed;
}

/**
 * 判断错误是否是由于本地 Docker 未启动、Docker 服务未就绪或未安装 Docker 导致的。
 * 覆盖 Windows 命名管道/权限、Linux/macOS 守护进程套接字、连接被拒及 ENOENT 命令未找到等场景。
 */
export function isDockerUnavailableError(errorOrMessage: unknown): boolean {
  if (!errorOrMessage) return false;
  const message = errorOrMessage instanceof Error
    ? `${errorOrMessage.message} ${errorOrMessage.name} ${(errorOrMessage as { code?: string }).code || ''}`
    : String(errorOrMessage);

  return (
    // 命令未找到或 spawn ENOENT
    /ENOENT|command not found|is not recognized as an internal or external command/i.test(message) ||
    // Docker daemon 未运行 / 无法连接 API
    /failed to connect to the docker API/i.test(message) ||
    /daemon is not running/i.test(message) ||
    /is the docker daemon running/i.test(message) ||
    /cannot connect to the docker daemon/i.test(message) ||
    /dockerDesktopLinuxEngine/i.test(message) ||
    // Windows 命名管道不存在或服务未启动
    /open \/\/\.\/pipe\/docker_engine/i.test(message) ||
    /open \/\/\.\/pipe\/dockerDesktopLinuxEngine/i.test(message) ||
    /The system cannot find the file specified/i.test(message) ||
    // Windows 权限提示（通常由于 daemon 未运行导致 pipe 不存在）
    /must be run with elevated privileges to connect/i.test(message) ||
    // Linux/macOS socket 文件不存在或连接被拒绝
    /dial unix .*docker\.sock/i.test(message) ||
    /connect: connection refused/i.test(message) ||
    /error during connect/i.test(message)
  );
}
