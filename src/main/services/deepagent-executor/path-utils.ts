/** 思维链剥离、沙箱路径映射与宿主机路径脱敏 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  DOCKER_SANDBOX_WORKDIR,
  isAllowedArtifactFile,
} from '../docker-sandbox-backend.js';

/**
 * 将正文中的 <think>...</think> 思维链与可见回复文本拆分出来。
 * 兼容流式分块中尚未闭合的 <think> 标签，供前端实时展开展示思考过程。
 */
export function splitThinkingAndContent(raw: string): {
  thinking: string;
  content: string;
  isThinkingOpen: boolean;
} {
  if (!raw) {
    return { thinking: '', content: '', isThinkingOpen: false };
  }

  const thinkingParts: string[] = [];
  let visibleRaw = raw.replace(/<think\b[^>]*>([\s\S]*?)<\/think\s*>/gi, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed) {
      thinkingParts.push(trimmed);
    }
    return '';
  });

  // 检查末尾是否存在尚未闭合的 <think> 标签（流式输出思考阶段）
  let isThinkingOpen = false;
  visibleRaw = visibleRaw.replace(/<think\b[^>]*>([\s\S]*)$/gi, (_full, inner: string) => {
    isThinkingOpen = true;
    const trimmed = inner.trim();
    if (trimmed) {
      thinkingParts.push(trimmed);
    }
    return '';
  });

  // 兼容只有不完整起始标签的情况
  if (/<think\b[^>]*$/i.test(visibleRaw)) {
    isThinkingOpen = true;
    visibleRaw = visibleRaw.replace(/<think\b[^>]*$/gi, '');
  }

  // 流式分块可能将 <think> 标签切开，暂时隐藏标签前缀，等下一块到达后再统一处理。
  const cleanedContent = visibleRaw.replace(/<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i, '').trim();
  return {
    thinking: thinkingParts.join('\n\n').trim(),
    content: cleanedContent,
    isThinkingOpen,
  };
}

/**
 * 移除推理模型（如 DeepSeek-R1、Qwen-Reasoning 等）意外写入正文的 <think> 块，避免思维链进入消息流与持久化记录。
 */
export function stripThinkingContent(content: string): string {
  return splitThinkingAndContent(content).content;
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
 * 获取 Windows 绝对路径中的盘符字母（小写）
 * 
 * @param absolutePath 绝对路径
 * @returns 盘符字母小写（如 'c'、'd'），若无盘符则返回空字符串
 */
export function getDriveLetter(absolutePath: string): string {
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
export function isSameDrive(a: string, b: string): boolean {
  const driveA = getDriveLetter(a);
  const driveB = getDriveLetter(b);
  if (!driveA || !driveB) return false;
  return driveA === driveB;
}
