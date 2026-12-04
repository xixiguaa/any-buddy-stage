import log from 'electron-log/main'

/** 终端 ANSI 颜色转义码定义 */
const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  gray: '\x1b[90m',
  yellow: '\x1b[33m',
  brightRed: '\x1b[91m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  errorBadge: '\x1b[41m\x1b[97m\x1b[1m ERROR \x1b[0m',
  warnBadge: '\x1b[43m\x1b[30m\x1b[1m WARN  \x1b[0m',
  infoBadge: '\x1b[36m\x1b[1m INFO  \x1b[0m',
  debugBadge: '\x1b[90m DEBUG \x1b[0m',
} as const

type ConsoleFormatParams = Parameters<
  Extract<typeof log.transports.console.format, (...args: never[]) => unknown>
>[0]

/** 不同日志级别对应的徽章与正文颜色映射 */
const LEVEL_STYLE_MAP: Record<string, { badge: string; textColor?: string }> = {
  error: { badge: ANSI.errorBadge, textColor: ANSI.brightRed },
  warn: { badge: ANSI.warnBadge, textColor: ANSI.yellow },
  info: { badge: ANSI.infoBadge },
  verbose: { badge: ANSI.debugBadge, textColor: ANSI.gray },
  debug: { badge: ANSI.debugBadge, textColor: ANSI.gray },
  silly: { badge: ANSI.debugBadge, textColor: ANSI.gray },
}

let installed = false

/** 格式化时间为 HH:mm:ss.SSS */
function formatTimestamp(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = String(date.getSeconds()).padStart(2, '0')
  const millis = String(date.getMilliseconds()).padStart(3, '0')
  return `${hours}:${minutes}:${seconds}.${millis}`
}

/** 自定义控制台彩色日志格式化函数 */
function formatConsoleLog(params: ConsoleFormatParams): unknown[] {
  const { date, level, scope, data } = params.message
  const rawData = Array.isArray(params.data) ? params.data : data
  const style = LEVEL_STYLE_MAP[level] ?? { badge: ANSI.infoBadge }

  const timePart = `${ANSI.gray}[${formatTimestamp(date instanceof Date ? date : new Date())}]${ANSI.reset}`
  const scopePart = scope ? ` ${ANSI.magenta}[${scope}]${ANSI.reset}` : ''
  const prefix = `${timePart} ${style.badge}${scopePart}`

  const textColor = style.textColor
  if (!textColor) {
    return [prefix, ...rawData]
  }

  // 仅对字符串参数着色，保留 Error 实例和对象的原生检查输出
  const coloredData = rawData.map(item =>
    typeof item === 'string' ? `${textColor}${item}${ANSI.reset}` : item,
  )
  return [prefix, ...coloredData]
}

/**
 * 安装主进程日志配置并接管全局 console。
 * 支持幂等调用：多次调用仅首次生效。
 */
export function installMainLogger(): void {
  if (installed) {
    return
  }
  installed = true

  // 终端输出：全量彩色日志，便于开发调试快速识别错误与警告
  log.transports.console.level = 'debug'
  log.transports.console.useStyles = true
  log.transports.console.format = formatConsoleLog

  // 文件持久化：保留纯文本无 ANSI 转义码，单文件上限 5MB 自动轮转
  log.transports.file.level = 'info'
  log.transports.file.maxSize = 5 * 1024 * 1024
  log.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}]{scope} {text}'

  // 接管全局 console.log/info/warn/error/debug，使现有后端日志自动具备彩色与文件落盘能力
  Object.assign(console, log.functions)
}

/** 主进程全局 logger 实例 */
export const mainLogger = log

/** 创建带模块作用域标签的 logger 实例 */
export function createLogger(scope: string) {
  return log.scope(scope)
}
