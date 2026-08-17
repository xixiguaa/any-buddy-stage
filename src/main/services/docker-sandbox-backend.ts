import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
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

/** 判断文件是否属于可以从沙箱导出的用户产物。 */
export function isAllowedArtifactFile(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const pathSegments = normalizedPath.split('/').filter(Boolean);
  if (pathSegments.some(segment => IGNORED_ARTIFACT_DIRECTORIES.has(segment))) {
    return false;
  }

  const fileName = pathSegments.at(-1)?.toLowerCase();
  if (!fileName || IGNORED_ARTIFACT_FILES.has(fileName)) {
    return false;
  }

  return true;
}

const FILE_OPERATION_ERRORS = new Set<FileOperationError>([
  'file_not_found',
  'permission_denied',
  'is_directory',
  'invalid_path',
]);

// 默认限制单条 Docker 命令执行时长，避免异常命令无限占用运行资源。
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS = 3;
const DEFAULT_DOCKER_IMAGE = 'nikolaik/python-nodejs:python3.12-nodejs22-slim';
const DOCKER_IMAGES_BY_TYPE = {
  node: 'node:22-slim',
  python: 'python:3.12-slim',
  combined: DEFAULT_DOCKER_IMAGE,
} as const;
/** Docker 沙箱中唯一允许读写用户工作区文件的真实目录。 */
export const DOCKER_SANDBOX_WORKDIR = '/workspace';
/**
 * DeepAgents 固定使用的过大工具结果临时目录。
 * 当工具返回值超过内部阈值时，DeepAgents 会写入
 * `/large_tool_results/<sanitizedToolCallId>.txt`，并在对话中只保留该文件引用。
 * 此目录不是用户工作区产物，不能映射到宿主机或参与运行结束后的产物同步。
 */
const DEEPAGENT_LARGE_TOOL_RESULTS_ROOT = '/large_tool_results';
/** 跨运行保留技能凭证的 Docker 命名卷，不映射到宿主工作区。 */
const SKILL_ENV_VOLUME_NAME = 'stclaw-skill-env';
const SKILL_ENV_DIRECTORY = '/run/stclaw/skill-env';
const SKILL_ENV_HELPER_DIRECTORY = '/tmp/stclaw-bin';
const GLOBAL_SANDBOX_ID = 'global';
const GLOBAL_CONTAINER_NAME = 'stclaw-sandbox-global';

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
  signal?: AbortSignal;
  maxConcurrentDockerCommands?: number;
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

function parseDockerImageType(value: string | undefined): DockerImageType | undefined {
  const imageType = value?.trim().toLowerCase();
  if (!imageType) return undefined;
  if (imageType === 'node' || imageType === 'python' || imageType === 'combined') {
    return imageType;
  }
  throw new Error('SANDBOX_DOCKER_IMAGE_TYPE 仅支持 node、python 或 combined。');
}

function resolveDockerImage(imageType: DockerImageType | undefined, image: string | undefined): string {
  if (image?.trim()) return image.trim();
  if (imageType) return DOCKER_IMAGES_BY_TYPE[imageType];
  return DEFAULT_DOCKER_IMAGE;
}

/** 使用稳定短哈希区分宿主机上名称相同的不同工作区。 */
export function resolveDockerWorkspaceDirectoryName(workspaceName: string, workspaceId?: string): string {
  const normalizedName = workspaceName.trim();
  const normalizedId = workspaceId?.trim();
  return normalizedId
    ? `${normalizedName}--${createHash('sha256').update(normalizedId).digest('hex').slice(0, 10)}`
    : normalizedName;
}

/** 将工作区身份转换为容器内唯一且可预测的文件夹路径。 */
export function resolveContainerWorkspacePath(workspaceName: string, workspaceId?: string): string {
  const normalizedName = workspaceName.trim();
  const folderName = resolveDockerWorkspaceDirectoryName(workspaceName, workspaceId);
  if (!normalizedName || normalizedName === '.' || normalizedName === '..' || /[\\/\0]/.test(normalizedName)) {
    throw new Error('工作区名称不能用于 Docker 文件夹：' + workspaceName);
  }
  return path.posix.join(DOCKER_SANDBOX_WORKDIR, folderName);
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
  /** 全部沙箱共享同一个 Docker CLI 并发调度器。 */
  private static readonly commandScheduler = new DockerCommandScheduler();

  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxTransferBytes: number;
  private readonly dockerImage: string;
  private readonly signal?: AbortSignal;
  private readonly containerName: string;
  private containerWorkdir = DOCKER_SANDBOX_WORKDIR;
  private workspaceName?: string;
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
    DockerSandboxBackend.commandScheduler.configure(
      validatePositiveNumber(
        options.maxConcurrentDockerCommands ?? DEFAULT_MAX_CONCURRENT_DOCKER_COMMANDS,
        'maxConcurrentDockerCommands',
      ),
    );
    this.id = options.sandboxId ?? 'global-' + randomUUID();
    this.containerName = this.id === GLOBAL_SANDBOX_ID
      ? GLOBAL_CONTAINER_NAME
      // 运行 ID 已唯一，使用稳定名称以便创建命令中止后仍能定位并清理容器。
      : 'stclaw-sandbox-' + this.id;
    if (options.workspaceName) {
      this.setWorkspaceName(options.workspaceName, options.workspaceId);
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
   * 为单次运行创建独立 Docker 会话，避免不同任务因共享工作目录和全局租约相互阻塞。
   */
  static async createRunSandbox(
    runId: string,
    workspaceName: string,
    workspaceId?: string,
    signal?: AbortSignal,
  ) {
    const sandboxId = 'run-' + createHash('sha256').update(runId).digest('hex').slice(0, 16);
    const backend = await DockerSandboxBackend.fromEnvironment(undefined, process.env, {
      sandboxId,
      workspaceName,
      workspaceId,
      signal,
    });

    try {
      await backend.start();
      DockerSandboxBackend.runSandboxBackends.add(backend);
      let released = false;
      return {
        backend,
        release: async () => {
          if (released) return;
          released = true;
          DockerSandboxBackend.runSandboxBackends.delete(backend);
          await backend.close();
        },
      };
    } catch (error) {
      await backend.close();
      throw error;
    }
  }

  /** 预热全局沙箱，确保调用方返回时容器已完成创建。 */
  static async prewarmGlobalSandbox(): Promise<void> {
    const lease = await DockerSandboxBackend.acquireGlobalSandbox();
    await lease.release();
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

  /** 从 stclaw.ini 或环境变量读取本地 Docker 配置。 */
  static async fromEnvironment(
    iniPath?: string,
    environment: Record<string, string | undefined> = process.env,
    options: Pick<DockerSandboxBackendOptions, 'sandboxId' | 'workspaceName' | 'workspaceId' | 'signal'> = {},
  ): Promise<DockerSandboxBackend> {
    const iniConfig = await readSandboxIni(iniPath);
    const getConf = (key: string): string | undefined => environment[key]?.trim() || iniConfig[key]?.trim();

    return new DockerSandboxBackend({
      timeoutMs: parseNonNegativeEnvironmentNumber(
        getConf('SANDBOX_DOCKER_TIMEOUT_MS') ?? getConf('SANDBOX_TIMEOUT_MS'),
        DEFAULT_TIMEOUT_MS,
        'SANDBOX_DOCKER_TIMEOUT_MS',
      ),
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
      dockerImage: getConf('SANDBOX_DOCKER_IMAGE') || undefined,
      dockerImageType: parseDockerImageType(getConf('SANDBOX_DOCKER_IMAGE_TYPE')),
      sandboxId: options.sandboxId,
      workspaceName: options.workspaceName,
      workspaceId: options.workspaceId,
      signal: options.signal,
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
  async useWorkspace(workspaceName: string, workspaceId?: string): Promise<void> {
    this.setWorkspaceName(workspaceName, workspaceId);
    await this.ensureContainer();
    await this.ensureWorkspaceDirectory();
  }

  /** 返回当前租约对应的容器真实工作区根目录。 */
  getContainerWorkspaceRoot(): string {
    return this.containerWorkdir;
  }

  /** 每轮任务上传前清空工作目录，保留容器及其已安装运行环境。 */
  async resetWorkspace(): Promise<void> {
    await this.ensureContainer();
    if (this.workspaceName) {
      await this.ensureWorkspaceDirectory();
    }
    const result = await this.runDocker(
      this.buildDockerExecArgs('find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'),
    );
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '重置 Docker 工作目录'));
    }
  }

  /** 删除当前 Docker 工作区目录，不影响宿主机上的物理工作区。 */
  async removeWorkspaceDirectory(): Promise<void> {
    if (!this.workspaceName) {
      throw new Error('未指定需要删除的 Docker 工作区。');
    }

    await this.ensureContainer();
    const result = await this.runDocker(
      this.buildDockerExecArgsAt(DOCKER_SANDBOX_WORKDIR, 'rm -rf -- ' + shellQuote(this.containerWorkdir)),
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
      files: result.files.flatMap(file => {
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
      this.buildDockerExecArgs('find . -type f -print0'),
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
      const containerId = this.containerId ?? (this.id === GLOBAL_SANDBOX_ID
        ? undefined
        : await this.findContainerId(true, true).catch(() => undefined));
      if (containerId) {
        const shouldReuseContainer = this.id === GLOBAL_SANDBOX_ID;
        const result = await this.runDocker(
          shouldReuseContainer ? ['stop', containerId] : ['rm', '-f', containerId],
          undefined,
          this.maxOutputBytes,
          true,
          true,
        );
        if (result.exitCode !== 0) {
          throw new Error(this.formatCommandFailure(result, shouldReuseContainer ? '停止 Docker 容器' : '清理 Docker 容器'));
        }
      }
    } catch (error) {
      console.warn('[DockerSandbox] 清理本地 Docker 沙箱失败:', error);
    } finally {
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
    return virtualPath ? path.posix.join(this.containerWorkdir, virtualPath.slice(1)) : null;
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
    const targetSkillCacheRoot = `${this.containerWorkdir}/.system-skill-cache/`;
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

    return normalizedCommand;
  }

  /** 确保当前工作区目录已创建，避免首次租约执行时工作目录不存在。 */
  private async ensureWorkspaceDirectory(): Promise<void> {
    const result = await this.runDocker(
      this.buildDockerExecArgsAt(DOCKER_SANDBOX_WORKDIR, 'mkdir -p ' + shellQuote(this.containerWorkdir)),
    );
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '创建 Docker 工作区目录'));
    }
  }

  private setWorkspaceName(workspaceName: string, workspaceId?: string): void {
    this.workspaceName = workspaceName.trim();
    this.containerWorkdir = resolveContainerWorkspacePath(this.workspaceName, workspaceId);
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
      'stclaw.sandbox.id=' + this.id,
      '--mount',
      'type=volume,src=' + SKILL_ENV_VOLUME_NAME + ',dst=' + SKILL_ENV_DIRECTORY,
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
      '{{ index .Config.Labels "stclaw.sandbox.id" }}',
      containerId,
    ]);
    if (result.exitCode !== 0) {
      throw new Error(this.formatCommandFailure(result, '校验固定 Docker 容器标签'));
    }

    if (result.stdout.trim() !== GLOBAL_SANDBOX_ID) {
      throw new Error(
        '固定 Docker 容器 ' + this.containerName
        + ' 的 stclaw.sandbox.id 标签不是 global，拒绝复用、启动或停止该容器。',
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
      'mkdir -p ' + shellQuote(this.containerWorkdir) + ' ' + shellQuote(SKILL_ENV_DIRECTORY) + ' ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY),
      "cat > " + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/stclaw-set-env') + " <<'EOF'",
      '#!/bin/sh',
      'set -eu',
      'if [ "$#" -ne 2 ]; then echo "usage: stclaw-set-env NAME VALUE" >&2; exit 2; fi',
      'key="$1"',
      'value="$2"',
      'case "$key" in "" | [0-9]* | *[!A-Za-z0-9_]*) echo "invalid environment variable name" >&2; exit 2 ;; esac',
      "if printf '%s' \"$value\" | grep -q '[[:cntrl:]]'; then echo \"environment variable value contains control characters\" >&2; exit 2; fi",
      'directory=' + shellQuote(SKILL_ENV_DIRECTORY),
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
      'chmod 700 ' + shellQuote(SKILL_ENV_HELPER_DIRECTORY + '/stclaw-set-env'),
      'while :; do sleep 3600; done',
    ].join('\n');
  }

  /** 每个 Docker 命令开始前加载持久化凭证，使新容器也可直接复用配置。 */
  private loadPersistentSkillEnvironment(command: string): string {
    return [
      'export PATH=' + shellQuote(SKILL_ENV_HELPER_DIRECTORY) + ':$PATH',
      'for env_file in ' + shellQuote(SKILL_ENV_DIRECTORY) + '/*.env; do',
      '  [ -f "$env_file" ] || continue',
      '  . "$env_file"',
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
    if (/failed to connect to the docker API|dockerDesktopLinuxEngine|daemon is not running/i.test(detail)) {
      message += '（提示：本机 Docker Desktop 或 Docker Daemon 未启动，请先打开 Docker 并确保 Engine 处于 Running 状态。）';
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

/** 解析允许使用 0 关闭超时的 Docker 超时配置。 */
function parseNonNegativeEnvironmentNumber(
  value: string | undefined,
  fallback: number,
  name: string,
): number {
  if (!value?.trim()) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'none' || normalized === 'unlimited' || normalized === 'infinite') {
    return 0;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(name + ' 必须是大于或等于 0 的数字。');
  }
  return parsed;
}
