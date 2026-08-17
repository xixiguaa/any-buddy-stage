import type { AppService } from './app-service.js'
import type { AgentToolCall, ToolDefinition, ToolExecutionContext, ToolExecutionResult } from './agent-runtime-types.js'
import { z } from 'zod'

// Jina AI 搜索请求超时时间 (10 秒)
const SEARCH_TIMEOUT_MS = 10000

/** 规范化后的单个搜索结果项 */
type SearchResultItem = {
  title: string
  url: string
  snippet: string
  sourceTime: string | null
}

/** Jina AI 官方 API 响应单项结构 */
type JinaSearchItem = {
  title?: string
  url?: string
  content?: string
  description?: string
  snippet?: string
  publishedTime?: string | null
  timestamp?: string | null
  published_date?: string | null
}

/** Jina AI 官方 API 响应整体结构 */
type JinaSearchResponse = {
  code?: number
  status?: number
  data?: JinaSearchItem[]
  results?: JinaSearchItem[]
  readableContent?: string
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
 * 请求 Jina AI Search API (s.jina.ai) 获取搜索结果与正文摘录
 */
async function searchViaJina(
  apiKey: string | undefined,
  query: string,
  domains: string[],
  maxResults: number,
): Promise<ToolExecutionResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Timeout': '10',
    }

    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    // Jina AI Search 官方搜索入口为 https://s.jina.ai/<query>
    const targetUrl = `https://s.jina.ai/${encodeURIComponent(query)}`
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw new Error(`Jina 搜索请求失败 (HTTP ${response.status}): ${errText || response.statusText}`)
    }

    const payload = (await response.json()) as JinaSearchResponse | JinaSearchItem[]

    // 兼容处理不同的响应数据包裹格式 (payload.data / payload.results / payload 数组)
    const rawList: JinaSearchItem[] = Array.isArray(payload)
      ? payload
      : Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.results)
          ? payload.results
          : []

    const rawResults: SearchResultItem[] = rawList
      .filter(item => typeof item.url === 'string' && typeof item.title === 'string')
      .map(item => {
        const snippetContent = typeof item.content === 'string' && item.content.trim()
          ? item.content.trim()
          : typeof item.description === 'string' && item.description.trim()
            ? item.description.trim()
            : typeof item.snippet === 'string' && item.snippet.trim()
              ? item.snippet.trim()
              : item.title!.trim()

        const time = (typeof item.publishedTime === 'string' && item.publishedTime.trim())
          ? item.publishedTime.trim()
          : (typeof item.timestamp === 'string' && item.timestamp.trim())
            ? item.timestamp.trim()
            : (typeof item.published_date === 'string' && item.published_date.trim())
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
    const summaryHeader = `通过 Jina AI 成功检索到 ${results.length} 条关于 "${query}" 的网页结果。`

    return {
      summary: summaryHeader,
      data: {
        enabled: true,
        provider: 'jina',
        query,
        domains,
        maxResults,
        results,
        audit,
      },
    }
  } catch (error) {
    const errorMessage = toErrorMessage(error)
    return {
      summary: `Jina 联网搜索失败: ${errorMessage}`,
      data: {
        enabled: true,
        provider: 'jina',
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

/** Jina AI Reader 单页响应结构 */
type JinaReaderResponse = {
  code?: number
  status?: number
  data?: {
    title?: string
    url?: string
    content?: string
    description?: string
    publishedTime?: string | null
  }
  title?: string
  content?: string
}

/**
 * 请求 Jina AI Reader API (r.jina.ai) 抓取单网页全文并转为 LLM 友好的 Markdown
 */
async function readViaJina(
  apiKey: string | undefined,
  url: string,
): Promise<ToolExecutionResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Timeout': '15',
      'X-With-Generated-Alt': 'true',
    }

    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    // Jina AI Reader 官方单页提取入口为 https://r.jina.ai/<url>
    const targetUrl = `https://r.jina.ai/${url.trim()}`
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw new Error(`Jina 网页抓取失败 (HTTP ${response.status}): ${errText || response.statusText}`)
    }

    const payload = (await response.json()) as JinaReaderResponse
    const title = payload.data?.title || payload.title || url
    const content = payload.data?.content || payload.content || ''
    const description = payload.data?.description || ''

    return {
      summary: `成功抓取网页「${title}」内容（约 ${content.length} 字符）。`,
      data: {
        enabled: true,
        provider: 'jina_reader',
        url,
        title,
        description,
        content,
      },
    }
  } catch (error) {
    const errorMessage = toErrorMessage(error)
    return {
      summary: `Jina 网页抓取失败: ${errorMessage}`,
      data: {
        enabled: true,
        provider: 'jina_reader',
        url,
        error: errorMessage,
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * 项目扩展工具注册与管理服务 (ToolRegistryService)
 * 
 * 核心职责：
 * 1. 注册并维护除 DeepAgents 内置工具（文件系统/Shell）之外的项目拓展工具白名单。
 * 2. 提供 `web_search` 联网搜索工具（基于 Jina AI Search API：s.jina.ai）。
 * 3. 提供 `read_web_page` 单网页精读抓取工具（基于 Jina AI Reader API：r.jina.ai）。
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
      description: 'Searches the public web for real-time information, weather, news, documentation, or facts using Jina AI Search (s.jina.ai). Returns ranked search results with snippets. Always prefer using these snippets to answer simple factual queries directly.',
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

        // 2. 获取 Jina API Key（优先使用设置项，其次环境变量；未配置时使用免 Key 模式）
        const jinaApiKey = (context.settings.jinaApiKey || process.env.JINA_API_KEY || '').trim()

        const query = normalizeSearchQuery(args.query, context.task.title)
        const domains = normalizeDomains(args.domains)
        const maxResults = normalizeMaxResults(args.maxResults)

        // 3. 发起 Jina 搜索请求
        return searchViaJina(jinaApiKey || undefined, query, domains, maxResults)
      },
    })

    // 2. 注册 read_web_page 单网页内容精读抓取工具
    this.register({
      name: 'read_web_page',
      connectorId: 'web-search',
      description: 'Fetches full-text content from a specific public webpage URL using Jina AI Reader (r.jina.ai). CRITICAL RULE: DO NOT use this tool for simple queries (like weather, quick facts, news summaries, or definitions) where web_search snippets are already sufficient. ONLY use this tool when: 1) The user explicitly provides a webpage URL to read/summarize, OR 2) Deep analysis of a long-form article or technical documentation is strictly needed.',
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

        // 2. 获取 Jina API Key
        const jinaApiKey = (context.settings.jinaApiKey || process.env.JINA_API_KEY || '').trim()

        // 3. 发起 Jina Reader 抓取请求
        return readViaJina(jinaApiKey || undefined, rawUrl)
      },
    })
  }

  /** 内部工具注册入口 */
  private register(tool: ToolDefinition) {
    this.tools.set(tool.name, tool)
  }
}
