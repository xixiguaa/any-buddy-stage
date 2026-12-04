/** 工作区快照、原子写与沙箱产物导出 */
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppService } from '../app-service.js';
import {
  DOCKER_SANDBOX_WORKDIR,
  isAllowedArtifactFile,
  isRuntimeEnvironmentDirectory,
} from '../docker-sandbox-backend.js';
import { ANYBUDDY_DIRNAME, SYSTEM_SKILL_CACHE_DIRNAME } from './skill-paths.js';
import type { DockerSandboxBackendInstance } from './types.js';

/**
 * 递归读取物理工作区目录文件，生成远程沙盒初始化所需的相对路径文件字典
 *
 * @param rootDir 工作区物理根目录
 * @param maxFiles 文件加载上限（防止内存开销过大）
 * @param maxFileSize 单文件读取最大体积限制（默认 2MB）
 */
export type WorkspaceFileSnapshot = Record<string, Uint8Array>;

export type SandboxArtifactBackend = Pick<DockerSandboxBackendInstance, 'downloadWorkspaceFiles'> & {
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

/** 沙箱向宿主机提交成果时使用的显式变更清单路径 */
export const SANDBOX_FILE_CHANGE_MANIFEST = '/.anybuddy-file-changes.json';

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
    `.${path.basename(filePath)}.anybuddy-${randomUUID()}.tmp`,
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

export async function loadInitialWorkspaceFiles(rootDir: string, maxFiles = 2000, maxFileSize = 2 * 1024 * 1024): Promise<WorkspaceFileSnapshot> {
  const initialFiles: WorkspaceFileSnapshot = {};
  const ignoredDirs = new Set(['node_modules', '.git', 'out', 'dist', '.vite', '.tmp-tests', 'userData', 'brain', ANYBUDDY_DIRNAME, '.culclaw', SYSTEM_SKILL_CACHE_DIRNAME]);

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
              || entry.name === '.anybuddy-inputs')
          ) {
            await walk(fullPath);
          }
        } else if (entry.isFile()) {
          try {
            const fileStat = await stat(fullPath);
            const relative = path.relative(rootDir, fullPath).replace(/\\/g, '/');
            // 上传附件允许达到应用的 50 MB 单文件上限，不能沿用普通工作区文件的 2 MB 限制。
            const fileSizeLimit = relative.startsWith('.anybuddy-inputs/')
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
  const ignoredDirs = new Set(['node_modules', '.git', 'out', 'dist', '.vite', '.tmp-tests', 'userData', 'brain', ANYBUDDY_DIRNAME, '.culclaw', SYSTEM_SKILL_CACHE_DIRNAME]);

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
              || entry.name === '.anybuddy-inputs')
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

export async function recordLocalWorkspaceOutputs(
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
