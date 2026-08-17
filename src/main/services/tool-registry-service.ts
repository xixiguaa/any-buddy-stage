import type { AppService } from './app-service.js'
import type { AgentToolCall, ToolDefinition, ToolExecutionContext, ToolExecutionResult } from './agent-runtime-types.js'
import { z } from 'zod'

// Tavily 搜索请求超时时间 (10 秒)
const SEARCH_TIMEOUT_MS = 10000

/** 规范化后的单个搜索结果项 */
type SearchResultItem = {
  title: string
  url: string
  snippet: string
  sourceTime: string | null
}

/** Tavily 官方 API 响应结构 */
type TavilySearchResponse = {
  query?: string
  answer?: string
  results?: Array<{
    title?: string
    url?: string
    content?: string
    raw_content?: string
    score?: number
    published_date?: string | null
  }>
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
 * 请求 Tavily Search API 获取搜索结果与正文摘录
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
    const rawResults = (payload.results ?? [])
      .filter(item => typeof item.url === 'string' && typeof item.title === 'string')
      .map(item => ({
        title: item.title!.trim(),
        url: item.url!,
        snippet: typeof item.content === 'string' && item.content.trim()
          ? item.content.trim()
          : item.title!.trim(),
        sourceTime: typeof item.published_date === 'string' && item.published_date.trim()
          ? item.published_date
          : null,
      }))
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
 * 项目扩展工具注册与管理服务 (ToolRegistryService)
 * 
 * 核心职责：
 * 1. 注册并维护除 DeepAgents 内置工具（文件系统/Shell）之外的项目拓展工具白名单。
 * 2. 提供 `web_search` 联网搜索工具的完整实现（基于 Tavily AI Search SDK/API、校验 Key 与网络开关、域名过滤与结果整理）。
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
   * 注册内置的项目扩展工具（包含 `web_search` 网络搜索）
   */
  private registerBuiltins() {
    this.register({
      name: 'web_search',
      connectorId: 'web-search',
      description: 'Searches the public web for real-time information, documentation, APIs, or news using Tavily AI Search. Use this whenever you need external or up-to-date internet knowledge.',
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

        // 2. 校验 Tavily API Key：若未填则提醒用户在设置中配置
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
  }

  /** 内部工具注册入口 */
  private register(tool: ToolDefinition) {
    this.tools.set(tool.name, tool)
  }
}
