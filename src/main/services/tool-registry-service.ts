import type { ClarificationAnswer, ClarificationQuestion, UserClarificationPayload } from '../../shared/types.js'
import type { AppService } from './app-service.js'
import type { AgentToolCall, ToolDefinition, ToolExecutionContext, ToolExecutionResult } from './agent-runtime-types.js'
import { z } from 'zod'

// Tavily AI 请求超时时间 (15 秒)
const SEARCH_TIMEOUT_MS = 15000

/** 规范化后的单个搜索结果项 */
type SearchResultItem = {
  title: string
  url: string
  snippet: string
  sourceTime: string | null
}

/** Tavily AI Search 响应单项结构 */
type TavilySearchItem = {
  title?: string
  url?: string
  content?: string
  raw_content?: string | null
  score?: number
  published_date?: string | null
}

/** Tavily AI Search 响应整体结构 */
type TavilySearchResponse = {
  query?: string
  answer?: string | null
  results?: TavilySearchItem[]
}

/** Tavily AI Extract 响应单项结构 */
type TavilyExtractItem = {
  url?: string
  title?: string
  raw_content?: string
  content?: string
  images?: string[]
  favicon?: string
}

/** Tavily AI Extract 响应整体结构 */
type TavilyExtractResponse = {
  results?: TavilyExtractItem[]
  failed_results?: Array<{ url: string; error: string }>
  data?: TavilyExtractItem[]
}

/** 规范化搜索查询关键词：若参数为空则退回使用任务标题作为关键词 */
function normalizeSearchQuery(value: unknown, fallback: string) {
  if (typeof value !== 'string') {
    return fallback
  }

  const trimmed = value.trim()
  return trimmed || fallback
}

/** 规范化域名过滤列表：清洗并转换为小写字符串数组 */
function normalizeDomains(value: unknown) {
  if (!Array.isArray(value)) {
    return []
  }

  return value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
}

/** 规范化最大结果数量：限制在 1 到 10 条之间（默认 5 条） */
function normalizeMaxResults(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 5
  }

  return Math.min(Math.max(Math.floor(value), 1), 10)
}

/** 判断目标 URL 是否符合允许的域名白名单条件 */
function matchesDomainFilter(url: string, domains: string[]) {
  if (domains.length === 0) {
    return true
  }

  try {
    const hostname = new URL(url).hostname.toLowerCase()
    return domains.some(domain => hostname === domain || hostname.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

/** 安全格式化 Error 异常消息 */
function toErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 结算与整理搜索结果：
 * 1. 根据 URL 唯一性进行去重
 * 2. 根据域名白名单过滤
 * 3. 截取最大指定数量，并返回统计审计信息
 */
function finalizeResults(rawResults: SearchResultItem[], domains: string[], maxResults: number) {
  const dedupedResults = rawResults.filter((item, index, list) =>
    list.findIndex(candidate => candidate.url === item.url) === index,
  )
  const filteredResults = dedupedResults.filter(item => matchesDomainFilter(item.url, domains))

  return {
    results: filteredResults.slice(0, maxResults),
    audit: {
      rawCount: rawResults.length,
      dedupedCount: dedupedResults.length,
      filteredCount: dedupedResults.length - filteredResults.length,
    },
  }
}

/**
 * 请求 Tavily Search API (https://api.tavily.com/search) 获取联网搜索结果与 AI 总结
 */
async function searchViaTavily(
  apiKey: string,
  query: string,
  domains: string[],
  maxResults: number,
): Promise<ToolExecutionResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const body: Record<string, unknown> = {
      api_key: apiKey,
      query,
      search_depth: 'basic',
      max_results: maxResults,
      include_answer: true,
    }

    if (domains.length > 0) {
      body.include_domains = domains
    }

    // 调用 Tavily 官方搜索端点
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw new Error(`Tavily 搜索请求失败 (HTTP ${response.status}): ${errText || response.statusText}`)
    }

    const payload = (await response.json()) as TavilySearchResponse
    const rawList = payload.results ?? []

    const rawResults: SearchResultItem[] = rawList
      .filter(item => typeof item.url === 'string' && typeof item.title === 'string')
      .map(item => {
        const snippetContent = typeof item.content === 'string' && item.content.trim()
          ? item.content.trim()
          : item.title!.trim()

        const time = typeof item.published_date === 'string' && item.published_date.trim()
          ? item.published_date.trim()
          : null

        return {
          title: item.title!.trim(),
          url: item.url!,
          snippet: snippetContent,
          sourceTime: time,
        }
      })
      .filter(item => item.title && item.url)

    const { results, audit } = finalizeResults(rawResults, domains, maxResults)
    const summaryHeader = `通过 Tavily AI 成功检索到 ${results.length} 条关于 "${query}" 的网页结果。`
    const answerSnippet = payload.answer ? `\nAI 总结: ${payload.answer}` : ''

    return {
      summary: `${summaryHeader}${answerSnippet}`,
      data: {
        enabled: true,
        provider: 'tavily',
        query,
        domains,
        maxResults,
        answer: payload.answer ?? null,
        results,
        audit,
      },
    }
  } catch (error) {
    const errorMessage = toErrorMessage(error)
    return {
      summary: `Tavily 联网搜索失败: ${errorMessage}`,
      data: {
        enabled: true,
        provider: 'tavily',
        query,
        domains,
        maxResults,
        results: [],
        error: errorMessage,
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * 请求 Tavily Extract API (https://api.tavily.com/extract) 抓取单网页全文并转为干净 Markdown
 */
async function extractViaTavily(
  apiKey: string,
  url: string,
): Promise<ToolExecutionResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const body = {
      api_key: apiKey,
      urls: [url.trim()],
    }

    // 调用 Tavily 官方网页提取端点
    const response = await fetch('https://api.tavily.com/extract', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw new Error(`Tavily 网页抓取失败 (HTTP ${response.status}): ${errText || response.statusText}`)
    }

    const payload = (await response.json()) as TavilyExtractResponse | TavilyExtractItem[]
    
    // 兼容返回格式（对象或数组）
    const items: TavilyExtractItem[] = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.results)
        ? payload.results
        : Array.isArray(payload.data)
          ? payload.data
          : []

    const firstItem = items[0]
    if (!firstItem) {
      // 检查是否有失败记录
      const failed = (!Array.isArray(payload) && payload.failed_results?.[0])
        ? payload.failed_results[0].error
        : '未获取到有效正文'
      throw new Error(`网页正文提取失败: ${failed}`)
    }

    const title = firstItem.title || url
    const content = (firstItem.raw_content || firstItem.content || '').trim()

    return {
      summary: `成功抓取网页「${title}」内容（约 ${content.length} 字符）。`,
      data: {
        enabled: true,
        provider: 'tavily_extract',
        url,
        title,
        content,
      },
    }
  } catch (error) {
    const errorMessage = toErrorMessage(error)
    return {
      summary: `Tavily 网页抓取失败: ${errorMessage}`,
      data: {
        enabled: true,
        provider: 'tavily_extract',
        url,
        error: errorMessage,
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}

/** 判断选项文案是否属于模型多余生成的"其他/自定义"占位项 */
function isCustomLikeOptionLabel(label: string) {
  const normalized = label.trim().toLowerCase()
  return /^(其他|其它|自定义|other|custom)(\s*[（(].*[)）])?$/.test(normalized)
}

/** 规范化反问弹窗的问题列表，补齐 ID 并过滤重复的"其他"选项 */
function normalizeClarificationQuestions(rawQuestions: unknown): ClarificationQuestion[] {
  if (!Array.isArray(rawQuestions)) {
    return []
  }

  return rawQuestions
    .map((item, index): ClarificationQuestion | null => {
      if (!item || typeof item !== 'object') {
        return null
      }
      const record = item as Record<string, unknown>
      const question = typeof record.question === 'string' ? record.question.trim() : ''
      if (!question) {
        return null
      }
      const allowCustom = record.allowCustom !== false
      const multiSelect = Boolean(record.multiSelect)
      const customPlaceholder = typeof record.customPlaceholder === 'string' && record.customPlaceholder.trim()
        ? record.customPlaceholder.trim()
        : undefined
      const rawOptions = Array.isArray(record.options) ? record.options : []
      const options = rawOptions
        .map((opt, optIndex) => {
          if (typeof opt === 'string') {
            const label = opt.trim()
            return label ? { id: `opt_${optIndex + 1}`, label } : null
          }
          if (!opt || typeof opt !== 'object') {
            return null
          }
          const optRecord = opt as Record<string, unknown>
          const label = typeof optRecord.label === 'string' ? optRecord.label.trim() : ''
          if (!label) {
            return null
          }
          const description = typeof optRecord.description === 'string' && optRecord.description.trim()
            ? optRecord.description.trim()
            : undefined
          const id = typeof optRecord.id === 'string' && optRecord.id.trim()
            ? optRecord.id.trim()
            : `opt_${optIndex + 1}`
          return { id, label, ...(description ? { description } : {}) }
        })
        .filter((opt): opt is NonNullable<typeof opt> => Boolean(opt))
        // 前端在 allowCustom !== false 时会自动追加最后一个字母（如 D）的自填项，避免出现重复的"其他"
        .filter(opt => !(allowCustom && isCustomLikeOptionLabel(opt.label)))

      const id = typeof record.id === 'string' && record.id.trim()
        ? record.id.trim()
        : `q${index + 1}`

      return {
        id,
        question,
        multiSelect,
        allowCustom,
        ...(customPlaceholder ? { customPlaceholder } : {}),
        options,
      }
    })
    .filter((item): item is ClarificationQuestion => Boolean(item))
}

/** 将用户提交的多题回答整理为 LLM 易读的中文上下文摘要 */
function formatClarificationSummary(questions: ClarificationQuestion[], answers: ClarificationAnswer[]) {
  const answerById = new Map(answers.map(item => [item.questionId, item]))
  const lines = questions.map((question, index) => {
    const answer = answerById.get(question.id)
    const parts: string[] = []
    if (answer?.selectedOptions?.length) {
      parts.push(answer.selectedOptions.join('、'))
    }
    if (answer?.customText?.trim()) {
      parts.push(`自定义补充：${answer.customText.trim()}`)
    }
    const answerText = parts.length > 0 ? parts.join('；') : '未填写'
    return `${index + 1}. ${question.question}\n   用户选择/补充：${answerText}`
  })
  return `用户已补充以下关键信息，请基于这些明确选择继续回答或执行任务：\n${lines.join('\n')}`
}

/**
 * 项目扩展工具注册与管理服务 (ToolRegistryService)
 * 
 * 核心职责：
 * 1. 注册并维护除 DeepAgents 内置工具（文件系统/Shell）之外的项目拓展工具白名单。
 * 2. 提供 `web_search` 联网搜索工具（基于 Tavily AI Search API）。
 * 3. 提供 `read_web_page` 单网页精读抓取工具（基于 Tavily AI Extract API）。
 * 4. 提供 `ask_user_question` 澄清反问工具（在需求模糊时挂起并弹窗收集用户选择或自定义补充）。
 */
export class ToolRegistryService {
  private readonly tools = new Map<ToolDefinition['name'], ToolDefinition>()

  constructor(private readonly appService: AppService) {
    this.registerBuiltins()
  }

  /** 获取指定名称的已注册工具 */
  getTool(name: AgentToolCall['name']) {
    return this.tools.get(name) ?? null
  }

  /** 获取当前所有已注册的拓展工具列表 */
  listTools() {
    return [...this.tools.values()]
  }

  /**
   * 注册内置的项目扩展工具（包含 `web_search` 网络搜索与 `read_web_page` 网页抓取）
   */
  private registerBuiltins() {
    // 1. 注册 web_search 联网检索工具
    this.register({
      name: 'web_search',
      connectorId: 'web-search',
      description: 'Searches the public web for real-time information, weather, news, documentation, or facts using Tavily AI Search. Returns ranked search results with snippets and an AI-generated summary. Always prefer using these snippets to answer simple factual queries directly.',
      inputSchema: z.object({
        query: z.string().trim().min(1).optional().describe('Search query. Omit to fall back to the current task title.'),
        domains: z.array(z.string().trim().min(1)).max(10).optional().describe('Optional domain allowlist, for example ["openai.com", "github.com"].'),
        maxResults: z.number().int().min(1).max(10).optional().describe('Maximum number of results to return, between 1 and 10.'),
      }).passthrough(),
      requiresApproval: false,
      execute: async (context: ToolExecutionContext, args) => {
        // 1. 校验全局设置：如未开启网络或未启用 webSearch，直接返回不可用提示
        if (!context.settings.networkEnabled || !context.settings.webSearchEnabled) {
          return {
            summary: '联网搜索未开启。请在系统设置中开启“允许访问外部网络”和“允许联网搜索”。',
            data: {
              enabled: false,
              reason: 'network_disabled',
            },
          }
        }

        // 2. 获取 Tavily API Key（优先读取设置项，其次环境变量）
        const tavilyApiKey = (context.settings.tavilyApiKey || process.env.TAVILY_API_KEY || '').trim()
        if (!tavilyApiKey) {
          return {
            summary: 'Tavily API Key 未配置。请前往“系统设置”页面填入 Tavily API Key（可前往 https://tavily.com 免费获取每月 1,000 次调用额度）。',
            data: {
              enabled: false,
              reason: 'missing_tavily_api_key',
              hint: '请在设置中配置 Tavily API Key 后重试。',
            },
          }
        }

        const query = normalizeSearchQuery(args.query, context.task.title)
        const domains = normalizeDomains(args.domains)
        const maxResults = normalizeMaxResults(args.maxResults)

        // 3. 发起 Tavily 搜索请求
        return searchViaTavily(tavilyApiKey, query, domains, maxResults)
      },
    })

    // 2. 注册 read_web_page 单网页内容精读抓取工具
    this.register({
      name: 'read_web_page',
      connectorId: 'web-search',
      description: 'Fetches full-text content from a specific public webpage URL using Tavily AI Extract. CRITICAL RULE: DO NOT use this tool for simple queries (like weather, quick facts, news summaries, or definitions) where web_search snippets are already sufficient. ONLY use this tool when: 1) The user explicitly provides a webpage URL to read/summarize, OR 2) Deep analysis of a long-form article or technical documentation is strictly needed.',
      inputSchema: z.object({
        url: z.string().trim().min(1).describe('The full HTTP or HTTPS URL of the web page to read (e.g. "https://docs.github.com/...").'),
      }).passthrough(),
      requiresApproval: false,
      execute: async (context: ToolExecutionContext, args) => {
        // 1. 校验全局设置
        if (!context.settings.networkEnabled || !context.settings.webSearchEnabled) {
          return {
            summary: '联网功能未开启。请在系统设置中开启“允许访问外部网络”和“允许联网搜索”。',
            data: {
              enabled: false,
              reason: 'network_disabled',
            },
          }
        }

        const rawUrl = typeof args.url === 'string' ? args.url.trim() : ''
        if (!rawUrl || (!rawUrl.startsWith('http://') && !rawUrl.startsWith('https://'))) {
          return {
            summary: '网页读取失败：必须提供以 http:// 或 https:// 开头的合法网页链接。',
            data: {
              enabled: false,
              reason: 'invalid_url',
            },
          }
        }

        // 2. 获取 Tavily API Key
        const tavilyApiKey = (context.settings.tavilyApiKey || process.env.TAVILY_API_KEY || '').trim()
        if (!tavilyApiKey) {
          return {
            summary: 'Tavily API Key 未配置。请前往“系统设置”页面填入 Tavily API Key（可前往 https://tavily.com 免费获取每月 1,000 次调用额度）。',
            data: {
              enabled: false,
              reason: 'missing_tavily_api_key',
              hint: '请在设置中配置 Tavily API Key 后重试。',
            },
          }
        }

        // 3. 发起 Tavily Extract 抓取请求
        return extractViaTavily(tavilyApiKey, rawUrl)
      },
    })

    // 3. 注册 ask_user_question 模糊问题反问补充工具（挂起等待用户在消息内联卡片确认选择或自填）
    this.register({
      name: 'ask_user_question',
      description: 'Ask concise clarification questions via an inline reply card whenever the user request is ambiguous, has conflicting/unclear points, or lacks critical context. Provide clear preset options for each question; the UI automatically displays a custom free-text input row below options, so do NOT include "Other/其他" manually in options unless custom input is disabled. Blocks until the user submits or skips, then returns their answers so you can continue answering in the same turn.',
      inputSchema: z.object({
        title: z.string().trim().min(1).optional().describe('Short card title in Chinese, e.g. "任务确认" or "需要补充信息".'),
        description: z.string().trim().min(1).optional().describe('Brief explanation telling the user why these details help.'),
        questions: z.array(
          z.object({
            id: z.string().trim().min(1).optional().describe('Unique question identifier, e.g. "q1".'),
            question: z.string().trim().min(1).describe('Clear question text to show the user.'),
            multiSelect: z.boolean().optional().describe('Allow selecting multiple options. Defaults to false.'),
            allowCustom: z.boolean().optional().describe('Whether to show the custom free-text input row (default true).'),
            customPlaceholder: z.string().trim().optional().describe('Placeholder for the custom answer input.'),
            options: z.array(
              z.union([
                z.string().trim().min(1),
                z.object({
                  id: z.string().trim().min(1).optional(),
                  label: z.string().trim().min(1).describe('Concise option label.'),
                  description: z.string().trim().optional().describe('Optional short helper description for this option.'),
                }),
              ]),
            ).describe('Recommended preset options.'),
          }),
        ).describe('Clarification questions for the user.'),
      }).loose(),
      requiresApproval: false,
      execute: async (context: ToolExecutionContext, args) => {
        if (!context.requestUserClarification) {
          return {
            summary: '当前运行环境暂不支持交互式弹窗提问，请结合已有上下文做合理假设并直接回答。',
            data: {
              supported: false,
              skipped: true,
            },
          }
        }

        const questions = normalizeClarificationQuestions(args.questions)
        if (questions.length === 0) {
          return {
            summary: '反问参数中缺少有效问题，请直接基于现有信息作答或重新传入合法问题列表。',
            data: {
              invalid: true,
              skipped: true,
            },
          }
        }

        const payload: UserClarificationPayload = {
          approvalType: 'user_clarification',
          title: typeof args.title === 'string' && args.title.trim() ? args.title.trim() : '需要补充一些信息',
          ...(typeof args.description === 'string' && args.description.trim()
            ? { description: args.description.trim() }
            : {}),
          questions,
        }

        console.info('[ask_user_question] 触发反问澄清', {
          taskId: context.task.id,
          runId: context.run.id,
          questionCount: questions.length,
        })

        const result = await context.requestUserClarification(payload)
        if (result.skipped || result.decision === 'rejected') {
          return {
            summary: '用户选择了“跳过，直接回答”。请不要再次弹窗追问相同问题，而是基于常见场景给出清晰假设并直接完成回答。',
            data: {
              skipped: true,
              answers: [],
            },
          }
        }

        const answers = result.answers ?? []
        return {
          summary: formatClarificationSummary(questions, answers),
          data: {
            skipped: false,
            answers,
          },
        }
      },
    })
  }

  /** 内部工具注册入口 */
  private register(tool: ToolDefinition) {
    this.tools.set(tool.name, tool)
  }
}
