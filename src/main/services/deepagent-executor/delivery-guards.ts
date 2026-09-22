/** 交付判定：文件写入、视频生成、技能配置问题与审批挂起识别 */
import { AgentApprovalPendingError } from '../agent-runtime-types.js';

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
export function isFileWriteTool(toolName: string): boolean {
  return toolName === 'write_file' || toolName === 'edit_file';
}

/** DeepAgents 文件工具成功返回的稳定文本格式。 */
export function isSuccessfulFileWriteResult(content: string): boolean {
  return /^Successfully (?:wrote|replaced)\b/i.test(content.trim());
}

/**
 * 判断抛出的错误是否属于等待人工确认挂起（AgentApprovalPendingError）
 * 
 * @param error 捕获到的错误实例或数据
 * @returns 是否属于等待审批错误
 */
export function isApprovalPendingError(error: unknown): boolean {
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
