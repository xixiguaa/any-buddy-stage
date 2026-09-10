import { memo } from 'react'
import { Tooltip } from 'antd'
import {
  CloseCircleFilled,
  FileTextOutlined,
  FileExcelOutlined,
  FilePptOutlined,
  FileWordOutlined,
  FilePdfOutlined,
} from '@ant-design/icons'
import type { MessageAttachment, TaskAttachment } from '../../shared/types.js'

type AttachmentItem = TaskAttachment | MessageAttachment

function formatFileSize(size: number) {
  if (!Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/**
 * 判断指定附件是否属于图片类型（根据 MIME 类型或文件扩展名判断）
 */
export function isImageAttachment(attachment: { mimeType?: string; extension?: string; name?: string }): boolean {
  if (attachment.mimeType && attachment.mimeType.toLowerCase().startsWith('image/')) {
    return true
  }
  const ext = (attachment.extension || attachment.name?.split('.').pop() || '').toLowerCase()
  return ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'ico', 'heic', 'heif', 'avif', 'tiff'].includes(ext)
}

/**
 * 获取对应文件格式的图标与底色
 */
function getAttachmentIcon(extension?: string, name?: string) {
  const ext = (extension || name?.split('.').pop() || '').toLowerCase()
  if (['xlsx', 'xls', 'csv'].includes(ext)) {
    return {
      icon: <FileExcelOutlined />,
      bg: '#e8f8f0',
      color: '#16a34a',
    }
  }
  if (['pptx', 'ppt'].includes(ext)) {
    return {
      icon: <FilePptOutlined />,
      bg: '#fff2e8',
      color: '#ea580c',
    }
  }
  if (['docx', 'doc'].includes(ext)) {
    return {
      icon: <FileWordOutlined />,
      bg: '#eff6ff',
      color: '#2563eb',
    }
  }
  if (['pdf'].includes(ext)) {
    return {
      icon: <FilePdfOutlined />,
      bg: '#fef2f2',
      color: '#dc2626',
    }
  }
  return {
    icon: <FileTextOutlined />,
    bg: '#e8f0ff',
    color: '#4f7edb',
  }
}

/**
 * 文件附件展示块组件：
 * 1. 纯信息展示与待发附件移除，已取消点击预览。
 * 2. 鼠标悬浮 (hover) 时通过 Tooltip 显示文件完整路径。
 */
const FileAttachmentBlock = memo(function FileAttachmentBlock({
  attachments,
  removable = false,
  onRemove,
  compact = false,
  workspacePath,
}: {
  attachments: AttachmentItem[]
  removable?: boolean
  onRemove?: (index: number) => void
  compact?: boolean
  workspacePath?: string
}) {
  // 过滤掉所有图片文件，确保图片仅在图片预览画廊中展示，普通文件卡片框仅展示非图片文件
  const nonImageAttachments = attachments
    .map((item, originalIndex) => ({ item, originalIndex }))
    .filter(({ item }) => !isImageAttachment(item))

  if (nonImageAttachments.length === 0) return null

  return (
    <div className={`file-attachment-list${compact ? ' file-attachment-list-compact' : ''}`}>
      {nonImageAttachments.map(({ item: attachment, originalIndex }, index) => {
        const iconMeta = getAttachmentIcon(attachment.extension, attachment.name)
        // 优先获取用户本地选择的原始物理绝对路径；历史消息如果只有 agentPath，则结合工作区路径计算出完整本地路径
        const fullPath =
          (attachment as any).sourcePath ||
          ((attachment as any).agentPath && workspacePath
            ? `${workspacePath}/${(attachment as any).agentPath.replace(/^\//, '')}`.replace(/\//g, '\\')
            : '') ||
          (attachment as any).agentPath ||
          attachment.name

        return (
          <Tooltip
            key={`${attachment.id}-${index}`}
            title={
              <div style={{ wordBreak: 'break-all', fontSize: '12px', padding: '2px 0' }}>
                {fullPath}
              </div>
            }
            placement="top"
            mouseEnterDelay={0.15}
          >
            <div className="file-attachment-block">
              <span
                className="file-attachment-icon"
                aria-hidden="true"
                style={{ background: iconMeta.bg, color: iconMeta.color }}
              >
                {iconMeta.icon}
              </span>
              <span className="file-attachment-info">
                <span className="file-attachment-name">{attachment.name}</span>
                <span className="file-attachment-meta">
                  {attachment.extension ? attachment.extension.toUpperCase() : '文件'}
                  {attachment.size > 0 ? ` · ${formatFileSize(attachment.size)}` : ''}
                </span>
              </span>
              {removable && onRemove && (
                <CloseCircleFilled
                  className="file-attachment-remove"
                  role="button"
                  tabIndex={0}
                  aria-label={`移除附件 ${attachment.name}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    onRemove(originalIndex)
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.stopPropagation()
                      onRemove(originalIndex)
                    }
                  }}
                />
              )}
            </div>
          </Tooltip>
        )
      })}
    </div>
  )
})

export default FileAttachmentBlock
