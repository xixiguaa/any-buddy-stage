import { useEffect, useRef } from 'react'
import { Button } from 'antd'
import {
  CheckOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  LoadingOutlined,
  PictureOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import type { LocalSkillItem, WorkspaceFileItem } from '../../shared/types.js'
import SkillIcon from './SkillIcon.js'

/** 常见图片文件扩展名集合，用于区分工作区文件图标 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'ico'])

/** 格式化文件字节大小 */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 获取相对路径的父目录部分（无子目录时返回空字符串） */
function getParentDirectory(relativePath: string): string {
  const lastSlashIndex = relativePath.lastIndexOf('/')
  return lastSlashIndex > 0 ? relativePath.slice(0, lastSlashIndex) : ''
}

export interface ComposerCommandMenuProps {
  /** 触发类型：'/' 选择技能，'@' 引用工作区文件 */
  triggerType: '/' | '@'
  /** 触发符后的过滤关键字 */
  query: string
  /** 当前键盘/鼠标高亮项下标 */
  activeIndex: number
  /** 高亮下标变更回调 */
  onActiveIndexChange: (index: number) => void
  /** 已过滤的技能列表 */
  skills: LocalSkillItem[]
  /** 当前已加载的技能名称列表 */
  selectedSkillNames: string[]
  /** 选中技能回调 */
  onSelectSkill: (skill: LocalSkillItem) => void
  /** 已过滤的工作区文件列表 */
  files: WorkspaceFileItem[]
  /** 工作区文件是否正在加载 */
  filesLoading: boolean
  /** 当前是否绑定了具体工作区 */
  hasWorkspace: boolean
  /** 当前工作区名称 */
  workspaceName?: string
  /** 选中工作区文件回调 */
  onSelectFile: (file: WorkspaceFileItem) => void
  /** 打开工作区选择器回调（未选择工作区时引导使用） */
  onOpenWorkspacePicker?: () => void
}

/**
 * 对话框命令与文件引用弹出菜单内容组件
 * 配合 CustomPopover 在输入 / 或 @ 时弹出，支持技能快速挂载与工作区文件引用
 */
export default function ComposerCommandMenu({
  triggerType,
  query,
  activeIndex,
  onActiveIndexChange,
  skills,
  selectedSkillNames,
  onSelectSkill,
  files,
  filesLoading,
  hasWorkspace,
  workspaceName,
  onSelectFile,
  onOpenWorkspacePicker,
}: ComposerCommandMenuProps) {
  const listRef = useRef<HTMLDivElement>(null)

  // 键盘上下切换时，保证当前高亮条目自动滚入可视区域
  useEffect(() => {
    const listEl = listRef.current
    if (!listEl) return
    const activeEl = listEl.querySelector<HTMLElement>(`[data-command-index="${activeIndex}"]`)
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, triggerType, skills.length, files.length])

  const isSkillMode = triggerType === '/'

  return (
    <div className="composer-command-menu">
      {/* 顶部标题栏 */}
      <div className="composer-command-menu-header">
        <div className="composer-command-menu-title">
          {isSkillMode ? (
            <>
              <ThunderboltOutlined style={{ color: '#565AFD', fontSize: 13 }} />
              <span>选择技能</span>
            </>
          ) : (
            <>
              <FolderOpenOutlined style={{ color: '#565AFD', fontSize: 13 }} />
              <span>引用工作区文件</span>
            </>
          )}
        </div>
        <div className="composer-command-menu-meta">
          {query ? (
            <span className="composer-command-menu-query">筛选: {query}</span>
          ) : !isSkillMode && workspaceName ? (
            <span className="composer-command-menu-workspace" title={workspaceName}>
              {workspaceName}
            </span>
          ) : null}
        </div>
      </div>

      {/* 列表内容区 */}
      <div ref={listRef} className="composer-command-menu-list">
        {isSkillMode ? (
          skills.length > 0 ? (
            skills.map((skill, index) => {
              const isActive = index === activeIndex
              const isSelected = selectedSkillNames.includes(skill.name)
              return (
                <div
                  key={skill.name}
                  data-command-index={index}
                  className={`composer-command-menu-item${isActive ? ' is-active' : ''}`}
                  onMouseDown={e => e.preventDefault()}
                  onMouseEnter={() => onActiveIndexChange(index)}
                  onClick={() => onSelectSkill(skill)}
                >
                  <div className="composer-command-menu-item-icon">
                    <SkillIcon name={skill.name} size={18} />
                  </div>
                  <div className="composer-command-menu-item-main">
                    <div className="composer-command-menu-item-title-row">
                      <span className="composer-command-menu-item-name">{skill.name}</span>
                      {isSelected && (
                        <span className="composer-command-menu-badge">
                          <CheckOutlined style={{ fontSize: 10 }} />
                          <span>已选</span>
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <div className="composer-command-menu-item-desc" title={skill.description}>
                        {skill.description}
                      </div>
                    )}
                  </div>
                </div>
              )
            })
          ) : (
            <div className="composer-command-menu-empty">未找到匹配的技能</div>
          )
        ) : !hasWorkspace ? (
          <div className="composer-command-menu-empty">
            <div>当前为自动新建工作空间，暂无法浏览文件</div>
            {onOpenWorkspacePicker && (
              <Button
                type="link"
                size="small"
                onMouseDown={e => e.preventDefault()}
                onClick={onOpenWorkspacePicker}
                style={{ padding: '4px 0 0', height: 'auto', fontSize: 12 }}
              >
                选择本地工作空间
              </Button>
            )}
          </div>
        ) : filesLoading ? (
          <div className="composer-command-menu-empty">
            <LoadingOutlined style={{ marginRight: 6, color: '#565AFD' }} />
            <span>正在读取工作区文件...</span>
          </div>
        ) : files.length > 0 ? (
          files.map((file, index) => {
            const isActive = index === activeIndex
            const isImage = IMAGE_EXTENSIONS.has(file.extension)
            const parentDir = getParentDirectory(file.relativePath)
            return (
              <div
                key={file.relativePath}
                data-command-index={index}
                className={`composer-command-menu-item${isActive ? ' is-active' : ''}`}
                onMouseDown={e => e.preventDefault()}
                onMouseEnter={() => onActiveIndexChange(index)}
                onClick={() => onSelectFile(file)}
              >
                <div className={`composer-command-menu-file-icon${isImage ? ' is-image' : ''}`}>
                  {isImage ? <PictureOutlined /> : <FileTextOutlined />}
                </div>
                <div className="composer-command-menu-item-main">
                  <div className="composer-command-menu-item-title-row">
                    <span className="composer-command-menu-item-name" title={file.relativePath}>
                      {file.name}
                    </span>
                    <span className="composer-command-menu-file-size">{formatFileSize(file.size)}</span>
                  </div>
                  <div className="composer-command-menu-item-desc" title={file.relativePath}>
                    {parentDir || '工作区根目录'}
                  </div>
                </div>
              </div>
            )
          })
        ) : (
          <div className="composer-command-menu-empty">
            {query ? '未找到匹配的工作区文件' : '当前工作区暂无可引用文件'}
          </div>
        )}
      </div>

      {/* 底部快捷键提示 */}
      <div className="composer-command-menu-footer">
        <span>↑↓ 切换</span>
        <span>·</span>
        <span>Enter 确认</span>
        <span>·</span>
        <span>Esc 关闭</span>
      </div>
    </div>
  )
}
