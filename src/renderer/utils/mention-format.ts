/**
 * 输入框与消息气泡通用的 Mention（@文件 / /技能）序列化与解析工具
 * 协议格式对齐 AiUserMessage.vue：
 * - 文件：@[文件名](file:相对路径) 或 @[文件名](file)
 * - 技能：@[技能名](skill)
 */

export const MENTION_PATTERN = /@\[([^\]\r\n]+)\]\\?\((file(?::[^\\)\r\n]*)?|skill)\\?\)/g

/** 消息文本解析后的分段类型 */
export type MentionSegment =
  | { type: 'text'; text: string }
  | { type: 'file'; name: string; path: string }
  | { type: 'skill'; name: string }

/** 常见图片文件扩展名集合 */
const IMAGE_EXTENSION_SET = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico'])

/** 对插入 innerHTML 的字符串进行 HTML 字符转义，防止 XSS */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, char => (
    {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[char] as string
  ))
}

/** 判断文件名或路径是否为常见图片类型 */
export function isImageExtension(nameOrPath: string): boolean {
  const ext = nameOrPath.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXTENSION_SET.has(ext)
}

/** 将文件引用序列化为标准 Markdown Mention 标记 */
export function serializeFileMention(name: string, relativePath?: string): string {
  return relativePath ? `@[${name}](file:${relativePath})` : `@[${name}](file)`
}

/** 将技能引用序列化为标准 Markdown Mention 标记 */
export function serializeSkillMention(name: string): string {
  return `@[${name}](skill)`
}

/**
 * 将包含 @[...](file:...) 与 @[...](skill) 的文本解析为有序片段数组
 */
export function parseMentionSegments(content: string): MentionSegment[] {
  const segments: MentionSegment[] = []
  const source = content || ''
  const pattern = new RegExp(MENTION_PATTERN.source, 'g')
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = pattern.exec(source)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', text: source.slice(lastIndex, match.index) })
    }

    const mentionName = match[1]
    const mentionMeta = match[2]
    if (mentionMeta === 'skill') {
      segments.push({
        type: 'skill',
        name: mentionName,
      })
    } else {
      const filePath = mentionMeta.startsWith('file:')
        ? mentionMeta.slice('file:'.length)
        : mentionName
      segments.push({
        type: 'file',
        name: mentionName,
        path: filePath || mentionName,
      })
    }

    lastIndex = pattern.lastIndex
  }

  if (lastIndex < source.length) {
    segments.push({ type: 'text', text: source.slice(lastIndex) })
  }

  return segments
}

/** 从文本中提取全部行内引用的技能名称（去重） */
export function extractMentionedSkillNames(content: string): string[] {
  const names = new Set<string>()
  for (const segment of parseMentionSegments(content)) {
    if (segment.type === 'skill' && segment.name) {
      names.add(segment.name)
    }
  }
  return Array.from(names)
}

/** 将包含 Mention 标记的文本转为可读纯文本（用于生成任务标题） */
export function formatMentionTextForTitle(content: string): string {
  return parseMentionSegments(content)
    .map(segment => (segment.type === 'text' ? segment.text : segment.name))
    .join('')
}
