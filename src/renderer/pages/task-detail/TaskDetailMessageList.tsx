import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Terminal,
  FileText,
  Eye,
  FilePlus,
  FileEdit,
  Search,
  Folder,
  Globe,
  Image as ImageIcon,
  Clock,
  Wrench,
  Bot,
  CheckCircle2,
  Check,
  Copy,
  Sparkles,
  ListTodo,
  Brain,
  Users,
  ChevronDown,
  HelpCircle,
} from 'lucide-react'
import { Image as AntdImage } from 'antd'
import type { Message, MessageAttachment } from '../../../shared/types.js'
import { useAppStore } from '../../stores/app-store.js'
import { getStreamingEntriesForTask, sortTimelineMessages } from '../../stores/task-runtime-view.js'
import { useTaskDetail } from './TaskDetailContext.js'
import { renderMarkdown } from '../../utils/markdown.js'
import FileAttachmentBlock, { isImageAttachment } from '../../components/FileAttachmentBlock.js'
import MentionMessageContent from '../../components/MentionMessageContent.js'
import UserClarificationCard from './UserClarificationCard.js'

/**
 * 提取文件扩展名 Badge 样式
 */
function getFileBadge(filename: string) {
  if (!filename) return null
  const ext = filename.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'tsx') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#06b6d4', background: '#ecfeff', border: '1px solid #a5f3fc', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>TSX</span>
  }
  if (ext === 'ts') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#2563eb', background: '#eff6ff', border: '1px solid #bfdbfe', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>TS</span>
  }
  if (ext === 'jsx' || ext === 'js') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#d97706', background: '#fffbe6', border: '1px solid #fde68a', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>{ext.toUpperCase()}</span>
  }
  if (ext === 'json') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#059669', background: '#ecfdf5', border: '1px solid #a7f3d0', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>JSON</span>
  }
  if (ext === 'css' || ext === 'scss' || ext === 'less') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#c026d3', background: '#fdf4ff', border: '1px solid #f5d0fe', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>{ext.toUpperCase()}</span>
  }
  if (ext === 'md' || ext === 'markdown') {
    return <span style={{ fontSize: '10px', fontWeight: 700, color: '#0284c7', background: '#f0f9ff', border: '1px solid #bae6fd', padding: '0px 5px', borderRadius: '4px', fontFamily: `Consolas, 'Fira Code', monospace`, lineHeight: '1.4' }}>MD</span>
  }
  return null
}

/**
 * 提取文件路径 Basename
 */
function getBasename(filePath: string) {
  if (!filePath) return ''
  const parts = filePath.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || filePath
}

/**
 * 识别路径是否属于技能目录文件（用于历史记录兜底显示“正在/已读取 xx 技能中的 xx”）
 */
function parseSkillFileFromPath(filePath: string): { skillId: string; fileName: string } | null {
  if (!filePath) return null
  const normalizedPath = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const skillDirMatch = /(?:^|\/)(?:\.system-skill-cache|skills)\/([^/]+)\/(.+)$/i.exec(normalizedPath)
  if (skillDirMatch) {
    return {
      skillId: skillDirMatch[1],
      fileName: getBasename(skillDirMatch[2]) || skillDirMatch[2],
    }
  }
  const skillMdMatch = /(?:^|\/)([^/]+)\/(SKILL\.md)$/i.exec(normalizedPath)
  if (skillMdMatch) {
    return {
      skillId: skillMdMatch[1],
      fileName: skillMdMatch[2],
    }
  }
  return null
}

/**
 * 计算代码改动行数 (+X -Y)
 */
function extractLineDiff(args?: Record<string, unknown>) {
  if (!args) return null
  let added = 0
  let deleted = 0

  if (Array.isArray(args.ReplacementChunks)) {
    for (const chunk of args.ReplacementChunks as Array<{ TargetContent?: string; ReplacementContent?: string }>) {
      if (chunk.TargetContent) {
        deleted += chunk.TargetContent.split('\n').length
      }
      if (chunk.ReplacementContent) {
        added += chunk.ReplacementContent.split('\n').length
      }
    }
  } else if (typeof args.TargetContent === 'string' || typeof args.ReplacementContent === 'string') {
    if (typeof args.TargetContent === 'string') {
      deleted += args.TargetContent.split('\n').length
    }
    if (typeof args.ReplacementContent === 'string') {
      added += args.ReplacementContent.split('\n').length
    }
  } else if (typeof args.CodeContent === 'string') {
    added += args.CodeContent.split('\n').length
  }

  if (added === 0 && deleted === 0) return null
  return { added, deleted }
}

/**
 * 根据工具名称获取简洁中文操作动词（兼容无 display_title 的历史消息）
 */
function getActionVerb(toolName: string, isResult = false) {
  const name = toolName.toLowerCase()
  if (name.includes('command') || name.includes('bash') || name.includes('exec')) return isResult ? '已执行命令' : '正在执行命令'
  if (name.includes('replace') || name.includes('edit')) return isResult ? '已编辑文件' : '正在编辑文件'
  if (name.includes('write') || name.includes('create')) return isResult ? '已写入文件' : '正在写入文件'
  if (name.includes('view') || name.includes('read')) return isResult ? '已读取文件' : '正在读取文件'
  if (name.includes('grep') || name.includes('glob') || name.includes('search') || name.includes('find')) return isResult ? '已完成检索' : '正在检索'
  if (name.includes('dir') || name.includes('list') || name === 'ls') return isResult ? '已查看目录' : '正在查看目录'
  if (name.includes('web') || name.includes('url')) return isResult ? '已读取网页' : '正在读取网页'
  if (name.includes('todo')) return isResult ? '已更新任务清单' : '正在更新任务清单'
  if (name === 'ask_user_question') return isResult ? '已获取用户补充信息' : '正在等待用户补充信息'
  if (name.includes('image')) return isResult ? '已生成图片' : '正在生成图片'
  return isResult ? '已调用工具' : '正在调用工具'
}

/**
 * 优先根据后端下发的语义化 icon 类型映射图标与配色；历史消息自动回退到按工具名推断
 */
function getToolMetaByIcon(iconType: string | undefined, toolName: string) {
  switch (iconType) {
    case 'skill':
      return { icon: Sparkles, color: '#6366f1', bg: '#eef2ff', border: '#c7d2fe', label: '技能读取' }
    case 'file_read':
      return { icon: Eye, color: '#0284c7', bg: '#f0f9ff', border: '#bae6fd', label: '读取文件' }
    case 'file_write':
      return { icon: FilePlus, color: '#059669', bg: '#ecfdf5', border: '#a7f3d0', label: '写入文件' }
    case 'file_edit':
      return { icon: FileEdit, color: '#d97706', bg: '#fffbe6', border: '#fde68a', label: '编辑文件' }
    case 'folder':
      return { icon: Folder, color: '#475569', bg: '#f8fafc', border: '#e2e8f0', label: '查看目录' }
    case 'search':
      return { icon: Search, color: '#7c3aed', bg: '#f5f3ff', border: '#ddd6fe', label: '搜索查找' }
    case 'terminal':
      return { icon: Terminal, color: '#2563eb', bg: '#eff6ff', border: '#bfdbfe', label: '执行命令' }
    case 'todo':
      return { icon: ListTodo, color: '#0d9488', bg: '#f0fdfa', border: '#99f6e4', label: '任务清单' }
    case 'globe':
      return { icon: Globe, color: '#0891b2', bg: '#ecfeff', border: '#a5f3fc', label: '网页读取' }
    case 'subagent':
      return { icon: Users, color: '#4f46e5', bg: '#eef2ff', border: '#c7d2fe', label: '专家协作' }
    case 'question':
      return { icon: HelpCircle, color: '#565AFD', bg: '#eef2ff', border: '#c7d2fe', label: '补充信息' }
    case 'tool':
      return { icon: Wrench, color: '#64748b', bg: '#f8fafc', border: '#e2e8f0', label: '系统工具' }
    default:
      return getToolMeta(toolName)
  }
}

/**
 * 根据工具名称获取语义化图标与配色配置
 */
function getToolMeta(toolName: string) {
  const name = toolName.toLowerCase()
  if (name.includes('command') || name.includes('bash') || name.includes('cmd') || name.includes('exec')) {
    return {
      icon: Terminal,
      color: '#2563eb', // Blue
      bg: '#eff6ff',
      border: '#bfdbfe',
      label: '终端命令',
    }
  }
  if (name.includes('write') || name.includes('create')) {
    return {
      icon: FilePlus,
      color: '#059669', // Emerald
      bg: '#ecfdf5',
      border: '#a7f3d0',
      label: '创建文件',
    }
  }
  if (name.includes('replace') || name.includes('edit')) {
    return {
      icon: FileEdit,
      color: '#d97706', // Amber
      bg: '#fffbe6',
      border: '#fde68a',
      label: '编辑文件',
    }
  }
  if (name.includes('view') || name.includes('read')) {
    return {
      icon: Eye,
      color: '#0284c7', // Sky
      bg: '#f0f9ff',
      border: '#bae6fd',
      label: '查看内容',
    }
  }
  if (name.includes('grep') || name.includes('search') || name.includes('find')) {
    return {
      icon: Search,
      color: '#7c3aed', // Violet
      bg: '#f5f3ff',
      border: '#ddd6fe',
      label: '检索代码',
    }
  }
  if (name.includes('dir') || name.includes('list')) {
    return {
      icon: Folder,
      color: '#475569', // Slate
      bg: '#f8fafc',
      border: '#e2e8f0',
      label: '浏览目录',
    }
  }
  if (name.includes('web') || name.includes('url')) {
    return {
      icon: Globe,
      color: '#0891b2', // Cyan
      bg: '#ecfeff',
      border: '#a5f3fc',
      label: '网页获取',
    }
  }
  if (name.includes('image')) {
    return {
      icon: ImageIcon,
      color: '#c026d3', // Fuchsia
      bg: '#fdf4ff',
      border: '#f5d0fe',
      label: '生成图片',
    }
  }
  if (name.includes('task') || name.includes('schedule')) {
    return {
      icon: Clock,
      color: '#4f46e5', // Indigo
      bg: '#eef2ff',
      border: '#c7d2fe',
      label: '任务控制',
    }
  }
  return {
    icon: Wrench,
    color: '#64748b', // Neutral
    bg: '#f8fafc',
    border: '#e2e8f0',
    label: '系统工具',
  }
}

/**
 * 极简 Terminal 质感工具调用与执行结果展示组件 (参照 IDE / Cursor / Antigravity 单行轻量展开风格)
 */
function CollapsibleToolMessage({ message }: { message: Message }) {
  const [collapsed, setCollapsed] = useState(true)
  const [activeTab, setActiveTab] = useState<'arguments' | 'result'>('arguments')
  const [copied, setCopied] = useState(false)

  const eventType = message.metadata?.eventType
  const isResult = message.content.startsWith('工具结果:') || eventType === 'tool_result'

  const payload = message.metadata?.payload as Record<string, unknown> | undefined
  const toolName = String(payload?.toolName ?? 'unknown')
  const subagentName = typeof message.metadata?.subagentName === 'string' ? message.metadata.subagentName : undefined

  const backendIcon = typeof payload?.icon === 'string' ? payload.icon : undefined
  const backendDisplayTitle = typeof payload?.display_title === 'string' && payload.display_title.trim()
    ? payload.display_title.trim()
    : undefined

  let rawContext = ''
  let argsText = ''
  let resultText = ''
  let diff: { added: number; deleted: number } | null = null

  if (payload) {
    if (payload.arguments) {
      const args = payload.arguments as Record<string, unknown>
      argsText = typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments, null, 2)
      diff = extractLineDiff(args)

      const pathVal =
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
        args.SearchPath
      if (typeof pathVal === 'string' && pathVal) {
        rawContext = pathVal
      } else if (typeof args.CommandLine === 'string' && args.CommandLine) {
        rawContext = args.CommandLine
      } else if (typeof args.command === 'string' && args.command) {
        rawContext = args.command
      } else if (typeof args.Query === 'string' && args.Query) {
        rawContext = `"${args.Query}"`
      } else if (typeof args.query === 'string' && args.query) {
        rawContext = `"${args.query}"`
      }
    }

    if (payload.result) {
      const result = payload.result as { text?: unknown }
      resultText = typeof payload.result === 'string'
        ? payload.result
        : typeof result.text === 'string'
          ? result.text
          : JSON.stringify(payload.result, null, 2)
    }
  }

  const isReadTool = toolName.toLowerCase().includes('read') || toolName.toLowerCase().includes('view')
  const fallbackSkillMatch = !backendDisplayTitle && isReadTool && rawContext
    ? parseSkillFileFromPath(rawContext)
    : null
  const resolvedDisplayTitle = backendDisplayTitle ?? (
    fallbackSkillMatch
      ? (isResult
          ? `已读取 ${fallbackSkillMatch.skillId} 技能中的 ${fallbackSkillMatch.fileName}`
          : `正在读取 ${fallbackSkillMatch.skillId} 技能中的 ${fallbackSkillMatch.fileName}`)
      : undefined
  )

  const meta = getToolMetaByIcon(backendIcon ?? (fallbackSkillMatch ? 'skill' : undefined), toolName)
  const ToolIcon = meta.icon
  const actionVerb = getActionVerb(toolName, isResult)

  // 默认 Tab 逻辑：如果为结果事件则优先展示结果
  useEffect(() => {
    if (isResult && resultText) {
      setActiveTab('result')
    } else {
      setActiveTab('arguments')
    }
  }, [isResult, resultText])

  const handleCopy = (text: string) => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const activeText = activeTab === 'result' && resultText ? resultText : (argsText || message.content)
  const isFilePath = ['edit', 'replace', 'write', 'create', 'view', 'read'].some(k => toolName.toLowerCase().includes(k)) && rawContext
  const displayTargetName = isFilePath ? getBasename(rawContext) : rawContext
  const fileBadge = isFilePath ? getFileBadge(displayTargetName) : null

  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', width: '100%', margin: '2px 0' }}>
      {/* 极简流畅 Timeline 行条 */}
      <div
        onClick={() => setCollapsed(!collapsed)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '4px 8px',
          borderRadius: '6px',
          background: 'transparent',
          cursor: 'pointer',
          userSelect: 'none',
          transition: 'background 0.15s ease-in-out',
          width: '100%',
          boxSizing: 'border-box',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = '#f1f5f9'
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = 'transparent'
        }}
      >
        {/* 左侧：优先使用后端下发的中文 display_title，兼容历史无该字段的记录 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1, overflow: 'hidden' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: meta.color, flexShrink: 0 }}>
            <ToolIcon size={14} />
          </div>

          {resolvedDisplayTitle ? (
            <>
              {fileBadge}
              <span
                style={{
                  fontSize: '13px',
                  fontWeight: 500,
                  color: '#334155',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '480px',
                }}
                title={rawContext || resolvedDisplayTitle}
              >
                {resolvedDisplayTitle}
              </span>
            </>
          ) : (
            <>
              <span style={{ fontSize: '13px', fontWeight: 500, color: '#64748b', flexShrink: 0 }}>
                {actionVerb}
              </span>

              {fileBadge}

              <span
                style={{
                  fontSize: '13px',
                  fontWeight: 600,
                  fontFamily: `Consolas, 'Fira Code', monospace`,
                  color: '#0f172a',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '360px',
                }}
                title={rawContext}
              >
                {displayTargetName || toolName}
              </span>
            </>
          )}

          {diff && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', fontSize: '12px', fontFamily: `Consolas, 'Fira Code', monospace`, flexShrink: 0 }}>
              {diff.added > 0 && <span style={{ color: '#16a34a', fontWeight: 600 }}>+{diff.added}</span>}
              {diff.deleted > 0 && <span style={{ color: '#dc2626', fontWeight: 600 }}>-{diff.deleted}</span>}
            </span>
          )}
        </div>

        {/* 右侧：子 Agent 身份 + 展开 Chevron 箭头 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          {subagentName && (
            <span
              style={{
                fontSize: '11px',
                fontWeight: 500,
                color: '#2563eb',
                background: '#eff6ff',
                padding: '1px 6px',
                borderRadius: '10px',
                border: '1px solid #bfdbfe',
              }}
            >
              {subagentName}
            </span>
          )}

          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '16px',
              height: '16px',
              color: '#94a3b8',
              transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)',
              transition: 'transform 0.18s ease-in-out',
            }}
          >
            <ChevronRight size={14} />
          </div>
        </div>
      </div>

      {/* 展开浮层（暗调控制台明细） */}
      {!collapsed && (
        <div
          style={{
            marginTop: '4px',
            width: '100%',
            borderRadius: '8px',
            background: '#0f172a',
            border: '1px solid #1e293b',
            overflow: 'hidden',
            boxShadow: '0 4px 12px rgba(0,0,0,0.1)',
            boxSizing: 'border-box',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '6px 12px',
              background: '#1e293b',
              borderBottom: '1px solid #334155',
              fontSize: '11px',
              color: '#94a3b8',
              fontFamily: `Consolas, 'Fira Code', monospace`,
              userSelect: 'none',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              {argsText && (
                <span
                  onClick={() => setActiveTab('arguments')}
                  style={{
                    cursor: 'pointer',
                    fontWeight: activeTab === 'arguments' ? 600 : 400,
                    color: activeTab === 'arguments' ? '#38bdf8' : '#64748b',
                    borderBottom: activeTab === 'arguments' ? '2px solid #38bdf8' : '2px solid transparent',
                    paddingBottom: '2px',
                  }}
                >
                  输入参数
                </span>
              )}
              {resultText && (
                <span
                  onClick={() => setActiveTab('result')}
                  style={{
                    cursor: 'pointer',
                    fontWeight: activeTab === 'result' ? 600 : 400,
                    color: activeTab === 'result' ? '#4ade80' : '#64748b',
                    borderBottom: activeTab === 'result' ? '2px solid #4ade80' : '2px solid transparent',
                    paddingBottom: '2px',
                  }}
                >
                  执行结果
                </span>
              )}
              {!argsText && !resultText && <span>详细信息</span>}
            </div>

            <button
              onClick={(e) => {
                e.stopPropagation()
                handleCopy(activeText)
              }}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                background: 'transparent',
                border: 'none',
                color: copied ? '#4ade80' : '#94a3b8',
                cursor: 'pointer',
                fontSize: '11px',
                padding: '2px 6px',
                borderRadius: '4px',
              }}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>

          <div
            style={{
              padding: '10px 12px',
              fontSize: '12px',
              lineHeight: '1.6',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              fontFamily: `'Fira Code', 'Consolas', 'Courier New', monospace`,
              color: activeTab === 'result' ? '#cbd5e1' : '#38bdf8',
              maxHeight: '320px',
              overflow: 'auto',
              boxSizing: 'border-box',
            }}
          >
            {activeText}
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 模型思考内容折叠展示组件
 * 规则：当前最新一条正在进行思考流时自动展开；思考流推送完毕（开始正文/调工具/任务结束）自动折叠；支持随时手动展开查看
 */
function ThinkingBlock({
  thinking,
  status,
  isLatestItem,
}: {
  thinking: string
  status: 'thinking' | 'done'
  isLatestItem: boolean
}) {
  const isLiveThinking = status === 'thinking' && isLatestItem
  const [expanded, setExpanded] = useState(isLiveThinking)
  const manualToggleRef = useRef(false)
  const prevLiveThinkingRef = useRef(isLiveThinking)

  useEffect(() => {
    if (isLiveThinking) {
      if (!manualToggleRef.current) {
        setExpanded(true)
      }
    } else if (prevLiveThinkingRef.current) {
      manualToggleRef.current = false
      setExpanded(false)
    }
    prevLiveThinkingRef.current = isLiveThinking
  }, [isLiveThinking])

  const handleToggle = () => {
    manualToggleRef.current = true
    setExpanded(prev => !prev)
  }

  return (
    <div
      style={{
        maxWidth: '85%',
        marginBottom: '6px',
        borderRadius: '10px',
        border: isLiveThinking ? '1px solid #c7d2fe' : '1px solid #e2e8f0',
        background: isLiveThinking ? '#f5f7ff' : '#f8fafc',
        overflow: 'hidden',
      }}
    >
      <div
        onClick={handleToggle}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '7px 12px',
          cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <Brain size={14} style={{ color: '#565AFD', flexShrink: 0 }} />
          <span style={{ fontSize: '12px', fontWeight: 600, color: isLiveThinking ? '#4f46e5' : '#475569' }}>
            {isLiveThinking ? '正在深度思考...' : '已深度思考'}
          </span>
        </div>
        <ChevronDown
          size={14}
          style={{
            color: '#94a3b8',
            transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 0.18s ease',
            flexShrink: 0,
          }}
        />
      </div>
      {expanded && (
        <div
          style={{
            padding: '8px 12px 10px',
            borderTop: '1px solid #e2e8f0',
            background: '#ffffff',
            maxHeight: '280px',
            overflowY: 'auto',
            fontSize: '12.5px',
            lineHeight: '1.6',
            color: '#64748b',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {thinking}
        </div>
      )}
    </div>
  )
}

/**
 * 单条消息渲染组件
 */
const MessageItem = memo(function MessageItem({
  message,
  streamingContent,
  isLastInRun = false,
  isLatestTimelineItem = false,
}: {
  message: Message
  streamingContent?: string
  isLastInRun?: boolean
  isLatestTimelineItem?: boolean
}) {
  const { artifacts, openArtifactPreview, primaryWorkspace } = useTaskDetail()
  const isUser = message.role === 'user'
  const isAssistant = message.role === 'assistant'
  const isSystem = message.role === 'system'
  const isTool = message.role === 'tool'
  const isStreamingAssistant = isAssistant && (Boolean(message.metadata?.streaming) || streamingContent !== undefined)
  const displayContent = streamingContent ?? message.content
  const thinkingText = isAssistant && typeof message.metadata?.thinking === 'string'
    ? message.metadata.thinking
    : ''
  const thinkingStatus: 'thinking' | 'done' = message.metadata?.thinkingStatus === 'thinking' ? 'thinking' : 'done'
  const hasVisibleBody = displayContent.trim().length > 0

  const renderedMarkdown = useMemo(() => {
    if (!isAssistant || !hasVisibleBody) {
      return null
    }
    return renderMarkdown(displayContent)
  }, [displayContent, hasVisibleBody, isAssistant])

  if (isSystem) {
    const isError = message.metadata?.eventType === 'run_failed'
    if (isError) {
      return (
        <div
          key={message.id}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            margin: '12px 0',
            padding: '16px',
            background: 'linear-gradient(180deg, #fef2f2 0%, #fff1f1 100%)',
            border: '1px solid #fca5a5',
            borderRadius: '12px',
            boxShadow: '0 4px 12px rgba(239, 68, 68, 0.05)',
            width: '100%',
            boxSizing: 'border-box',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#dc2626', fontWeight: 700, fontSize: '13px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '20px',
                height: '20px',
                borderRadius: '50%',
                background: '#fee2e2',
                fontSize: '12px',
              }}
            >
              ❌
            </span>
            运行失败
          </div>
          <div
            style={{
              fontSize: '12px',
              color: '#991b1b',
              lineHeight: 1.6,
              fontFamily: `Consolas, 'Fira Code', monospace`,
              background: 'rgba(239, 68, 68, 0.03)',
              padding: '10px 12px',
              borderRadius: '6px',
              border: '1px dashed #fca5a5',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {message.content}
          </div>
        </div>
      )
    }
    const isSubagentEvent = ['subagent_started', 'subagent_progress', 'subagent_completed'].includes(String(message.metadata?.eventType ?? ''))
    const isCompleted = message.metadata?.eventType === 'subagent_completed'
    const isProgress = message.metadata?.eventType === 'subagent_progress'

    return (
      <div key={message.id} style={{ display: 'flex', justifyContent: 'center', margin: '8px 0', width: '100%' }}>
        <div
          style={{
            background: isSubagentEvent ? (isCompleted ? '#f0fdf4' : isProgress ? '#f0f9ff' : '#eff6ff') : '#f1f5f9',
            color: isSubagentEvent ? (isCompleted ? '#15803d' : isProgress ? '#0284c7' : '#1d4ed8') : '#64748b',
            padding: '6px 16px',
            borderRadius: '12px',
            fontSize: '12px',
            fontWeight: 500,
            border: isSubagentEvent ? (isCompleted ? '1px solid #bbf7d0' : '1px solid #bae6fd') : '1px solid #e2e8f0',
            boxShadow: isSubagentEvent ? '0 2px 6px rgba(0,0,0,0.03)' : 'none',
          }}
        >
          {message.content}
        </div>
      </div>
    )
  }

  if (isTool) {
    return <CollapsibleToolMessage key={message.id} message={message} />
  }

  const subagentName = typeof message.metadata?.subagentName === 'string' ? message.metadata.subagentName : undefined
  const expertName = String(message.metadata?.expertTeamName ?? message.metadata?.expertName ?? 'Anybuddy')
  const senderTitle = isUser
    ? '用户'
    : isAssistant
      ? subagentName
        ? `[子 Agent: ${subagentName}] ${expertName}`
        : isStreamingAssistant
          ? `${expertName} 正在输出`
          : expertName
      : '工具调用'

  return (
    <div key={message.id} style={{ display: 'flex', flexDirection: 'column', alignItems: isUser ? 'flex-end' : 'flex-start', width: '100%' }}>
      <div style={{ fontSize: '11px', color: '#94a3b8', marginBottom: '4px', padding: '0 4px' }}>
        {senderTitle}
      </div>
      {isAssistant && thinkingText.trim().length > 0 && (
        <ThinkingBlock
          thinking={thinkingText}
          status={thinkingStatus}
          isLatestItem={isLatestTimelineItem}
        />
      )}
      {(!isAssistant || hasVisibleBody) && (
      <div
        style={{
          maxWidth: '85%',
          padding: '12px 16px',
          background: isUser ? '#565AFD' : isTool ? '#1e293b' : '#ffffff',
          color: isUser ? '#ffffff' : isTool ? '#38bdf8' : '#334155',
          boxShadow: '0 2px 8px rgba(0,0,0,0.02)',
          border: isUser ? 'none' : isStreamingAssistant ? '1px solid #bfdbfe' : '1px solid #e2e8f0',
          fontSize: '14px',
          lineHeight: '1.6',
          borderRadius: '12px',
          fontFamily: isTool ? 'Consolas, Courier New, monospace' : 'inherit',
        }}
      >
        {isUser ? (
          <div>
            {/* 仅在包含非图片文件时展示文件卡片框；图片附件统一在下方的图片预览画廊中呈现，避免重复渲染文件框 */}
            {Array.isArray(message.metadata?.attachments) &&
              message.metadata.attachments.some(att => !isImageAttachment(att)) && (
                <div style={{ marginBottom: (displayContent || (Array.isArray(message.metadata?.images) && message.metadata.images.length > 0)) ? '8px' : '0' }}>
                  <FileAttachmentBlock
                    attachments={message.metadata.attachments as MessageAttachment[]}
                    workspacePath={primaryWorkspace?.path}
                    compact
                  />
                </div>
            )}
            {/* 用户消息中若附带图片，渲染图片画廊与大图预览 */}
            {Array.isArray(message.metadata?.images) && message.metadata.images.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: displayContent ? '8px' : '0' }}>
                <AntdImage.PreviewGroup>
                  {(message.metadata.images as string[]).map((imgUrl, i) => (
                    <AntdImage
                      key={i}
                      src={imgUrl}
                      width={96}
                      height={96}
                      style={{ objectFit: 'cover', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.4)' }}
                    />
                  ))}
                </AntdImage.PreviewGroup>
              </div>
            )}
            {displayContent && <MentionMessageContent content={displayContent} />}
          </div>
        ) : renderedMarkdown !== null ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>{renderedMarkdown}</div>
        ) : (
          <div style={{ whiteSpace: 'pre-wrap' }}>{displayContent}</div>
        )}
      </div>
      )}

      {/* 消息气泡外部的无背景按钮：仅在每轮 Agent Run 的最后一条输出展示 */}
      {isAssistant && isLastInRun && hasVisibleBody && artifacts.length > 0 && (
        <div
          onClick={() => openArtifactPreview()}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            marginTop: '6px',
            padding: '2px 4px',
            background: 'transparent',
            color: '#475569',
            fontSize: '13px',
            fontWeight: 500,
            cursor: 'pointer',
            userSelect: 'none',
            transition: 'color 0.15s ease',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.color = '#2563eb'
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = '#475569'
          }}
        >
          <span>查看所有成果 ({artifacts.length})</span>
          <ChevronRight size={16} />
        </div>
      )}
    </div>
  )
})

/**
 * 将持久化消息与流式消息按原始时间合并，保持工具事件和反馈的真实顺序。
 */
const UnifiedMessageTimeline = memo(function UnifiedMessageTimeline({
  messages,
  lastAssistantMessageIds,
}: {
  messages: Message[]
  lastAssistantMessageIds: Set<string>
}) {
  const { taskId, activeExpert, activeExpertTeam, scrollContainerRef, shouldAutoScrollRef } = useTaskDetail()

  const streamingDataKey = useAppStore((state) => {
    return getStreamingEntriesForTask(
      state.streamingContentByMessageId,
      state.streamingMessageIdsByRun,
      state.agentRuns,
      taskId,
      state.streamingCreatedAtByMessageId,
      state.streamingThinkingByMessageId,
      state.streamingThinkingStatusByMessageId,
    ).map(entry => `${entry.id}:${entry.content.length}:${entry.thinking?.length ?? 0}:${entry.thinkingStatus ?? ''}`).join(';')
  })

  const streamingEntries = useMemo(() => {
    const state = useAppStore.getState()
    return getStreamingEntriesForTask(
      state.streamingContentByMessageId,
      state.streamingMessageIdsByRun,
      state.agentRuns,
      taskId,
      state.streamingCreatedAtByMessageId,
      state.streamingThinkingByMessageId,
      state.streamingThinkingStatusByMessageId,
    )
  }, [streamingDataKey, taskId])

  const timelineMessages = useMemo(() => {
    const streamingMessages: Message[] = streamingEntries.map(entry => ({
      id: entry.id,
      taskId: entry.taskId,
      runId: entry.runId,
      role: 'assistant',
      content: entry.content,
      metadata: {
        streaming: true,
        expertName: activeExpert?.name,
        expertTeamName: activeExpertTeam?.name,
        ...(entry.thinking ? { thinking: entry.thinking } : {}),
        ...(entry.thinkingStatus ? { thinkingStatus: entry.thinkingStatus } : {}),
      },
      createdAt: entry.createdAt,
    }))
    return sortTimelineMessages([...messages, ...streamingMessages])
  }, [activeExpert?.name, activeExpertTeam?.name, messages, streamingEntries])

  // 流式分块到达时，在布局就绪前同步锁定到底部，杜绝异步 RAF 滞后引起的跳动
  useLayoutEffect(() => {
    if (streamingEntries.length === 0) return
    const container = scrollContainerRef.current
    if (container && shouldAutoScrollRef.current) {
      container.scrollTop = container.scrollHeight
    }
  }, [streamingDataKey, scrollContainerRef, shouldAutoScrollRef, streamingEntries.length])

  return (
    <>
      {timelineMessages.map((message, index) => (
        <MessageItem
          key={message.id}
          message={message}
          streamingContent={message.metadata?.streaming ? message.content : undefined}
          isLastInRun={lastAssistantMessageIds.has(message.id) || (
            message.metadata?.streaming === true && index === timelineMessages.length - 1
          )}
          isLatestTimelineItem={index === timelineMessages.length - 1}
        />
      ))}
    </>
  )
})

/**
 * 消息流列表容器组件
 */
export default function TaskDetailMessageList() {
  const { messages, isAgentWorking, activeClarification, activeExpert, activeExpertTeam, currentRun, scrollContainerRef, handleMessageScroll, shouldAutoScrollRef } = useTaskDetail()
  const bottomAnchorRef = useRef<HTMLDivElement>(null)

  // 计算每一轮 Agent Run 的最后一条 Assistant 消息 ID 集合
  const lastAssistantMessageIds = useMemo(() => {
    const ids = new Set<string>()
    const lastByRunId = new Map<string, string>()
    let currentTurnLastAssistantId: string | null = null

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]
      if (msg.role === 'user') {
        if (currentTurnLastAssistantId) {
          ids.add(currentTurnLastAssistantId)
          currentTurnLastAssistantId = null
        }
      } else if (msg.role === 'assistant') {
        if (msg.runId) {
          lastByRunId.set(msg.runId, msg.id)
        }
        currentTurnLastAssistantId = msg.id
      }
    }

    if (currentTurnLastAssistantId) {
      ids.add(currentTurnLastAssistantId)
    }

    for (const id of lastByRunId.values()) {
      ids.add(id)
    }

    return ids
  }, [messages])

  // 当新消息产生、执行状态变更或弹出内联反问卡片时，在绘制前同步触底
  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    if (container && shouldAutoScrollRef.current) {
      container.scrollTop = container.scrollHeight
    }
  }, [messages.length, isAgentWorking, activeClarification?.id, scrollContainerRef, shouldAutoScrollRef])

  return (
    <div
      ref={scrollContainerRef}
      data-streaming-scroll
      onScroll={handleMessageScroll}
      style={{
        flex: 1,
        overflowY: 'auto',
        overflowAnchor: 'none',
        scrollBehavior: 'auto',
        padding: '24px',
        background: '#ffffff',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
      }}
    >
      <UnifiedMessageTimeline
        messages={messages}
        lastAssistantMessageIds={lastAssistantMessageIds}
      />

      {/* 反问补充卡片：紧跟在最新一条消息块下方渲染 */}
      <UserClarificationCard />

      {isAgentWorking && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            padding: '12px 18px',
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '12px',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.02)',
            width: 'fit-content',
            animation: 'pulseBorder 2s infinite alternate',
            margin: '8px 0',
            alignSelf: 'flex-start',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <span className="pulsing-dot" style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#565AFD' }}></span>
            <span
              className="pulsing-dot"
              style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#7B7EFE', animationDelay: '0.2s' }}
            ></span>
            <span
              className="pulsing-dot"
              style={{ width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#A5A7FE', animationDelay: '0.4s' }}
            ></span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
            <span style={{ fontSize: '12px', fontWeight: 600, color: '#334155', display: 'flex', alignItems: 'center', gap: '6px' }}>
              {activeExpertTeam?.name ?? activeExpert?.name ?? 'Anybuddy'} 正在执行中
            </span>
            <span style={{ fontSize: '11px', color: '#64748b' }}>
              {(() => {
                const node = currentRun?.currentNode
                if (node === 'plan' || node === 'planning') return '正在规划方案...'
                if (node === 'execute' || node === 'execution') return '正在执行操作步骤...'
                if (node === 'call_tool' || node === 'tool') return '正在调用工具...'
                return '正在思考并执行任务中，请稍候...'
              })()}
            </span>
          </div>
        </div>
      )}

      {messages.length === 0 && <div style={{ flex: 1, display: 'grid', placeItems: 'center', color: '#94a3b8' }}>暂无对话记录，发送一条消息开始。</div>}

      {/* 底部定位锚点 */}
      <div ref={bottomAnchorRef} style={{ height: '1px', flexShrink: 0, pointerEvents: 'none', visibility: 'hidden' }} />
    </div>
  )
}
