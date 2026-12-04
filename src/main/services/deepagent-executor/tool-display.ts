/**
 * 工具调用语义图标与中文展示文案生成工具
 * 统一为 tool_called / tool_result 事件生成前端可消费的 icon 与 display_title
 */
import path from 'node:path';

/** 前端可识别的语义化工具图标类型 */
export type ToolIconType =
  | 'skill'
  | 'file_read'
  | 'file_write'
  | 'file_edit'
  | 'folder'
  | 'search'
  | 'terminal'
  | 'todo'
  | 'globe'
  | 'subagent'
  | 'question'
  | 'tool';

export type ToolDisplayPhase = 'calling' | 'completed';

/** 截断超长文本，避免单行工具条标题过长 */
function truncateText(value: string, maxLength = 56): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLength) {
    return compact;
  }
  return `${compact.slice(0, maxLength - 1)}…`;
}

/** 提取文件路径参数 */
function extractFilePathArg(args?: Record<string, unknown>): string {
  if (!args) return '';
  const candidate =
    args.TargetFile ??
    args.path ??
    args.filePath ??
    args.file_path ??
    args.file ??
    args.filepath ??
    args.AbsolutePath ??
    args.absolute_path ??
    args.filename ??
    args.DirectoryPath ??
    args.SearchPath;
  return typeof candidate === 'string' ? candidate.trim() : '';
}

/**
 * 识别路径是否属于技能目录文件（兼容虚拟缓存路径、全局技能目录路径与 SKILL.md 路径）
 */
function extractSkillFileMatch(filePath: string): { skillId: string; fileName: string } | null {
  if (!filePath) return null;
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const skillDirMatch = /(?:^|\/)(?:\.system-skill-cache|skills)\/([^/]+)\/(.+)$/i.exec(normalizedPath);
  if (skillDirMatch) {
    return {
      skillId: skillDirMatch[1],
      fileName: extractBasename(skillDirMatch[2]) || skillDirMatch[2],
    };
  }
  const skillMdMatch = /(?:^|\/)([^/]+)\/(SKILL\.md)$/i.exec(normalizedPath);
  if (skillMdMatch) {
    return {
      skillId: skillMdMatch[1],
      fileName: skillMdMatch[2],
    };
  }
  return null;
}

/** 提取路径末尾文件名 */
function extractBasename(filePath: string): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized || normalized === '/') return '';
  return path.posix.basename(normalized) || normalized;
}

/** 提取 URL 展示域名或简短链接 */
function extractUrlLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname + (parsed.pathname && parsed.pathname !== '/' ? truncateText(parsed.pathname, 24) : '');
  } catch {
    return truncateText(trimmed, 48);
  }
}

/**
 * 根据工具名称、参数与阶段生成统一的图标类型与中文展示标题
 *
 * @param toolName 工具名称
 * @param args 工具调用参数
 * @param phase 调用阶段（calling 调用中 / completed 已完成）
 */
export function buildToolDisplayMeta(
  toolName: string,
  args?: Record<string, unknown>,
  phase: ToolDisplayPhase = 'calling',
): { icon: ToolIconType; display_title: string } {
  const normalizedName = toolName.toLowerCase();
  const isCalling = phase === 'calling';
  const filePath = extractFilePathArg(args);
  const fileName = extractBasename(filePath);

  // 1. 技能读取优先匹配（/.system-skill-cache/<skillId>/...、/skills/<skillId>/... 或 <skillId>/SKILL.md）
  if ((normalizedName.includes('read') || normalizedName.includes('view')) && filePath) {
    const skillMatch = extractSkillFileMatch(filePath);
    if (skillMatch) {
      return {
        icon: 'skill',
        display_title: isCalling
          ? `正在读取 ${skillMatch.skillId} 技能中的 ${skillMatch.fileName}`
          : `已读取 ${skillMatch.skillId} 技能中的 ${skillMatch.fileName}`,
      };
    }
  }

  // 2. 读取文件
  if (normalizedName === 'read_file' || normalizedName.includes('view') || normalizedName === 'read') {
    const target = fileName || '文件内容';
    return {
      icon: 'file_read',
      display_title: isCalling ? `正在读取文件 ${target}` : `已读取文件 ${target}`,
    };
  }

  // 3. 写入 / 新建文件
  if (normalizedName.includes('write_file') || normalizedName.includes('create_file') || normalizedName === 'write') {
    const target = fileName || '文件';
    return {
      icon: 'file_write',
      display_title: isCalling ? `正在写入文件 ${target}` : `已写入文件 ${target}`,
    };
  }

  // 4. 编辑 / 修改文件
  if (normalizedName.includes('edit') || normalizedName.includes('replace')) {
    const target = fileName || '文件';
    return {
      icon: 'file_edit',
      display_title: isCalling ? `正在编辑文件 ${target}` : `已编辑文件 ${target}`,
    };
  }

  // 5. 浏览目录
  if (normalizedName === 'ls' || normalizedName.includes('list_dir')) {
    const dirLabel = !filePath || filePath === '/' || filePath === '.'
      ? '工作区根目录'
      : truncateText(filePath.replace(/\\/g, '/'), 42);
    return {
      icon: 'folder',
      display_title: isCalling ? `正在查看目录 ${dirLabel}` : `已查看目录 ${dirLabel}`,
    };
  }

  // 6. 文件查找 (glob / find)
  if (normalizedName === 'glob' || normalizedName.includes('find')) {
    const pattern = typeof args?.pattern === 'string'
      ? args.pattern
      : typeof args?.Pattern === 'string'
        ? args.Pattern
        : filePath;
    const label = pattern ? truncateText(pattern, 42) : '工作区文件';
    return {
      icon: 'search',
      display_title: isCalling ? `正在查找文件 ${label}` : `已完成文件查找 ${label}`,
    };
  }

  // 7. 内容检索 (grep)
  if (normalizedName.includes('grep')) {
    const pattern = typeof args?.pattern === 'string'
      ? args.pattern
      : typeof args?.Query === 'string'
        ? args.Query
        : typeof args?.query === 'string'
          ? args.query
          : '';
    const label = pattern ? `"${truncateText(pattern, 36)}"` : '关键词';
    return {
      icon: 'search',
      display_title: isCalling ? `正在检索内容 ${label}` : `已完成内容检索 ${label}`,
    };
  }

  // 8. 终端 / 脚本执行
  if (
    normalizedName === 'execute' ||
    normalizedName.includes('command') ||
    normalizedName.includes('bash') ||
    normalizedName.includes('shell') ||
    normalizedName === 'cmd'
  ) {
    const rawCmd = typeof args?.command === 'string'
      ? args.command
      : typeof args?.CommandLine === 'string'
        ? args.CommandLine
        : '';
    const cmdSummary = rawCmd ? truncateText(rawCmd, 56) : '系统命令';
    return {
      icon: 'terminal',
      display_title: isCalling ? `正在执行命令 ${cmdSummary}` : `已执行命令 ${cmdSummary}`,
    };
  }

  // 9. 任务清单更新 (write_todos)
  if (normalizedName.includes('todo')) {
    const todos = Array.isArray(args?.todos) ? args.todos : undefined;
    const countSuffix = todos ? `（${todos.length} 项）` : '';
    return {
      icon: 'todo',
      display_title: isCalling ? `正在更新任务清单${countSuffix}` : `已更新任务清单${countSuffix}`,
    };
  }

  // 10. 联网搜索 (web_search)
  if (normalizedName === 'web_search' || normalizedName.includes('search')) {
    const query = typeof args?.query === 'string'
      ? args.query
      : typeof args?.Query === 'string'
        ? args.Query
        : '';
    const queryLabel = query ? `"${truncateText(query, 40)}"` : '相关信息';
    return {
      icon: 'search',
      display_title: isCalling ? `正在联网搜索 ${queryLabel}` : `已完成联网搜索 ${queryLabel}`,
    };
  }

  // 11. 网页读取 (read_web_page)
  if (normalizedName === 'read_web_page' || normalizedName.includes('web') || normalizedName.includes('url')) {
    const rawUrl = typeof args?.url === 'string'
      ? args.url
      : typeof args?.Url === 'string'
        ? args.Url
        : '';
    const urlLabel = rawUrl ? extractUrlLabel(rawUrl) : '网页内容';
    return {
      icon: 'globe',
      display_title: isCalling ? `正在读取网页 ${urlLabel}` : `已读取网页 ${urlLabel}`,
    };
  }

  // 12. 向用户补充提问 (ask_user_question)
  if (normalizedName === 'ask_user_question') {
    const questions = Array.isArray(args?.questions) ? args.questions : undefined;
    const countSuffix = questions && questions.length > 0 ? `（${questions.length} 个问题）` : '';
    return {
      icon: 'question',
      display_title: isCalling ? `正在等待用户补充信息${countSuffix}` : `已获取用户补充信息${countSuffix}`,
    };
  }

  // 13. 子 Agent 委派 (task)
  if (normalizedName === 'task' || normalizedName.endsWith('task')) {
    const member = typeof args?.subagent_type === 'string'
      ? args.subagent_type
      : typeof args?.name === 'string'
        ? args.name
        : '专家';
    return {
      icon: 'subagent',
      display_title: isCalling ? `正在委派专家 ${member} 执行子任务` : `专家 ${member} 已完成子任务`,
    };
  }

  // 13. 通用工具 / MCP 工具兜底
  return {
    icon: 'tool',
    display_title: isCalling ? `正在调用工具 ${toolName}` : `已调用工具 ${toolName}`,
  };
}
