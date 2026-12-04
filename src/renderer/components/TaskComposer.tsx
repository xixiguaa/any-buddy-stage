import { memo, useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { createAnybuddyClients } from '../api/clients.js'
import { rendererApi } from '../api/bridge.js'
import { Input, Select, Button, Space, Divider, Checkbox, Tooltip, Modal, Tag, Image, Badge } from 'antd'
import {
  PlusOutlined,
  SendOutlined,
  SlidersOutlined,
  LinkOutlined,
  FolderOpenOutlined,
  FileTextOutlined,
  SettingOutlined,
  InfoCircleOutlined,
  CloseOutlined,
  RightOutlined,
  CompassOutlined,
  TeamOutlined,
  ThunderboltOutlined,
  EditOutlined,
  PictureOutlined,
  PaperClipOutlined,
  CloseCircleFilled,
} from '@ant-design/icons'
import type { CreateTaskInput, ExpertPreset, ModelApiMode, ModelConfig, TaskAttachment, TaskDraft, WorkspaceSummary, WorkspaceFileItem, LocalSkillItem } from '../../shared/types.js'
import { getExpertInitialPrompt, isExpertInitialPrompt } from '../../shared/prompts/index.js'
import { DEFAULT_WORKSPACE_LABEL } from '../../shared/constants.js'
import { useAppStore } from '../stores/app-store.js'
import { useNavigate } from 'react-router-dom'
/* 引入手写的丝滑 Popover 全局弹出层组件 */
import CustomPopover from './Popover.js'
/* 引入 TaskComposer 模块独立样式 */
import './TaskComposer.scss'
import './MentionMessageContent.scss'
import FileAttachmentBlock, { isImageAttachment } from './FileAttachmentBlock.js'
import ComposerCommandMenu from './ComposerCommandMenu.js'
import SkillIcon from './SkillIcon.js'
import {
  escapeHtml,
  extractMentionedSkillNames,
  formatMentionTextForTitle,
  isImageExtension,
  parseMentionSegments,
  serializeFileMention,
  serializeSkillMention,
} from '../utils/mention-format.js'

/** 输入框命令与文件引用触发状态 */
type CommandTriggerState = {
  /** 触发符号类型：'/' 选择技能，'@' 引用工作区文件 */
  type: '/' | '@'
  /** 触发符号后的实时筛选关键字 */
  query: string
}

/** 记录触发符在文本节点中的位置范围，供选中后精确替换为行内小块 */
type MentionRangeState = {
  type: '/' | '@'
  textNode: Text
  startOffset: number
  endOffset: number
}

/**
 * 创建行内 HTML Mention 小块元素（不可编辑胶囊）
 */
function createMentionChipElement(
  type: 'file' | 'skill',
  data: { name: string; path?: string },
): HTMLSpanElement {
  const chip = document.createElement('span')
  const isImage = type === 'file' && isImageExtension(data.path || data.name)
  chip.className = `mention-chip-inline is-${type}${isImage ? ' is-image' : ''}`
  chip.setAttribute('contenteditable', 'false')
  chip.setAttribute('data-mention-type', type)
  chip.setAttribute('data-name', data.name)
  if (data.path) {
    chip.setAttribute('data-path', data.path)
  }

  const iconSvg = type === 'skill'
    ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>'
    : isImage
      ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>'
      : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>'

  const titleText = type === 'file' ? (data.path || data.name) : `技能: ${data.name}`
  chip.innerHTML = `
    <span class="chip-icon">${iconSvg}</span>
    <span class="chip-name" title="${escapeHtml(titleText)}">${escapeHtml(data.name)}</span>
    <span class="chip-close" data-action="remove" title="移除">×</span>
  `
  return chip
}

/**
 * 将 contenteditable 编辑器 DOM 序列化为包含 @[...](file:...) / @[...](skill) 标记的文本
 */
function serializeEditorContent(editor: HTMLElement): string {
  let text = ''
  const traverse = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += (node.textContent ?? '').replace(/\u00A0/g, ' ')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return
    }

    const el = node as HTMLElement
    const mentionType = el.getAttribute('data-mention-type')
    if (mentionType === 'file') {
      const name = el.getAttribute('data-name') ?? ''
      const filePath = el.getAttribute('data-path') ?? ''
      text += serializeFileMention(name, filePath || undefined)
      return
    }
    if (mentionType === 'skill') {
      const name = el.getAttribute('data-name') ?? ''
      text += serializeSkillMention(name)
      return
    }
    if (el.tagName === 'BR') {
      text += '\n'
      return
    }

    const isBlock = el.tagName === 'DIV' || el.tagName === 'P'
    if (isBlock) {
      if (text.length > 0 && !text.endsWith('\n')) {
        text += '\n'
      }
      const isOnlyBr = el.childNodes.length === 1 && (el.firstChild as HTMLElement)?.tagName === 'BR'
      if (isOnlyBr) {
        if (text.length === 0 || text.endsWith('\n')) {
          text += '\n'
        }
        return
      }
      el.childNodes.forEach(child => traverse(child))
      return
    }

    el.childNodes.forEach(child => traverse(child))
  }

  editor.childNodes.forEach(child => traverse(child))
  if (!editor.querySelector('[data-mention-type]') && text.replace(/\n/g, '') === '') {
    return ''
  }
  return text
}

/**
 * 将序列化字符串重新渲染为 contenteditable 编辑器内的文本与内联小块节点
 */
function renderSerializedToEditor(editor: HTMLElement, serialized: string) {
  editor.innerHTML = ''
  if (!serialized) return

  const segments = parseMentionSegments(serialized)
  for (const segment of segments) {
    if (segment.type === 'text') {
      if (segment.text) {
        editor.appendChild(document.createTextNode(segment.text))
      }
    } else if (segment.type === 'file') {
      editor.appendChild(createMentionChipElement('file', { name: segment.name, path: segment.path }))
    } else {
      editor.appendChild(createMentionChipElement('skill', { name: segment.name }))
    }
  }
}

/** 浅比对两个字符串数组是否相同，避免对大体积 Base64 图片进行昂贵的 JSON.stringify */
function areStringArraysEqual(a?: string[], b?: string[]): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** 比较附件列表是否相同（通过 id 和 length 比对） */
function areAttachmentsEqual(a?: TaskAttachment[], b?: TaskAttachment[]): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.id !== b[i]?.id) return false
  }
  return true
}

/**
 * 独立的图片附件缩略图预览列表组件
 * 使用 React.memo 隔离渲染，避免在输入框打字时导致图片区域频繁重渲染或闪烁
 */
const AttachedImageGallery = memo(function AttachedImageGallery({
  images,
  onRemove,
}: {
  images: string[]
  onRemove: (index: number) => void
}) {
  if (images.length === 0) return null

  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '8px',
        padding: '8px 12px',
        background: '#ffffff',
        borderRadius: '8px',
        border: '1px solid #f1f5f9',
        // 开启 CSS 硬件加速与渲染隔离，确保图片位图常驻 GPU 独立纹理层，避免输入框文字变动引发图层重绘
        contain: 'paint layout',
        transform: 'translateZ(0)',
      }}
    >
      <Image.PreviewGroup>
        {images.map((imgUrl, index) => (
          <div
            key={`img_${index}_${imgUrl.slice(0, 32)}`}
            style={{
              position: 'relative',
              width: '64px',
              height: '64px',
              borderRadius: '8px',
              flexShrink: 0,
            }}
          >
            <Image
              src={imgUrl}
              width={64}
              height={64}
              style={{ objectFit: 'cover', borderRadius: '6px', border: '1px solid #cbd5e1' }}
            />
            <CloseCircleFilled
              onClick={(e) => {
                e.stopPropagation()
                onRemove(index)
              }}
              style={{
                position: 'absolute',
                top: '-6px',
                right: '-6px',
                fontSize: '16px',
                color: '#ef4444',
                background: '#ffffff',
                borderRadius: '50%',
                cursor: 'pointer',
                zIndex: 10,
              }}
            />
          </div>
        ))}
      </Image.PreviewGroup>
    </div>
  )
})

/** 是否在渲染层展示执行安全控制级别选择（当前默认完全访问权限，渲染层暂隐藏，保留全部逻辑与代码以便后续切回） */
const SHOW_PERMISSION_SELECTOR = false

// Custom icons matching the user's screenshot
const CraftIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginRight: 12 }}>
    <path d="M20.24 12.24a6 6 0 0 0-8.49-8.49L5 10.5V19h8.5z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M16 8L2 22" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M17.5 15H9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    {/* Sparkle star */}
    <path d="M19 3h.01M22 6h.01M16 6h.01" fill="currentColor" stroke="currentColor" strokeWidth="1.5" />
  </svg>
)

const AskIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginRight: 12 }}>
    <path d="M21 11.5C21 16.1944 16.9706 20 12 20C10.4289 20 8.95663 19.5969 7.68367 18.8911L3 20L4.25417 15.8236C3.4687 14.5772 3 13.0984 3 11.5C3 6.80558 7.02944 3 12 3C16.9706 3 21 6.80558 21 11.5Z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M9 11.5C9.5 12.5 14.5 12.5 15 11.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)

const PlanIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginRight: 12 }}>
    <rect x="5" y="4" width="14" height="16" rx="2" stroke="currentColor" strokeWidth="1.8" />
    <path d="M9 2H15V5H9V2Z" fill="currentColor" stroke="currentColor" strokeWidth="1" />
    <path d="M9 9H15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    <path d="M9 13H15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    <path d="M9 17H13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)

const ExpertIcon = ({ color = '#475569' }: { color?: string }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginRight: 12 }}>
    <circle cx="12" cy="13" r="7" stroke={color} strokeWidth="1.8" />
    <circle cx="9.5" cy="12.5" r="1" fill={color} />
    <circle cx="14.5" cy="12.5" r="1" fill={color} />
    <path d="M10.5 15.5C11 16 13 16 13.5 15.5" stroke={color} strokeWidth="1.5" strokeLinecap="round" />
    <path d="M12 6C12 4.5 14 3.5 15 4.5C16 5.5 14.5 7 12 7C10.5 7 9 8 9 9.5" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
  </svg>
)

const CheckIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style={{ marginRight: 8, color: '#0f172a' }}>
    <path d="M20 6L9 17L4 12" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const BoyAvatar = () => (
  <svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="16" cy="16" r="16" fill="#E0F2FE" />
    <path d="M9 16C9 11 11 9 16 9C21 9 23 11 23 16V18H9V16Z" fill="#1E293B" />
    <circle cx="16" cy="17" r="6" fill="#FED7AA" />
    <path d="M10 13C12 10 20 10 22 13C20 11 12 11 10 13Z" fill="#1E293B" />
    <path d="M9 12C10.5 10 14 10 15 12C16 10 19.5 10 21 12C20 9 11 9 9 12Z" fill="#1E293B" />
    <circle cx="14" cy="16.5" r="0.8" fill="#1E293B" />
    <circle cx="18" cy="16.5" r="0.8" fill="#1E293B" />
    <path d="M14.5 19C15 19.5 17 19.5 17.5 19" stroke="#1E293B" strokeWidth="0.8" strokeLinecap="round" />
    <circle cx="12.5" cy="17.8" r="0.6" fill="#FCA5A5" />
    <circle cx="19.5" cy="17.8" r="0.6" fill="#FCA5A5" />
    <circle cx="25" cy="25" r="5" fill="#22C55E" stroke="#FFFFFF" strokeWidth="1" />
    <path d="M23.5 24.5C23.5 23.7 24.2 23 25 23C25.8 23 26.5 23.7 26.5 24.5C26.5 25.3 25.8 26 25 26C24.7 26 24.5 25.9 24.3 25.8L23.5 26.2L23.7 25.4C23.6 25.1 23.5 24.8 23.5 24.5Z" fill="white" />
  </svg>
)

const MeituanAvatar = () => (
  <svg width="32" height="32" viewBox="0 0 32 32" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="16" cy="16" r="16" fill="#FEF08A" />
    <path d="M12 12C11 7 13 4 14 5C15 6 14.5 9 14 12" fill="#FACC15" stroke="#EAB308" strokeWidth="0.5" />
    <path d="M20 12C21 7 19 4 18 5C17 6 17.5 9 18 12" fill="#FACC15" stroke="#EAB308" strokeWidth="0.5" />
    <circle cx="16" cy="17" r="7" fill="#FACC15" />
    <ellipse cx="16" cy="18.5" rx="3.5" ry="2.2" fill="#FFFFFF" />
    <ellipse cx="14" cy="16" rx="0.8" ry="1.2" fill="#1E293B" />
    <ellipse cx="18" cy="16" rx="0.8" ry="1.2" fill="#1E293B" />
    <circle cx="16" cy="17.8" r="0.6" fill="#1E293B" />
    <path d="M15 19C15.5 19.5 16.5 19.5 17 19" stroke="#1E293B" strokeWidth="0.6" strokeLinecap="round" />
  </svg>
)

const getExpertAvatar = (name: string) => {
  if (/设计|design/i.test(name)) return <BoyAvatar />
  if (/文档|doc/i.test(name)) return <MeituanAvatar />
  if (/搜索|调试|research/i.test(name)) return <BoyAvatar />
  return <BoyAvatar />
}

const MODE_OPTIONS: CreateTaskInput['mode'][] = ['plan', 'craft', 'ask']

export default function TaskComposer({
  workspaces,
  onCreate,
  onSend,
  defaultWorkspaceId,
  // 新建任务默认进入 Craft 执行模式。
  defaultMode = 'craft',
  defaultModelId,
  defaultPermissionMode,
  defaultActiveExpertId,
  defaultActiveExpertTeamId,
  defaultSkillIds,
  defaultConnectorIds,
  draft,
  onDraftChange,
  onClearDraft,
  onPickWorkspace,
  hideWorkspacePicker = false,
  hideTitle = false,
  buttonLabel,
  isResponding = false,
  onStop,
  manageExpertsSourceTask,
}: {
  workspaces: WorkspaceSummary[]
  onCreate?: (input: CreateTaskInput, initialMessage: string, images?: string[], attachments?: TaskAttachment[]) => Promise<void>
  onSend?: (content: string, options: {
    mode: CreateTaskInput['mode']
    modelId: string
    skillIds: string[]
    connectorIds: string[]
    permissionMode: 'read_write' | 'full_access'
    expertIds: string[]
    activeExpertId?: string
    activeExpertTeamId?: string
    /** 用户上传附带的图片 Base64 / URL 数组 */
    images?: string[]
    attachments?: TaskAttachment[]
  }) => Promise<void>
  defaultWorkspaceId?: string
  defaultMode?: CreateTaskInput['mode']
  defaultModelId?: string
  defaultPermissionMode?: CreateTaskInput['permissionMode']
  defaultActiveExpertId?: string
  defaultActiveExpertTeamId?: string
  defaultSkillIds?: string[]
  defaultConnectorIds?: string[]
  draft?: TaskDraft
  onDraftChange?: (draft: Omit<TaskDraft, 'taskId' | 'updatedAt'>) => Promise<void> | void
  onClearDraft?: () => Promise<void> | void
  onPickWorkspace?: () => Promise<WorkspaceSummary | undefined> | WorkspaceSummary | undefined
  hideWorkspacePicker?: boolean
  hideTitle?: boolean
  buttonLabel?: string
  isResponding?: boolean
  onStop?: () => Promise<void> | void
  manageExpertsSourceTask?: {
    taskId: string
  }
}) {
  const navigate = useNavigate()
  const workspaceOptions = useMemo(() => workspaces.filter(workspace => !workspace.isArchived), [workspaces])
  const customModels = useAppStore(state => state.customModels)
  const saveCustomModels = useAppStore(state => state.saveCustomModels)
  const recentExperts = useAppStore(state => state.recentExperts)
  const experts = useAppStore(state => state.experts)
  const expertTeams = useAppStore(state => state.expertTeams)
  const fallbackModelId = useMemo(
    () => customModels.find(model => model.enabled)?.id ?? customModels[0]?.id ?? '',
    [customModels],
  )
  const effectiveModelId = defaultModelId || fallbackModelId
  const [title, setTitle] = useState('')
  const [message, setMessage] = useState(draft?.content ?? '')
  const [mode, setMode] = useState<CreateTaskInput['mode']>(defaultMode)
  const [modelId, setModelId] = useState(effectiveModelId)
  const [workspaceId, setWorkspaceId] = useState(defaultWorkspaceId ?? '')
  /* 优先从草稿读取，若无草稿则从任务默认绑定持久化状态中初始化技能与连接器 */
  const defaultSkillIdsStr = defaultSkillIds?.join(', ') || ''
  const defaultConnectorIdsStr = defaultConnectorIds?.join(', ') || 'mcp'
  const [skills, setSkills] = useState(draft?.selectedSkillIds ? draft.selectedSkillIds.join(', ') : defaultSkillIdsStr)
  const [connectors, setConnectors] = useState(draft?.selectedConnectorIds ? draft.selectedConnectorIds.join(', ') : defaultConnectorIdsStr)
  const [activeExpertId, setActiveExpertId] = useState<string | undefined>(draft?.selectedExpertId ?? draft?.selectedExpertIds?.[0] ?? defaultActiveExpertId)
  const [activeExpertTeamId, setActiveExpertTeamId] = useState<string | undefined>(draft?.selectedExpertTeamId ?? defaultActiveExpertTeamId)
  /* 规范化权限模式，默认采用 full_access（完全访问权限，走本地 Shell） */
  const normalizePermissionMode = (value?: CreateTaskInput['permissionMode']): 'read_write' | 'full_access' => {
    if (value === 'read_write' || value === 'full_access') {
      return value
    }
    return 'full_access'
  }
  const [permissionMode, setPermissionMode] = useState<'read_write' | 'full_access'>(() => normalizePermissionMode(defaultPermissionMode))
  const [busy, setBusy] = useState(false)

  /* 发送框附带的图片 Base64 列表 */
  const [attachedImages, setAttachedImages] = useState<string[]>(draft?.attachedImages ?? [])
  const [attachments, setAttachments] = useState<TaskAttachment[]>(draft?.attachments ?? [])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<HTMLDivElement | null>(null)
  const lastSyncedSerializedRef = useRef<string>('')
  const mentionRangeRef = useRef<MentionRangeState | null>(null)
  const isComposingRef = useRef(false)
  const workspaceFilesRequestIdRef = useRef(0)

  // `/` 技能弹出与 `@` 工作区文件引用弹出状态
  const [commandTrigger, setCommandTrigger] = useState<CommandTriggerState | null>(null)
  const [commandActiveIndex, setCommandActiveIndex] = useState(0)
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileItem[]>([])
  const [workspaceFilesLoading, setWorkspaceFilesLoading] = useState(false)

  // 当外部原因更新 message（切换任务草稿、灵感填充、召唤专家、发送清空）时同步回写编辑器 DOM
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    if (message !== lastSyncedSerializedRef.current) {
      renderSerializedToEditor(editor, message)
      lastSyncedSerializedRef.current = message
    }
  }, [message])

  /** 将 contenteditable 编辑器内容同步至受控 message 状态 */
  const syncEditorToState = useCallback(() => {
    const editor = editorRef.current
    if (!editor) return
    if (editor.innerHTML === '<br>') {
      editor.innerHTML = ''
    }
    const serialized = serializeEditorContent(editor)
    lastSyncedSerializedRef.current = serialized
    setMessage(serialized)
  }, [])

  /** 基于当前光标选区检测 `/` 或 `@` 命令触发上下文 */
  const detectTriggerFromSelection = useCallback(() => {
    const editor = editorRef.current
    if (!editor) {
      mentionRangeRef.current = null
      setCommandTrigger(null)
      return
    }
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0) {
      mentionRangeRef.current = null
      setCommandTrigger(null)
      return
    }
    const range = selection.getRangeAt(0)
    if (!range.collapsed || !editor.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) {
      mentionRangeRef.current = null
      setCommandTrigger(null)
      return
    }
    const textNode = range.startContainer as Text
    const cursorOffset = range.startOffset
    const beforeCursor = (textNode.textContent ?? '').slice(0, cursorOffset)
    const match = /(?:^|[\s\u00A0\n,，、;；:：([{（【"'"])([/@])([^\s\u00A0\n/@]*)$/.exec(beforeCursor)
    if (!match) {
      mentionRangeRef.current = null
      setCommandTrigger(null)
      return
    }

    const type = match[1] as '/' | '@'
    const query = match[2] ?? ''
    const startOffset = cursorOffset - query.length - 1
    mentionRangeRef.current = {
      type,
      textNode,
      startOffset,
      endOffset: cursorOffset,
    }
    setCommandTrigger({ type, query })
  }, [])

  // 记录当前组件绑定的 taskId，用于精准感知任务切换
  const currentTaskIdRef = useRef<string | undefined>(draft?.taskId)
  // 记录最近一次由本地向外派发的草稿快照，防止外部异步保存返回时触发反向覆盖和闪烁
  const lastEmittedDraftRef = useRef<Omit<TaskDraft, 'taskId' | 'updatedAt'> | null>(null)
  // 草稿自动保存的防抖定时器引用
  const draftDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 稳定的图片与附件移除回调，配合 memo 组件防止打字时重渲染
  const handleRemoveImage = useCallback((index: number) => {
    setAttachedImages(prev => prev.filter((_, i) => i !== index))
    // 同步清理 attachments 中的对应图片附件，避免幽灵残留
    setAttachments(prev => {
      let imageCounter = 0
      return prev.filter(att => {
        if (isImageAttachment(att)) {
          const isTarget = imageCounter === index
          imageCounter++
          return !isTarget
        }
        return true
      })
    })
  }, [])

  const handleRemoveAttachment = useCallback((index: number) => {
    setAttachments(prev => prev.filter((_, itemIndex) => itemIndex !== index))
  }, [])

  // 仅统计非图片文件的附件（图片统一在 attachedImages 预览画廊中展示与管理）
  const nonImageAttachments = useMemo(() => {
    return attachments.filter(att => !isImageAttachment(att))
  }, [attachments])

  // 总有效附件计数：图片预览数量 + 非图片文件数量
  const totalAttachmentCount = attachedImages.length + nonImageAttachments.length

  /* 处理粘贴或拖拽的图片文件，图片仍使用 Base64 以兼容视觉模型。 */
  const handleFilesAdded = useCallback(async (files: FileList | File[]) => {
    const imageFiles = Array.from(files).filter(f => f.type.startsWith('image/'))
    if (imageFiles.length === 0) return

    const readPromises = imageFiles.map(file => {
      return new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reject
        reader.readAsDataURL(file)
      })
    })

    try {
      const base64List = await Promise.all(readPromises)
      setAttachedImages(prev => [...prev, ...base64List])
    } catch {
      Modal.error({ centered: true, title: '读取图片失败', content: '无法读取所选图片文件。' })
    }
  }, [])

  /** 通过主进程原生选择器添加任意文件，只在渲染层保留元数据和源路径引用。 */
  const handleTriggerFilePick = async () => {
    try {
      const clients = createAnybuddyClients(rendererApi)
      const result = await clients.workspace.pickFiles()
      if (result.ok && result.data?.length) {
        const imageAttachments = result.data.filter(file => file.mimeType.startsWith('image/'))
        const otherAttachments = result.data.filter(file => !file.mimeType.startsWith('image/'))
        if (imageAttachments.length) {
          const imageData = await Promise.all(imageAttachments.map(async file => {
            const readResult = await clients.workspace.readFile(file.sourcePath, 'base64')
            return readResult.ok ? `data:${file.mimeType};base64,${readResult.data}` : null
          }))
          setAttachedImages(prev => [...prev, ...imageData.filter((item): item is string => Boolean(item))])
        }
        // 图片同时保留为普通附件，主进程会把它复制到任务工作区，供 Agent 通过文件工具读取。
        const selectedAttachments = [...imageAttachments, ...otherAttachments]
        if (selectedAttachments.length) setAttachments(prev => [...prev, ...selectedAttachments])
      } else if (!result.ok) {
        fileInputRef.current?.click()
      }
    } catch {
      // Electron API 不可用时仍允许使用隐藏 input 选择本地文件。
      fileInputRef.current?.click()
    }
  }

  /* 隐藏 HTML 文件选择框变更事件处理 */
  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const files = Array.from(e.target.files)
      void handleFilesAdded(files)
      const ordinaryFiles = files.reduce<TaskAttachment[]>((result, file) => {
        const sourcePath = (file as File & { path?: string }).path
        if (!sourcePath) return result
        const extension = file.name.split('.').pop()?.toLowerCase()
        result.push({
          id: `attachment_${crypto.randomUUID()}`,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          extension,
          sourcePath,
        })
        return result
      }, [])
      if (ordinaryFiles.length > 0) setAttachments(prev => [...prev, ...ordinaryFiles])
      e.target.value = ''
    }
  }

  /* 剪贴板粘贴处理：支持图片文件上传与纯文本无格式粘贴 */
  const handleEditorPaste = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    if (e.clipboardData.files && e.clipboardData.files.length > 0) {
      const imageFiles = Array.from(e.clipboardData.files).filter(f => f.type.startsWith('image/'))
      if (imageFiles.length > 0) {
        e.preventDefault()
        void handleFilesAdded(imageFiles)
        return
      }
    }

    const plainText = e.clipboardData.getData('text/plain')
    if (plainText) {
      e.preventDefault()
      const editor = editorRef.current
      const selection = window.getSelection()
      if (editor && selection && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0)
        if (editor.contains(range.commonAncestorContainer)) {
          range.deleteContents()
          const textNode = document.createTextNode(plainText)
          range.insertNode(textNode)
          const nextRange = document.createRange()
          nextRange.setStartAfter(textNode)
          nextRange.collapse(true)
          selection.removeAllRanges()
          selection.addRange(nextRange)
        }
      }
      syncEditorToState()
      detectTriggerFromSelection()
    }
  }, [detectTriggerFromSelection, handleFilesAdded, syncEditorToState])

  /* 拖拽图片放置处理 */
  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const files = Array.from(e.dataTransfer.files)
      void handleFilesAdded(files)
      const ordinaryFiles = files.reduce<TaskAttachment[]>((result, file) => {
        const sourcePath = (file as File & { path?: string }).path
        if (!sourcePath) return result
        result.push({
          id: `attachment_${crypto.randomUUID()}`,
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
          extension: file.name.split('.').pop()?.toLowerCase(),
          sourcePath,
        })
        return result
      }, [])
      if (ordinaryFiles.length > 0) setAttachments(prev => [...prev, ...ordinaryFiles])
    }
  }, [handleFilesAdded])

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
  }, [])

  /* 触发任意文件选择；图片由同一选择器加入后，统一在输入框预览。 */
  const handleTriggerImagePick = () => {
    void handleTriggerFilePick()
  }

  const hasAppliedInspirationRef = useRef(false)

  // 自动检测并载入灵感广场的“创作同款” Prompt
  useEffect(() => {
    const raw = sessionStorage.getItem('cclaw-inspiration-create-same-prompt')
    if (raw) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed.prompt) {
          setMessage(parsed.prompt)
          if (parsed.title) {
            setTitle(parsed.title)
          }
          hasAppliedInspirationRef.current = true
          /* 消费灵感提示词后清理 key */
          sessionStorage.removeItem('cclaw-inspiration-create-same-prompt')
        }
      } catch {
        // ignore
      }
    }
  }, [])

  // Popover visible states
  const [showModePopover, setShowModePopover] = useState(false)
  const [showModelPopover, setShowModelPopover] = useState(false)
  const [showSkillsPopover, setShowSkillsPopover] = useState(false)
  /* 已移除 showAttachPopover 状态 */
  const [showPermissionPopover, setShowPermissionPopover] = useState(false)
  const [showWorkspacePicker, setShowWorkspacePicker] = useState(false)
  const [hoveredItem, setHoveredItem] = useState<string | null>(null)
  const [showRecentExperts, setShowRecentExperts] = useState(false)

  // Search filter states
  const [skillSearch, setSkillSearch] = useState('')
  const [wsSearch, setWsSearch] = useState('')

  // Local model add state
  const [addingModel, setAddingModel] = useState(false)
  const [newModelName, setNewModelName] = useState('')
  const [newModelEndpoint, setNewModelEndpoint] = useState('')
  const [newModelKey, setNewModelKey] = useState('')
  const [selectedModelId, setSelectedModelId] = useState('') // This is used to store manually entered Model ID
  const [newModelApiMode, setNewModelApiMode] = useState<ModelApiMode>('auto')

  const closeModeAndExpertPopovers = useCallback(() => {
    setShowModePopover(false)
    setShowRecentExperts(false)
  }, [])

  const scheduleCloseModeAndExpertPopovers = useCallback(() => {
    window.setTimeout(() => {
      closeModeAndExpertPopovers()
    }, 0)
  }, [closeModeAndExpertPopovers])

  // Close both popovers when clicking outside either popover or the trigger button
  useEffect(() => {
    if (!showModePopover && !showRecentExperts) return

    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement

      const insideMode = target.closest('.mode-popover-container')
      const insideExperts = target.closest('.experts-popover-container')
      const insideTrigger = target.closest('.mode-trigger-btn')
      const insideExpertTrigger = target.closest('.expert-trigger-btn')

      if (!insideMode && !insideExperts && !insideTrigger && !insideExpertTrigger) {
        scheduleCloseModeAndExpertPopovers()
      }
    }

    document.addEventListener('mousedown', handleOutsideClick, true)
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick, true)
    }
  }, [scheduleCloseModeAndExpertPopovers, showModePopover, showRecentExperts])

  // 从本地 .agents/skills 目录加载技能列表
  const [localSkills, setLocalSkills] = useState<LocalSkillItem[]>([])
  const [skillsLoaded, setSkillsLoaded] = useState(false)
  useEffect(() => {
    // 使用 Anybuddy API 客户端获取技能
    const clients = createAnybuddyClients(rendererApi)
    void clients.config.listSkills().then(result => {
      if (result.ok) {
        setLocalSkills(result.data)
      }
      setSkillsLoaded(true)
    })
  }, [])

  const selectedSkillsList = useMemo(() => {
    const parsed = skills.split(',').map(s => s.trim()).filter(Boolean)
    if (!skillsLoaded) return parsed
    return parsed.filter(s => localSkills.some(item => item.name === s))
  }, [skills, localSkills, skillsLoaded])

  /** 拉取当前选中工作区下的文件列表，供 `@` 引用弹出框展示 */
  const loadWorkspaceFiles = useCallback(async (targetWorkspaceId: string) => {
    if (!targetWorkspaceId) {
      setWorkspaceFiles([])
      setWorkspaceFilesLoading(false)
      return
    }
    const requestId = ++workspaceFilesRequestIdRef.current
    setWorkspaceFilesLoading(true)
    try {
      const clients = createAnybuddyClients(rendererApi)
      const result = await clients.workspace.listFiles(targetWorkspaceId)
      if (requestId !== workspaceFilesRequestIdRef.current) return
      if (result.ok) {
        setWorkspaceFiles(result.data)
      } else {
        setWorkspaceFiles([])
      }
    } catch {
      if (requestId === workspaceFilesRequestIdRef.current) {
        setWorkspaceFiles([])
      }
    } finally {
      if (requestId === workspaceFilesRequestIdRef.current) {
        setWorkspaceFilesLoading(false)
      }
    }
  }, [])

  // 进入 `@` 引用模式或切换工作区时加载文件列表
  useEffect(() => {
    if (commandTrigger?.type === '@') {
      void loadWorkspaceFiles(workspaceId)
    }
  }, [commandTrigger?.type, workspaceId, loadWorkspaceFiles])

  // `/` 或 `@` 弹出菜单的实时关键字过滤
  const commandQuery = commandTrigger?.query.trim().toLowerCase() ?? ''
  const commandSkills = useMemo(() => {
    if (commandTrigger?.type !== '/') return []
    if (!commandQuery) return localSkills
    return localSkills.filter(skill => (
      skill.name.toLowerCase().includes(commandQuery)
      || (skill.description && skill.description.toLowerCase().includes(commandQuery))
    ))
  }, [commandTrigger?.type, commandQuery, localSkills])

  const commandFiles = useMemo(() => {
    if (commandTrigger?.type !== '@') return []
    if (!commandQuery) return workspaceFiles
    return workspaceFiles.filter(file => (
      file.name.toLowerCase().includes(commandQuery)
      || file.relativePath.toLowerCase().includes(commandQuery)
    ))
  }, [commandTrigger?.type, commandQuery, workspaceFiles])

  // 触发类型或筛选词变更时重置键盘高亮项为首项
  useEffect(() => {
    setCommandActiveIndex(0)
  }, [commandTrigger?.type, commandTrigger?.query])

  /** 将选中的技能或文件在光标位置插入为行内 HTML 小块 */
  const insertMentionChipAtTrigger = useCallback((
    type: 'file' | 'skill',
    data: { name: string; path?: string },
  ) => {
    const editor = editorRef.current
    if (!editor) return

    const chip = createMentionChipElement(type, data)
    editor.focus()

    const selection = window.getSelection()
    let insertRange: Range | null = null
    const expectedTriggerChar: '/' | '@' = type === 'skill' ? '/' : '@'
    const saved = mentionRangeRef.current
    mentionRangeRef.current = null

    if (saved && saved.type === expectedTriggerChar && editor.contains(saved.textNode)) {
      const nodeLength = saved.textNode.textContent?.length ?? 0
      const safeStart = Math.max(0, Math.min(saved.startOffset, nodeLength))
      const safeEnd = Math.max(safeStart, Math.min(saved.endOffset, nodeLength))
      if (safeEnd > safeStart) {
        saved.textNode.deleteData(safeStart, safeEnd - safeStart)
      }
      insertRange = document.createRange()
      insertRange.setStart(saved.textNode, safeStart)
      insertRange.collapse(true)
    } else if (selection && selection.rangeCount > 0) {
      const curRange = selection.getRangeAt(0)
      if (editor.contains(curRange.commonAncestorContainer)) {
        // 兜底检查当前光标前是否存在尚未清理的触发符及筛选词
        if (curRange.collapsed && curRange.startContainer.nodeType === Node.TEXT_NODE) {
          const textNode = curRange.startContainer as Text
          const cursorOffset = curRange.startOffset
          const beforeCursor = (textNode.textContent ?? '').slice(0, cursorOffset)
          const match = /(?:^|[\s\u00A0\n,，、;；:：([{（【"'"])([/@])([^\s\u00A0\n/@]*)$/.exec(beforeCursor)
          if (match && match[1] === expectedTriggerChar) {
            const startOffset = cursorOffset - (match[2]?.length ?? 0) - 1
            if (cursorOffset > startOffset) {
              textNode.deleteData(startOffset, cursorOffset - startOffset)
            }
            insertRange = document.createRange()
            insertRange.setStart(textNode, startOffset)
            insertRange.collapse(true)
          }
        }
        if (!insertRange) {
          insertRange = curRange
          insertRange.deleteContents()
        }
      }
    }

    if (!insertRange) {
      insertRange = document.createRange()
      insertRange.selectNodeContents(editor)
      insertRange.collapse(false)
    }

    insertRange.insertNode(chip)
    const spaceNode = document.createTextNode('\u00A0')
    chip.after(spaceNode)

    const nextRange = document.createRange()
    nextRange.setStartAfter(spaceNode)
    nextRange.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(nextRange)

    setCommandTrigger(null)
    syncEditorToState()
  }, [syncEditorToState])

  /** 从 `/` 弹出框选中技能：插入行内技能小块，并同步挂载到已加载技能列表 */
  const handleSelectCommandSkill = useCallback((skill: LocalSkillItem) => {
    insertMentionChipAtTrigger('skill', { name: skill.name })
    if (!selectedSkillsList.includes(skill.name)) {
      setSkills([...selectedSkillsList, skill.name].join(', '))
    }
  }, [insertMentionChipAtTrigger, selectedSkillsList])

  /** 从 `@` 弹出框选中工作区文件：插入行内文件小块 */
  const handleSelectCommandFile = useCallback((file: WorkspaceFileItem) => {
    insertMentionChipAtTrigger('file', { name: file.name, path: file.relativePath })
  }, [insertMentionChipAtTrigger])

  /** 处理编辑器内点击事件（支持点击胶囊小块上的 × 按钮移除） */
  const handleEditorClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement
    if (target.dataset.action === 'remove' || target.classList.contains('chip-close')) {
      const chip = target.closest('.mention-chip-inline')
      if (chip) {
        chip.remove()
        syncEditorToState()
        editorRef.current?.focus()
      }
      setCommandTrigger(null)
      mentionRangeRef.current = null
      return
    }
    if (!isComposingRef.current) {
      detectTriggerFromSelection()
    }
  }, [detectTriggerFromSelection, syncEditorToState])

  const selectedConnectorsList = useMemo(() => {
    const parsed = connectors.split(',').map(c => c.trim()).filter(Boolean)
    const allowed = ['wechat', 'dingtalk', 'mcp', 'filesystem', 'web-search']
    return parsed.filter(c => allowed.includes(c))
  }, [connectors])

  const onDraftChangeRef = useRef(onDraftChange)

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange
  }, [onDraftChange])

  // 当外部传入的默认工作空间发生变化时，同步更新选中的工作空间
  useEffect(() => {
    if (defaultWorkspaceId !== undefined) {
      setWorkspaceId(defaultWorkspaceId)
    }
  }, [defaultWorkspaceId])

  useEffect(() => {
    setPermissionMode(normalizePermissionMode(defaultPermissionMode))
  }, [defaultPermissionMode])

  useEffect(() => {
    setMode(defaultMode)
  }, [defaultMode])

  useEffect(() => {
    if (defaultModelId) {
      setModelId(defaultModelId)
    }
  }, [defaultModelId])

  useEffect(() => {
    if (modelId) {
      const hasCurrent = customModels.some(model => model.id === modelId)
      if (!hasCurrent && effectiveModelId) {
        setModelId(effectiveModelId)
      }
    } else if (effectiveModelId) {
      setModelId(effectiveModelId)
    }
  }, [customModels, effectiveModelId, modelId])

  // 召唤状态以当前任务或草稿中的 ID 为准，避免不同任务共享全局选择。
  const summonedExpert = useMemo(() => experts.find(expert => expert.id === activeExpertId), [activeExpertId, experts])
  const summonedExpertTeam = useMemo(() => expertTeams.find(team => team.id === activeExpertTeamId), [activeExpertTeamId, expertTeams])
  const expertSelected = Boolean(summonedExpert)

  // 应用专家选择并同步挂载技能与初始提示词
  function applyExpertSelection(expert: ExpertPreset | null) {
    if (!expert) {
      setActiveExpertId(undefined)
      setSkills('')
      if (onCreate) {
        // 如果当前输入框内容是某位专家的默认 initialPrompt，清空输入框
        const isCurrentInitialPrompt = summonedExpert
          ? isExpertInitialPrompt(message, summonedExpert)
          : experts.some(e => isExpertInitialPrompt(message, e))
        if (isCurrentInitialPrompt) {
          setMessage('')
        }
      }
      return
    }

    setActiveExpertId(expert.id)
    setActiveExpertTeamId(undefined)
    setSkills(expert.skills.join(', '))
    if (onCreate) {
      // 在新建任务模式下，如果输入框为空或者为已有专家的初始 Prompt，自动填充选定专家的 initialPrompt
      const canOverwriteMessage =
        !message.trim() ||
        (summonedExpert ? isExpertInitialPrompt(message, summonedExpert) : false) ||
        experts.some(e => isExpertInitialPrompt(message, e))

      if (canOverwriteMessage) {
        setMessage(getExpertInitialPrompt(expert))
      }
    }
  }

  // 切换专家选中状态
  function toggleExpertSelection(expert: ExpertPreset) {
    if (activeExpertId === expert.id) {
      applyExpertSelection(null)
    } else {
      applyExpertSelection(expert)
    }
  }

  function closeExpertPopovers() {
    setShowRecentExperts(false)
    setShowModePopover(false)
  }

  useEffect(() => {
    if (!draft) {
      return
    }

    const isTaskSwitched = draft.taskId !== currentTaskIdRef.current
    if (isTaskSwitched) {
      // 切换任务：更新追踪的 taskId 并清空防抖定时器，强制加载新任务草稿
      currentTaskIdRef.current = draft.taskId
      lastEmittedDraftRef.current = null
      if (draftDebounceTimerRef.current) {
        clearTimeout(draftDebounceTimerRef.current)
        draftDebounceTimerRef.current = null
      }
      if (!hasAppliedInspirationRef.current) {
        setMessage(draft.content)
      }
      if (draft.selectedMode) {
        setMode(draft.selectedMode)
      }
      setSkills(draft.selectedSkillIds.join(', '))
      setConnectors(draft.selectedConnectorIds.join(', '))
      setActiveExpertId(draft.selectedExpertId ?? draft.selectedExpertIds?.[0])
      setActiveExpertTeamId(draft.selectedExpertTeamId)
      setAttachedImages(draft.attachedImages ?? [])
      setAttachments(draft.attachments ?? [])
      return
    }

    // 若本地处于防抖输入等待状态（即用户正在连续打字输入中），坚决不被外部旧草稿覆盖，防止文字跳动与闪烁
    if (draftDebounceTimerRef.current) {
      return
    }

    // 检查此更新是否为本地主动派发保存后的异步回显（Echo）
    const lastEmitted = lastEmittedDraftRef.current
    if (lastEmitted) {
      const isEcho =
        lastEmitted.content === draft.content &&
        lastEmitted.selectedMode === draft.selectedMode &&
        areStringArraysEqual(lastEmitted.selectedSkillIds, draft.selectedSkillIds) &&
        areStringArraysEqual(lastEmitted.selectedConnectorIds, draft.selectedConnectorIds) &&
        lastEmitted.selectedExpertId === draft.selectedExpertId &&
        lastEmitted.selectedExpertTeamId === draft.selectedExpertTeamId &&
        areStringArraysEqual(lastEmitted.attachedImages, draft.attachedImages) &&
        areAttachmentsEqual(lastEmitted.attachments, draft.attachments)

      if (isEcho) {
        return
      }
    }

    // 针对外部主动更新草稿场景（非任务切换、非自身回显）进行安全合流
    const nextSkills = draft.selectedSkillIds.join(', ')
    const nextConnectors = draft.selectedConnectorIds.join(', ')
    const nextExpertId = draft.selectedExpertId ?? draft.selectedExpertIds?.[0] ?? ''
    const nextExpertTeamId = draft.selectedExpertTeamId ?? ''
    if (
      draft.content === message &&
      draft.selectedMode === mode &&
      nextSkills === skills &&
      nextConnectors === connectors &&
      nextExpertId === (activeExpertId ?? '') &&
      nextExpertTeamId === (activeExpertTeamId ?? '') &&
      areStringArraysEqual(draft.attachedImages, attachedImages) &&
      areAttachmentsEqual(draft.attachments, attachments)
    ) {
      return
    }

    /* 若本次初始化已充填灵感 Prompt，避免被异步加载的旧草稿内容覆盖 */
    if (!hasAppliedInspirationRef.current) {
      setMessage(draft.content)
    }
    if (draft.selectedMode) {
      setMode(draft.selectedMode)
    }
    setSkills(nextSkills)
    setConnectors(nextConnectors)
    setActiveExpertId(draft.selectedExpertId ?? draft.selectedExpertIds?.[0])
    setActiveExpertTeamId(draft.selectedExpertTeamId)
    if (draft.attachedImages) {
      setAttachedImages(draft.attachedImages)
    }
    setAttachments(draft.attachments ?? [])
  }, [draft?.taskId, draft?.updatedAt])

  useEffect(() => {
    if (draft) return
    setActiveExpertId(defaultActiveExpertId)
    setActiveExpertTeamId(defaultActiveExpertTeamId)
    setSkills(defaultSkillIdsStr)
    setConnectors(defaultConnectorIdsStr)
    if (onCreate && !hasAppliedInspirationRef.current) {
      setMessage('')
    }
  }, [defaultActiveExpertId, defaultActiveExpertTeamId, defaultSkillIdsStr, defaultConnectorIdsStr, draft, onCreate])

  // 表单状态变动时防抖 400ms 保存草稿，避免打字期间高频序列化和 IPC 导致主线程掉帧卡顿与闪烁
  useEffect(() => {
    const currentDraftData: Omit<TaskDraft, 'taskId' | 'updatedAt'> = {
      content: message,
      selectedMode: mode,
      selectedSkillIds: selectedSkillsList,
      selectedConnectorIds: selectedConnectorsList,
      selectedExpertIds: activeExpertId ? [activeExpertId] : [],
      selectedExpertId: activeExpertId,
      selectedExpertTeamId: activeExpertTeamId,
      attachedImages,
      attachments,
    }

    if (draftDebounceTimerRef.current) {
      clearTimeout(draftDebounceTimerRef.current)
    }

    draftDebounceTimerRef.current = setTimeout(() => {
      draftDebounceTimerRef.current = null
      lastEmittedDraftRef.current = currentDraftData
      onDraftChangeRef.current?.(currentDraftData)
    }, 400)

    return () => {
      if (draftDebounceTimerRef.current) {
        clearTimeout(draftDebounceTimerRef.current)
      }
    }
  }, [activeExpertId, activeExpertTeamId, mode, selectedConnectorsList, message, selectedSkillsList, attachedImages, attachments])

  async function handlePickWorkspace() {
    const workspace = await onPickWorkspace?.()
    if (!workspace) {
      return
    }
    setWorkspaceId(workspace.id)
  }

  async function handleSubmit() {
    const initialMessage = (editorRef.current ? serializeEditorContent(editorRef.current) : message).trim()
    if (!initialMessage && attachedImages.length === 0 && attachments.length === 0) return
    if (!modelId) {
      Modal.warning({ centered: true, title: '请选择模型', content: '当前没有可用模型，请先添加或启用一个模型配置。' })
      setShowModelPopover(true)
      return
    }
    // 合并底部技能栏与文本中通过 / 插入的行内技能小块
    const mergedSkillIds = Array.from(new Set([
      ...selectedSkillsList,
      ...extractMentionedSkillNames(initialMessage),
    ]))
    setBusy(true)
    try {
      if (onSend) {
        await onSend(initialMessage, {
          mode,
          modelId,
          skillIds: mergedSkillIds,
          connectorIds: selectedConnectorsList,
          permissionMode,
          expertIds: activeExpertId ? [activeExpertId] : [],
          activeExpertId,
          activeExpertTeamId,
          images: attachedImages,
          attachments,
        })
      } else if (onCreate) {
        const readableText = formatMentionTextForTitle(initialMessage)
        const taskTitle = readableText.split('\n')[0]?.trim().slice(0, 50) || (attachedImages.length > 0 ? '图片分析任务' : attachments.length > 0 ? '文件分析任务' : '新任务')
        await onCreate(
          {
            title: taskTitle,
            mode,
            modelId,
            workspaceId: workspaceId || undefined,
            additionalWorkspaceIds: [],
            permissionMode,
            connectorIds: selectedConnectorsList,
            skillIds: mergedSkillIds,
            expertIds: activeExpertId ? [activeExpertId] : [],
            activeExpertId,
            activeExpertTeamId,
          },
          initialMessage,
          attachedImages,
          attachments,
        )
      }
      if (draftDebounceTimerRef.current) {
        clearTimeout(draftDebounceTimerRef.current)
        draftDebounceTimerRef.current = null
      }
      lastEmittedDraftRef.current = null
      await onClearDraft?.()
      mentionRangeRef.current = null
      setCommandTrigger(null)
      if (editorRef.current) {
        editorRef.current.innerHTML = ''
      }
      lastSyncedSerializedRef.current = ''
      setMessage('')
      setAttachedImages([])
      setAttachments([])
    } catch (error) {
      Modal.error({
        centered: true,
        title: onSend ? '发送失败' : '创建任务失败',
        content: error instanceof Error ? error.message : '发生未知错误，请查看控制台日志。',
      })
    } finally {
      setBusy(false)
    }
  }

  async function handleStop() {
    if (!onStop) return
    setBusy(true)
    try {
      await onStop()
    } catch (error) {
      Modal.error({
        centered: true,
        title: '停止失败',
        content: error instanceof Error ? error.message : '停止任务时发生未知错误。',
      })
    } finally {
      setBusy(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // 兼容中文输入法拼音确认（输入法打字选词时按 Enter 不触发发送或菜单确认，避免破坏正在合成的文字）
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return
    }

    // 弹出 `/` 技能或 `@` 文件菜单时优先处理上下选择、确认与 Esc 关闭
    if (commandTrigger) {
      const activeItemsCount = commandTrigger.type === '/' ? commandSkills.length : commandFiles.length
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (activeItemsCount > 0) {
          setCommandActiveIndex(prev => (prev + 1) % activeItemsCount)
        }
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (activeItemsCount > 0) {
          setCommandActiveIndex(prev => (prev - 1 + activeItemsCount) % activeItemsCount)
        }
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        mentionRangeRef.current = null
        setCommandTrigger(null)
        return
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        if (activeItemsCount > 0) {
          e.preventDefault()
          const safeIndex = Math.min(commandActiveIndex, activeItemsCount - 1)
          if (commandTrigger.type === '/') {
            const selectedSkill = commandSkills[safeIndex]
            if (selectedSkill) {
              handleSelectCommandSkill(selectedSkill)
            }
          } else {
            const selectedFile = commandFiles[safeIndex]
            if (selectedFile) {
              handleSelectCommandFile(selectedFile)
            }
          }
          return
        }
        if (e.key === 'Enter') {
          e.preventDefault()
          mentionRangeRef.current = null
          setCommandTrigger(null)
          return
        }
      }
    }

    if (isResponding) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSubmit()
    }
  }

  const allModels = useMemo(() => {
    return customModels.map(model => ({
      label: model.name,
      value: model.id,
      provider: model.provider,
      modelName: model.modelName,
      isCustom: model.provider !== 'builtin',
      enabled: model.enabled,
    }))
  }, [customModels])

  const availableSkills = useMemo(() => {
    if (!skillSearch.trim()) return localSkills
    return localSkills.filter(s => s.name.toLowerCase().includes(skillSearch.toLowerCase()) || (s.description && s.description.toLowerCase().includes(skillSearch.toLowerCase())))
  }, [localSkills, skillSearch])

  const handleRemoveCustomModel = async (nameToRemove: string) => {
    Modal.confirm({
      centered: true,
      title: '删除模型',
      content: `确定要删除自定义模型 "${nameToRemove}" 吗？`,
      okText: '确定',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        const updated = customModels.filter(m => m.id !== nameToRemove)
        await saveCustomModels(updated)
        if (modelId === nameToRemove) {
          setModelId(updated.find(model => model.enabled)?.id ?? updated[0]?.id ?? '')
        }
        Modal.success({ centered: true, title: '删除成功', content: '自定义模型已删除' })
      }
    })
  }

  const handleAddLocalModel = async () => {
    if (!newModelEndpoint.trim()) {
      Modal.error({ centered: true, title: '添加失败', content: '接口地址不能为空' })
      return
    }
    if (!selectedModelId.trim()) {
      Modal.error({ centered: true, title: '添加失败', content: '模型型号不能为空' })
      return
    }
    const now = new Date().toISOString()
    const finalName = newModelName.trim() || selectedModelId.trim()
    const normalizedId = finalName.toLowerCase().replace(/[^a-z0-9-_]+/g, '-')
    const apiKeyRef = newModelKey.trim()
    const normalizedEndpoint = newModelEndpoint.trim().replace(/\/+$/, '')
    const inferredApiMode: ModelApiMode = /deepseek/i.test(normalizedEndpoint) ? 'chat_completions' : newModelApiMode
    const newModel: ModelConfig = {
      id: normalizedId,
      name: finalName,
      provider: 'openai_compatible',
      baseUrl: normalizedEndpoint,
      apiKeyRef: apiKeyRef || undefined,
      modelName: selectedModelId.trim(),
      apiMode: inferredApiMode,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    const updated = [...customModels, newModel]
    await saveCustomModels(updated)
    setModelId(newModel.id)
    setNewModelName('')
    setNewModelEndpoint('')
    setNewModelKey('')
    setSelectedModelId('')
    setNewModelApiMode('auto')
    setAddingModel(false)
    Modal.success({ centered: true, title: '保存成功', content: '自定义模型已添加' })
  }

  const requestPermissionChange = (nextPermissionMode: typeof permissionMode) => {
    setPermissionMode(nextPermissionMode)
    setShowPermissionPopover(false)
  }

  const currentWorkspaceName = useMemo(() => {
    const ws = workspaceOptions.find(w => w.id === workspaceId)
    return ws ? ws.name : DEFAULT_WORKSPACE_LABEL
  }, [workspaceId, workspaceOptions])

  const filteredWorkspaceOptions = useMemo(() => {
    if (!wsSearch.trim()) return workspaceOptions
    return workspaceOptions.filter(w => w.name.toLowerCase().includes(wsSearch.toLowerCase()))
  }, [wsSearch, workspaceOptions])

  return (
    /* 采用符合视觉设计的卡片容器样式，支持拖拽图片上传 */
    <div
      className="task-composer-card"
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '12px'
      }}
    >
      {/* 隐藏的任意文件选择 input 节点，仅作为 IPC 不可用时的降级入口 */}
      <input type="file" ref={fileInputRef} accept="*/*" multiple style={{ display: 'none' }} onChange={handleFileInputChange} />
      {/* Summoned Expert / Expert Team Tag Badge */}
      {(summonedExpert || summonedExpertTeam) && (
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '8px 12px',
          background: '#ffffff',
          borderRadius: '8px',
          border: '1px solid #f1f5f9'
        }}>
          <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 500 }}>已召唤:</span>
          {summonedExpert && (
            <Tag
              closable
              onClose={() => {
                applyExpertSelection(null)
              }}
              icon={<ThunderboltOutlined style={{ color: '#565AFD' }} />}
              style={{
                borderRadius: '12px',
                padding: '2px 10px',
                fontSize: '12px',
                fontWeight: 600,
                margin: 0,
                background: '#EEF0FF',
                color: '#565AFD',
                border: '1px solid #D8DAFE',
              }}
            >
              专家: {summonedExpert.name}
            </Tag>
          )}
          {summonedExpertTeam && (
            <Tag
              closable
              onClose={() => {
                const teamPrompt = `帮我通过 ${summonedExpertTeam.name} 解决问题：`
                if (onCreate && message.trim() === teamPrompt.trim()) {
                  setMessage('')
                }
                setActiveExpertTeamId(undefined)
              }}
              icon={<TeamOutlined style={{ color: '#565AFD' }} />}
              style={{
                borderRadius: '12px',
                padding: '2px 10px',
                fontSize: '12px',
                fontWeight: 600,
                margin: 0,
                background: '#EEF0FF',
                color: '#565AFD',
                border: '1px solid #D8DAFE',
              }}
            >
              专家团: {summonedExpertTeam.name} ({summonedExpertTeam.members.map(m => m.name).join(' / ')})
            </Tag>
          )}
        </div>
      )}

      {/* 已选图片缩略图预览列表，已通过 memo 组件隔离，打字时不会重复渲染或闪烁 */}
      <AttachedImageGallery images={attachedImages} onRemove={handleRemoveImage} />

      {/* 已选非图片附件列表，已通过 memo 组件隔离 */}
      <FileAttachmentBlock
        attachments={attachments}
        removable
        onRemove={handleRemoveAttachment}
      />

      {/* 主混排输入栏，包裹封装好的 CustomPopover 实现 `/` 选择技能与 `@` 引用工作区文件内联小块 */}
      <CustomPopover
        open={Boolean(commandTrigger)}
        onOpenChange={(open: boolean) => {
          if (!open) {
            mentionRangeRef.current = null
            setCommandTrigger(null)
          }
        }}
        trigger="manual"
        placement="topLeft"
        width={360}
        style={{ display: 'block', width: '100%' }}
        contentStyle={{ padding: 0, overflow: 'hidden' }}
        content={
          commandTrigger ? (
            <ComposerCommandMenu
              triggerType={commandTrigger.type}
              query={commandTrigger.query}
              activeIndex={commandActiveIndex}
              onActiveIndexChange={setCommandActiveIndex}
              skills={commandSkills}
              selectedSkillNames={selectedSkillsList}
              onSelectSkill={handleSelectCommandSkill}
              files={commandFiles}
              filesLoading={workspaceFilesLoading}
              hasWorkspace={Boolean(workspaceId)}
              workspaceName={workspaceId ? currentWorkspaceName : undefined}
              onSelectFile={handleSelectCommandFile}
              onOpenWorkspacePicker={
                !hideWorkspacePicker
                  ? () => {
                      mentionRangeRef.current = null
                      setCommandTrigger(null)
                      setShowWorkspacePicker(true)
                    }
                  : undefined
              }
            />
          ) : null
        }
      >
        <div
          ref={editorRef}
          className={`task-composer-editable${busy ? ' is-disabled' : ''}`}
          contentEditable={!busy}
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          data-placeholder={onSend ? '描述后续步骤，输入 / 选择技能，@ 引用工作区文件...' : '描述你的任务，输入 / 选择技能，@ 引用工作区文件'}
          onInput={() => {
            syncEditorToState()
            if (!isComposingRef.current) {
              detectTriggerFromSelection()
            }
          }}
          onCompositionStart={() => {
            isComposingRef.current = true
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false
            syncEditorToState()
            detectTriggerFromSelection()
          }}
          onClick={handleEditorClick}
          onKeyUp={event => {
            if (['ArrowUp', 'ArrowDown', 'Enter', 'Escape', 'Tab'].includes(event.key) || isComposingRef.current) {
              return
            }
            detectTriggerFromSelection()
          }}
          onKeyDown={handleKeyDown}
          onPaste={handleEditorPaste}
        />
      </CustomPopover>

      {/* Floating Option Pills & Actions Bar */}
      <div style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '12px',
        paddingTop: '4px'
      }}>
        {/* Configuration Selectors */}
        <Space wrap size={6}>
          {/* Mode Option */}
          <CustomPopover
            open={showModePopover}
            onOpenChange={(open: boolean) => {
              setShowModePopover(open)
              if (!open) {
                setShowRecentExperts(false)
              }
            }}
            className="mode-popover-container"
            contentStyle={{ padding: '6px 8px' }}
            content={
              showModePopover ? (
              <div style={{ width: '180px', display: 'flex', flexDirection: 'column', gap: '2px', position: 'relative' }}>
                {[
                  { value: 'plan', label: 'Plan', icon: <PlanIcon />, desc: 'PLAN (规划模式): 生成分步方案，确认后继续执行' },
                  { value: 'craft', label: 'Craft', icon: <CraftIcon />, desc: 'CRAFT (执行模式): 完全自主的代码改写与写入' },
                  { value: 'ask', label: 'Ask', icon: <AskIcon />, desc: 'ASK (问答模式): 快速问答与检索，不改动代码' }
                ].map(opt => {
                  const isSelected = mode === opt.value
                  const isHovered = hoveredItem === opt.value
                  return (
                    <div
                      key={opt.value}
                      onClick={() => {
                        setMode(opt.value as any)
                        setShowModePopover(false)
                      }}
                      onMouseEnter={() => setHoveredItem(opt.value)}
                      onMouseLeave={() => setHoveredItem(null)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        padding: '10px 12px',
                        borderRadius: '8px',
                        cursor: 'pointer',
                        background: (isSelected || isHovered) ? '#f1f5f9' : 'transparent',
                        transition: 'background 0.2s',
                        userSelect: 'none'
                      }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', color: '#1e293b' }}>
                        {opt.icon}
                      </span>
                      <span style={{ fontSize: '14px', fontWeight: 500, color: '#1e293b', flex: 1 }}>
                        {opt.label}
                      </span>
                      {isSelected && <CheckIcon />}
                      <Tooltip title={opt.desc} placement="right" mouseEnterDelay={0.5}>
                        <InfoCircleOutlined
                          style={{
                            color: '#94a3b8',
                            fontSize: '14px',
                            cursor: 'help'
                          }}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </Tooltip>
                    </div>
                  )
                })}

                <Divider style={{ margin: '6px 0' }} />

                <div style={{ position: 'relative' }}>
                  <div
                    className="expert-trigger-btn"
                    onClick={(event) => {
                      event.stopPropagation()
                      setShowRecentExperts(prev => !prev)
                    }}
                    onMouseEnter={() => setHoveredItem('expert')}
                    onMouseLeave={() => setHoveredItem(null)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      background: (expertSelected || hoveredItem === 'expert' || showRecentExperts) ? '#f1f5f9' : 'transparent',
                      transition: 'background 0.2s',
                      userSelect: 'none'
                    }}
                  >
                    {expertSelected && summonedExpert ? (
                      <div style={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, gap: '10px' }}>
                        {getExpertAvatar(summonedExpert.name)}
                        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
                          <span style={{ fontSize: '13px', fontWeight: 600, color: '#334155', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {summonedExpert.name}
                          </span>
                          <span style={{ fontSize: '11px', color: '#94a3b8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {summonedExpert.description || ''}
                          </span>
                        </div>
                        <CheckIcon />
                      </div>
                    ) : (
                      <>
                        <span style={{ display: 'flex', alignItems: 'center', color: '#1e293b' }}>
                          <ExpertIcon />
                        </span>
                        <span style={{ fontSize: '14px', fontWeight: 500, color: '#1e293b', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          选择专家
                        </span>
                      </>
                    )}
                    <RightOutlined style={{ fontSize: '11px', color: '#94a3b8' }} />
                  </div>

                  {showRecentExperts && (
                    <div
                      className="experts-popover-container"
                      style={{
                        position: 'absolute',
                        /* 调整为 bottom: 0 向上展开，防止在底部被视口遮挡裁切 */
                        bottom: 0,
                        left: 'calc(100% + 8px)',
                        width: '230px',
                        padding: '10px 12px',
                        borderRadius: '12px',
                        background: '#ffffff',
                        boxShadow: '0 8px 24px rgba(15, 23, 42, 0.12)',
                        border: '1px solid #e2e8f0',
                        zIndex: 1000
                      }}
                    >
                      <div style={{ fontSize: '12px', color: '#94a3b8', padding: '4px 8px 8px 8px', fontWeight: 500 }}>
                        选择当前专家
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '200px', overflowY: 'auto' }}>
                        {(() => {
                          const list = experts.map(exp => ({
                            id: exp.id,
                            name: exp.name,
                            sub: exp.description || '已包含专家',
                            avatar: getExpertAvatar(exp.name),
                            skills: exp.skills || [],
                            desc: exp.description || '',
                            raw: exp,
                          }))

                          if (list.length === 0) {
                            return (
                              <div style={{ fontSize: '12px', color: '#94a3b8', padding: '8px' }}>
                                暂无可用专家，请前往专家页添加
                              </div>
                            )
                          }

                          return list.map(exp => {
                            const isExpSelected = activeExpertId === exp.id
                            const isExpHovered = hoveredItem === exp.name
                            return (
                              <div
                                key={exp.id}
                                onClick={() => {
                                  toggleExpertSelection(exp.raw)
                                  setShowRecentExperts(false)
                                }}
                                onMouseEnter={() => setHoveredItem(exp.name)}
                                onMouseLeave={() => setHoveredItem(null)}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '10px',
                                  padding: '8px',
                                  borderRadius: '8px',
                                  cursor: 'pointer',
                                  background: isExpHovered ? '#f1f5f9' : 'transparent',
                                  transition: 'background 0.2s'
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', flex: 1, minWidth: 0, gap: '10px' }}>
                                  {exp.avatar}
                                  <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1 }}>
                                    <span style={{ fontSize: '13px', fontWeight: 600, color: '#334155', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {exp.name}
                                    </span>
                                    <span style={{ fontSize: '11px', color: '#94a3b8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {exp.sub}
                                    </span>
                                  </div>
                                </div>
                                <Checkbox checked={isExpSelected} style={{ pointerEvents: 'none' }} />
                              </div>
                            )
                          })
                        })()}
                      </div>

                      <Divider style={{ margin: '6px 0' }} />

                      <div
                        onClick={(event) => {
                          event.stopPropagation()
                          setShowRecentExperts(false)
                          // 仅从单专家任务进入专家库时携带复用来源；路由 state 不落盘。
                          navigate('/experts', {
                            state: manageExpertsSourceTask
                              ? {
                                  sourceTask: {
                                    type: 'single_expert',
                                    ...manageExpertsSourceTask,
                                  },
                                }
                              : undefined,
                          })
                        }}
                        onMouseEnter={() => setHoveredItem('other_experts')}
                        onMouseLeave={() => setHoveredItem(null)}
                        style={{
                          padding: '8px 10px',
                          borderRadius: '8px',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          color: '#4f46e5',
                          background: hoveredItem === 'other_experts' ? '#f1f5f9' : 'transparent',
                          transition: 'background 0.2s'
                        }}
                      >
                        <ExpertIcon color="#4f46e5" />
                        <span style={{ fontSize: '13px', fontWeight: 600 }}>管理专家库</span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
              ) : null
            }
            trigger="click"
            placement="topLeft"
          >
            <Button className="mode-trigger-btn" size="small" style={{ borderRadius: '6px', fontSize: '12px' }}>
              ⚡ 模式: {mode.toUpperCase()}
            </Button>
          </CustomPopover>

          {/* Model Option */}
          <CustomPopover
            open={showModelPopover}
            onOpenChange={setShowModelPopover}
            contentStyle={{ padding: '6px 8px' }}
            content={
              showModelPopover ? (
              <div style={{ width: '260px', padding: '2px 0' }}>
                {!addingModel ? (
                  <>
                    <div style={{ fontWeight: 600, fontSize: '11px', color: '#94a3b8', padding: '2px 8px 6px 8px', borderBottom: '1px solid #f1f5f9', marginBottom: '6px' }}>
                      切换底层大模型
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', maxHeight: '180px', overflowY: 'auto' }}>
                      {allModels.length === 0 && (
                        <div style={{ fontSize: '12px', color: '#94a3b8', padding: '12px 8px', textAlign: 'center' }}>
                          暂无可用模型配置
                        </div>
                      )}
                      {allModels.map(m => {
                        const isSelected = modelId === m.value
                        return (
                          <div
                            key={m.value}
                            onClick={() => {
                              setModelId(m.value)
                              setShowModelPopover(false)
                            }}
                            style={{
                              padding: '6px 8px',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              background: isSelected ? '#f1f5f9' : 'transparent',
                              transition: 'background 0.2s',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              position: 'relative'
                            }}
                            onMouseEnter={e => !isSelected && (e.currentTarget.style.background = '#f8fafc')}
                            onMouseLeave={e => !isSelected && (e.currentTarget.style.background = 'transparent')}
                          >
                            <span style={{ fontSize: '12px', fontWeight: 500, color: isSelected ? '#0f172a' : '#475569', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginRight: '24px' }}>
                              🤖 {m.label}
                            </span>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              {m.isCustom && (
                                <Tooltip title="删除此自定义模型">
                                  <CloseOutlined
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void handleRemoveCustomModel(m.value)
                                    }}
                                    style={{
                                      fontSize: '11px',
                                      color: '#94a3b8',
                                      cursor: 'pointer',
                                      padding: '2px',
                                      borderRadius: '4px',
                                      transition: 'all 0.2s',
                                    }}
                                    onMouseEnter={e => {
                                      e.currentTarget.style.color = '#ef4444'
                                      e.currentTarget.style.background = '#fee2e2'
                                    }}
                                    onMouseLeave={e => {
                                      e.currentTarget.style.color = '#94a3b8'
                                      e.currentTarget.style.background = 'transparent'
                                    }}
                                  />
                                </Tooltip>
                              )}
                              {isSelected && <span style={{ color: '#0f172a', fontSize: '11px', fontWeight: 'bold' }}>✓</span>}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                    <Divider style={{ margin: '6px 0' }} />
                    <div style={{ padding: '0 4px' }}>
                      <Button
                        type="dashed"
                        block
                        size="small"
                        icon={<PlusOutlined />}
                        onClick={() => setAddingModel(true)}
                        style={{ borderRadius: '6px', fontSize: '11px' }}
                      >
                        添加模型配置
                      </Button>
                    </div>
                  </>
                ) : (
                  <div style={{ padding: '4px 8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    <div style={{ fontWeight: 600, fontSize: '12px', color: '#334155' }}>添加自定义模型 (兼容 OpenAI)</div>
                    <Input
                      placeholder="API 接口地址 (如 https://api.openai.com/v1)"
                      value={newModelEndpoint}
                      onChange={e => setNewModelEndpoint(e.target.value)}
                      size="small"
                      style={{ borderRadius: '4px' }}
                    />
                    <Input.Password
                      placeholder="API Key或者对应的环境变量名字"
                      value={newModelKey}
                      onChange={e => setNewModelKey(e.target.value)}
                      size="small"
                      style={{ borderRadius: '4px' }}
                    />
                    <Select
                      value={newModelApiMode}
                      onChange={value => setNewModelApiMode(value)}
                      size="small"
                      style={{ width: '100%' }}
                      options={[
                        { value: 'auto', label: 'API 模式: 自动' },
                        { value: 'responses', label: 'API 模式: Responses API' },
                        { value: 'chat_completions', label: 'API 模式: Compatible Chat API' },
                      ]}
                    />
                    <Input
                      placeholder="模型型号 (如 gpt-4o)"
                      value={selectedModelId}
                      onChange={e => setSelectedModelId(e.target.value)}
                      size="small"
                      style={{ borderRadius: '4px' }}
                    />
                    <Input
                      placeholder="自定义显示名称 (如 My-GPT-4)"
                      value={newModelName}
                      onChange={e => setNewModelName(e.target.value)}
                      size="small"
                      style={{ borderRadius: '4px' }}
                    />

                    <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', marginTop: '6px' }}>
                      <Button
                        size="small"
                        onClick={() => {
                          setAddingModel(false)
                          setNewModelEndpoint('')
                          setNewModelKey('')
                          setSelectedModelId('')
                          setNewModelApiMode('auto')
                          setNewModelName('')
                        }}
                        style={{ borderRadius: '4px', fontSize: '11px' }}
                      >
                        取消
                      </Button>
                      <Button
                        size="small"
                        type="primary"
                        disabled={!newModelEndpoint.trim() || !selectedModelId.trim()}
                        style={{
                          background: (newModelEndpoint.trim() && selectedModelId.trim()) ? '#0f172a' : '#cbd5e1',
                          border: 'none',
                          borderRadius: '4px',
                          fontSize: '11px',
                          color: '#ffffff'
                        }}
                        onClick={handleAddLocalModel}
                      >
                        保存
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              ) : null
            }
            trigger="click"
            placement="topLeft"
          >
            <Button size="small" style={{ borderRadius: '6px', fontSize: '12px' }}>
              🤖 模型: {allModels.find(model => model.value === modelId)?.label ?? '未配置'}
            </Button>
          </CustomPopover>

          {/* Composable Skills Popover */}
          <CustomPopover
            open={showSkillsPopover}
            onOpenChange={setShowSkillsPopover}
            contentStyle={{ padding: '6px 8px' }}
            content={
              showSkillsPopover ? (
              <div style={{ width: '220px', padding: '2px 0' }}>
                <div style={{ fontWeight: 600, fontSize: '11px', color: '#94a3b8', padding: '2px 8px 6px 8px', borderBottom: '1px solid #f1f5f9', marginBottom: '8px' }}>
                  可用技能组合列表
                </div>
                <div style={{ padding: '0 8px 8px 8px' }}>
                  <Input
                    placeholder="检索技能包..."
                    size="small"
                    value={skillSearch}
                    onChange={e => setSkillSearch(e.target.value)}
                    style={{ borderRadius: '4px' }}
                  />
                </div>
                <div style={{ maxHeight: '160px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px', padding: '0 4px' }}>
                  {availableSkills.map(skill => {
                    const isChecked = selectedSkillsList.includes(skill.name)
                    return (
                      <div
                        key={skill.name} title={skill.description || skill.name}
                        onClick={() => {
                          let nextList
                          if (!isChecked) {
                            nextList = [...selectedSkillsList, skill.name]
                          } else {
                            nextList = selectedSkillsList.filter(s => s !== skill.name)
                          }
                          setSkills(nextList.join(', '))
                        }}
                        style={{
                          padding: '6px 8px',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          background: isChecked ? 'rgba(15, 23, 42, 0.03)' : 'transparent',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          transition: 'background 0.2s'
                        }}
                        onMouseEnter={e => !isChecked && (e.currentTarget.style.background = '#f8fafc')}
                        onMouseLeave={e => !isChecked && (e.currentTarget.style.background = 'transparent')}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', overflow: 'hidden' }}>
                          <SkillIcon name={skill.name} size={18} />
                          <span style={{ fontSize: '12px', color: isChecked ? '#0f172a' : '#475569', fontWeight: isChecked ? 600 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {skill.name}
                          </span>
                        </div>
                        <Checkbox checked={isChecked} style={{ pointerEvents: 'none' }} />
                      </div>
                    )
                  })}
                  {availableSkills.length === 0 && (
                    <div style={{ fontSize: '11px', color: '#94a3b8', textAlign: 'center', padding: '12px 0' }}>无匹配技能</div>
                  )}
                </div>
              </div>
              ) : null
            }
            trigger="click"
            placement="topLeft"
          >
            <Button size="small" style={{ borderRadius: '6px', fontSize: '12px' }}>
              🛠️ 技能 ({selectedSkillsList.length})
            </Button>
          </CustomPopover>



          {/* 已删除关联工作区按钮及关联空间选择列表 Popover */}

          {/* Permission Mode Popover（渲染层暂隐藏该权限选择，不删除相关逻辑代码，以备后续随时切回） */}
          {SHOW_PERMISSION_SELECTOR && (
            <CustomPopover
              open={showPermissionPopover}
              onOpenChange={setShowPermissionPopover}
              contentStyle={{ padding: '6px 8px' }}
              content={
                <div style={{ width: '220px', padding: '2px 0' }}>
                  <div style={{ fontWeight: 600, fontSize: '11px', color: '#94a3b8', padding: '2px 8px 6px 8px', borderBottom: '1px solid #f1f5f9', marginBottom: '8px' }}>
                    执行安全控制级别
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '0 4px' }}>
                    {[
                      { value: 'read_write', label: '✍️ 默认权限', desc: 'Agent 使用全局共享的本地 Docker 沙箱运行，运行完成后输出物才会写入工作区。' },
                      { value: 'full_access', label: '🔑 完全访问权限', desc: 'Agent 使用本地 Shell backend，可读写文件并直接执行命令。' }
                    ].map(opt => {
                      const isSelected = permissionMode === opt.value
                      return (
                        <div
                          key={opt.value}
                          onClick={() => {
                            requestPermissionChange(opt.value as typeof permissionMode)
                          }}
                          style={{
                            padding: '8px 10px',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            background: isSelected ? '#f1f5f9' : 'transparent',
                            transition: 'background 0.2s',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '2px',
                            border: isSelected ? '1px solid #cbd5e1' : '1px solid transparent'
                          }}
                          onMouseEnter={e => !isSelected && (e.currentTarget.style.background = '#f8fafc')}
                          onMouseLeave={e => !isSelected && (e.currentTarget.style.background = 'transparent')}
                        >
                          <span style={{ fontSize: '12px', fontWeight: 600, color: isSelected ? '#565AFD' : '#334155' }}>
                            {opt.label}
                          </span>
                          <span style={{ fontSize: '10px', color: '#94a3b8', lineHeight: '1.3' }}>{opt.desc}</span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              }
              trigger="click"
              placement="topLeft"
            >
              <Button size="small" style={{ borderRadius: '6px', fontSize: '12px' }}>
                🛡️ 权限: {permissionMode === 'full_access' ? '完全访问' : '默认'}
              </Button>
            </CustomPopover>
          )}

          {/* 📷 图片上传按钮已移至右侧操作区 */}
        </Space>

        {/* 右侧操作区：附件/图片上传图标按钮 + 发送/创建任务按钮 */}
        <Space size={8} align="center">
          {/* 📎 附件/图片上传按钮 */}
          <Tooltip title={totalAttachmentCount > 0 ? `已添加 ${totalAttachmentCount} 个附件，点击继续添加` : '添加附件'}>
            <Badge count={totalAttachmentCount} size="small" offset={[-2, 2]}>
              <Button
                type="text"
                shape="circle"
                icon={<PaperClipOutlined style={{ fontSize: '16px', color: totalAttachmentCount > 0 ? '#565AFD' : '#64748b' }} />}
                onClick={handleTriggerImagePick}
                disabled={busy}
                aria-label="添加附件"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: totalAttachmentCount > 0 ? 'rgba(86, 90, 253, 0.08)' : 'transparent',
                }}
              />
            </Badge>
          </Tooltip>

          {isResponding && onStop ? (
            <Tooltip title="停止回答">
              <Button
                type="primary"
                shape="circle"
                icon={<span aria-hidden="true" style={{ display: 'block', width: '12px', height: '12px', background: '#ffffff' }} />}
                onClick={() => void handleStop()}
                disabled={busy}
                aria-label="停止回答"
                className="task-composer-send-btn"
              />
            </Tooltip>
          ) : (
            <Button
              type="primary"
              shape="round"
              icon={<SendOutlined />}
              onClick={handleSubmit}
              disabled={busy || (!message.trim() && attachedImages.length === 0 && attachments.length === 0)}
              className="task-composer-send-btn"
            >
              {buttonLabel || (onSend ? '发送' : '创建任务')}
            </Button>
          )}
        </Space>
      </div>

      {/* Bottom Workspace Selector Bar */}
      {!hideWorkspacePicker && (
        <CustomPopover
          open={showWorkspacePicker}
          onOpenChange={setShowWorkspacePicker}
          trigger="click"
          placement="topLeft"
          contentStyle={{ padding: '6px 8px' }}
          content={
            showWorkspacePicker ? (
            <div style={{ padding: '4px', width: '240px' }}>
              <div style={{ fontWeight: 600, fontSize: '12px', color: '#475569', marginBottom: '8px' }}>切换主工作空间</div>
              <Input
                placeholder="搜索工作空间..."
                size="small"
                value={wsSearch}
                onChange={e => setWsSearch(e.target.value)}
                style={{ marginBottom: '8px', borderRadius: '4px' }}
              />
              <div style={{ maxHeight: '180px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '8px' }}>
                <Button
                  type={!workspaceId ? 'primary' : 'text'}
                  block
                  size="small"
                  style={{
                    textAlign: 'left',
                    background: !workspaceId ? '#565AFD' : 'transparent',
                    color: !workspaceId ? '#ffffff' : '#334155',
                    borderRadius: '4px',
                  }}
                  onClick={() => {
                    setWorkspaceId('')
                    setShowWorkspacePicker(false)
                  }}
                >
                  ✨ {DEFAULT_WORKSPACE_LABEL}
                </Button>
                {filteredWorkspaceOptions.map(ws => (
                  <Button
                    key={ws.id}
                    type={workspaceId === ws.id ? 'primary' : 'text'}
                    block
                    size="small"
                    style={{
                      textAlign: 'left',
                      background: workspaceId === ws.id ? '#565AFD' : 'transparent',
                      color: workspaceId === ws.id ? '#ffffff' : '#334155',
                      borderRadius: '4px'
                    }}
                    onClick={() => {
                      setWorkspaceId(ws.id)
                      setShowWorkspacePicker(false)
                    }}
                  >
                    📁 {ws.name}
                  </Button>
                ))}
                {filteredWorkspaceOptions.length === 0 && (
                  <div style={{ fontSize: '12px', color: '#94a3b8', textAlign: 'center', padding: '12px 0' }}>无匹配空间</div>
                )}
              </div>
              <Divider style={{ margin: '8px 0' }} />
              <Button
                type="dashed"
                block
                size="small"
                icon={<PlusOutlined />}
                style={{ borderRadius: '4px' }}
                onClick={async () => {
                  setShowWorkspacePicker(false)
                  await handlePickWorkspace()
                }}
              >
                打开本地工作空间...
              </Button>
            </div>
            ) : null
          }
        >
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 12px',
            background: '#f1f5f9',
            border: '1px solid #e2e8f0',
            borderRadius: '8px',
            cursor: 'pointer',
            marginTop: '4px',
            transition: 'background 0.2s',
            userSelect: 'none'
          }}
            onMouseEnter={e => e.currentTarget.style.background = '#e2e8f0'}
            onMouseLeave={e => e.currentTarget.style.background = '#f1f5f9'}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: '#334155' }}>
              <FolderOpenOutlined style={{ color: '#64748b' }} />
              <span>主工作空间: <strong>{currentWorkspaceName}</strong></span>
            </div>
            <span style={{ fontSize: '11px', color: '#94a3b8' }}>点击切换 ▾</span>
          </div>
        </CustomPopover>
      )}
    </div>
  )
}
