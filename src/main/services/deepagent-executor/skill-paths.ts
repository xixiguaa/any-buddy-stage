/** 全局技能路径、虚拟路径守卫与技能镜像到 backend */
import { FilesystemBackend, LocalShellBackend } from 'deepagents/node';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_DIR_NAME } from '../../../shared/constants.js';
import { isRuntimeEnvironmentDirectory } from '../docker-sandbox-backend.js';
import type { DockerSandboxBackendInstance } from './types.js';

/** 应用全局配置/数据目录名称 */
export const ANYBUDDY_DIRNAME = CONFIG_DIR_NAME;
/** 系统技能缓存目录名称 */
export const SYSTEM_SKILL_CACHE_DIRNAME = '.system-skill-cache';
/** 全局技能存储子目录名称 */
const GLOBAL_SKILLS_DIRNAME = 'skills';

/**
 * 获取系统用户全局技能存储根目录
 * 优先使用 ~/.anybuddy/skills（内置与导入技能写入位置），若不存在则回退兼容 ~/.anybuddy/cache/skills
 */
export function getGlobalSkillsRoot() {
  const primarySkillsRoot = path.join(os.homedir(), ANYBUDDY_DIRNAME, GLOBAL_SKILLS_DIRNAME);
  if (existsSync(primarySkillsRoot)) {
    return primarySkillsRoot;
  }
  const cacheSkillsRoot = path.join(os.homedir(), ANYBUDDY_DIRNAME, 'cache', GLOBAL_SKILLS_DIRNAME);
  if (existsSync(cacheSkillsRoot)) {
    return cacheSkillsRoot;
  }
  return primarySkillsRoot;
}

/**
 * 清理工作区内遗留的历史技能缓存目录（.system-skill-cache），净化用户工作区并释放磁盘空间
 * 
 * @param rootDir 工作区物理根路径
 */
export async function cleanupLegacyWorkspaceSkillCache(rootDir: string): Promise<void> {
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
export function installWorkspaceSkillVirtualPathGuard(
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
 * 将全局 Skill 直接镜像到远程沙盒，避免默认权限模式在物理工作区创建技能缓存。
 *
 * @param backend 当前运行独立的本地 Docker 沙箱后端
 * @param sourceSkillDir 全局 Skill 源目录
 * @param skillId Skill 标识
 * @returns 沙盒内 Skill 目录路径；同步失败时返回 null
 */
export async function mirrorSkillIntoRemoteSandboxBackend(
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
 * 将全局技能镜像同步到后端工作区根目录下的 `.system-skill-cache` 目录中
 * 
 * @param backendRootDir 后端运行根目录
 * @param sourceSkillDir 技能源目录绝对路径
 * @param skillId 技能 ID
 * @returns 缓存目录物理路径，同步失败时返回 null
 */
export async function mirrorSkillIntoBackend(backendRootDir: string, sourceSkillDir: string, skillId: string): Promise<string | null> {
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
