/**
 * 主进程错误友好化转换模块
 * 将上游大模型 API 报错、网络异常、文件系统错误等技术信息转换为清晰易懂的中文提示。
 */

/** 从未知异常对象中提取原始文本与状态码、错误码用于分类匹配 */
function extractRawErrorInfo(error: unknown): { message: string; statusCode?: number; errorCode?: string } {
  if (error instanceof Error) {
    const extra = error as Error & {
      status?: unknown
      statusCode?: unknown
      code?: unknown
      cause?: unknown
    }
    const statusCode = typeof extra.status === 'number'
      ? extra.status
      : typeof extra.statusCode === 'number'
        ? extra.statusCode
        : undefined
    const errorCode = typeof extra.code === 'string' ? extra.code : undefined
    const causeMsg = extra.cause instanceof Error ? ` ${extra.cause.message}` : ''
    return {
      message: `${error.message}${causeMsg}`.trim(),
      statusCode,
      errorCode,
    }
  }

  if (typeof error === 'string') {
    return { message: error.trim() }
  }

  if (error && typeof error === 'object') {
    const obj = error as Record<string, unknown>
    const msg = typeof obj.message === 'string'
      ? obj.message
      : typeof obj.error === 'string'
        ? obj.error
        : ''
    const statusCode = typeof obj.status === 'number'
      ? obj.status
      : typeof obj.statusCode === 'number'
        ? obj.statusCode
        : undefined
    const errorCode = typeof obj.code === 'string' ? obj.code : undefined
    return { message: msg.trim(), statusCode, errorCode }
  }

  return { message: '' }
}

/** 错误匹配规则表（按优先级从具体到通用排序） */
const ERROR_MESSAGE_RULES: Array<{ test: (haystack: string, statusCode?: number, errorCode?: string) => boolean; message: string }> = [
  {
    // 1. 内容安全风控拦截
    test: (text) => /(?:content[\s_-]*exists[\s_-]*risk|content_filter|content_policy|data_inspection_failed|inappropriate[\s_-]*content|unsafe[\s_-]*content|moderation[\s_-]*(?:block|reject))/i.test(text),
    message: '请求或上下文内容触发了模型服务商的安全审核拦截，无法继续生成。建议调整表述、排查引用文件中的敏感词，或切换其他模型后重试。',
  },
  {
    // 2. 鉴权 / API Key 无效
    test: (text, status) => status === 401 || status === 403 || /(?:^|\b)(?:401|403)\b|invalid[\s_-]*api[\s_-]*key|incorrect[\s_-]*api[\s_-]*key|unauthorized|authentication[\s_-]*(?:failed|error)|api[\s_-]*key[\s_-]*(?:expired|invalid|missing)/i.test(text),
    message: '模型 API Key 无效、已过期或无访问权限。请在模型配置中核对 API Key 或对应环境变量后重试。',
  },
  {
    // 3. 余额或额度不足
    test: (text, status) => status === 402 || /(?:^|\b)402\b|insufficient[\s_-]*(?:balance|quota|funds|credits)|quota[\s_-]*exceeded|out[\s_-]*of[\s_-]*credits|billing[\s_-]*(?:limit|error)/i.test(text),
    message: '当前模型账号余额不足或额度已用完。请充值或切换其他可用模型后重试。',
  },
  {
    // 4. 请求限流
    test: (text, status) => status === 429 || /(?:^|\b)429\b|rate[\s_-]*limit|too[\s_-]*many[\s_-]*requests|throttl/i.test(text),
    message: '模型接口请求过于频繁（触发限流），请稍等片刻后重试，或切换其他模型。',
  },
  {
    // 5. 上下文长度超限
    test: (text) => /(?:context_length_exceeded|maximum[\s_-]*context[\s_-]*length|too[\s_-]*many[\s_-]*tokens|context[\s_-]*window|token[\s_-]*limit|max_tokens)/i.test(text),
    message: '当前对话上下文或引用文件内容过长，超出了模型最大长度限制。建议新建任务分段处理，或切换更大上下文的模型。',
  },
  {
    // 6. 模型或接口地址不存在 (404)
    test: (text, status) => /model_not_found/i.test(text) || ((status === 404 || /(?:^|\b)404\b/.test(text)) && /(?:model|endpoint|route|not found)/i.test(text)),
    message: '未找到指定的模型或接口地址无效（404）。请检查模型配置中的接口地址（Base URL）和模型型号是否正确。',
  },
  {
    // 7. 多模态/图片输入不被模型支持
    test: (text, status) => (status === 400 || /(?:^|\b)400\b|unsupported/i.test(text)) && /(?:image_url|image|vision|multimodal)/i.test(text),
    message: '当前模型不支持图片或该类型的多模态输入。请切换支持视觉的模型，或移除图片后重试。',
  },
  {
    // 8. 上游模型服务故障或繁忙 (5xx)
    test: (text, status) => (status !== undefined && status >= 500 && status <= 504) || /(?:^|\b)(?:500|502|503|504)\b|bad[\s_-]*gateway|service[\s_-]*unavailable|overloaded|internal[\s_-]*server[\s_-]*error/i.test(text),
    message: '上游模型服务暂时繁忙或不可用，请稍后重试，或切换其他模型。',
  },
  {
    // 9. 网络连接失败或超时
    test: (text, _status, code) => /(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|network error|socket hang up|timed out|timeout)/i.test(`${text} ${code ?? ''}`),
    message: '网络连接失败或请求超时，无法访问目标服务。请检查网络连接、代理设置或模型接口地址后重试。',
  },
  {
    // 10. 通用 400 请求拒绝
    test: (text, status) => status === 400 || /^(?:error:\s*)?400\b|status(?:\s+code)?[:=\s]+400\b|invalid_request_error|bad request/i.test(text),
    message: '模型接口拒绝了本次请求（参数或格式不被支持）。请检查模型配置或调整输入内容后重试。',
  },
]

/**
 * 将主进程运行时错误或 IPC 错误转换为面向用户的友好中文提示。
 *
 * @param error 捕获到的原始错误
 * @param fallback 无法归类且无中文提示时的默认兜底文案
 * @returns 用户友好的错误提示文案
 */
export function formatUserFriendlyError(error: unknown, fallback = '操作失败，请稍后重试。'): string {
  const { message, statusCode, errorCode } = extractRawErrorInfo(error)
  const cleanedMessage = message.replace(/^(?:Error:\s*)+/i, '').trim()

  for (const rule of ERROR_MESSAGE_RULES) {
    if (rule.test(cleanedMessage, statusCode, errorCode)) {
      return rule.message
    }
  }

  // 若原始消息本身已经是友好的中文业务提示，直接保留展示
  const hasChinese = /[\u4e00-\u9fa5]/.test(cleanedMessage)
  if (hasChinese) {
    return cleanedMessage
  }

  // 常见宿主机文件系统错误码兜底转换
  const codeOrText = `${errorCode ?? ''} ${cleanedMessage}`
  if (/\bENOENT\b/i.test(codeOrText)) {
    return '目标文件或目录不存在，请检查路径是否有效。'
  }
  if (/\b(?:EACCES|EPERM)\b/i.test(codeOrText)) {
    return '没有权限访问目标文件或目录，请检查权限设置或确认文件未被占用。'
  }
  if (/\bEBUSY\b/i.test(codeOrText)) {
    return '目标文件正被其他程序占用，请关闭相关软件后重试。'
  }
  if (/\bENOSPC\b/i.test(codeOrText)) {
    return '磁盘空间不足，请清理空间后重试。'
  }

  return fallback
}
