import { memo, useState } from 'react'
import {
  CloseCircleFilled,
  FileTextOutlined,
  FileExcelOutlined,
  FilePptOutlined,
  FileWordOutlined,
  FilePdfOutlined,
} from '@ant-design/icons'
import type { MessageAttachment, TaskAttachment } from '../../shared/types.js'
import FilePreviewModal from './preview/FilePreviewModal.js'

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

const FileAttachmentBlock = memo(function FileAttachmentBlock({
  attachments,
  removable = false,
  onRemove,
  compact = false,
}: {
  attachments: AttachmentItem[]
  removable?: boolean
  onRemove?: (index: number) => void
  compact?: boolean
}) {
  const [previewItem, setPreviewItem] = useState<AttachmentItem | null>(null)

  // 过滤掉所有图片文件，确保图片仅在图片预览画廊中展示，普通文件卡片框仅展示非图片文件
  const nonImageAttachments = attachments
    .map((item, originalIndex) => ({ item, originalIndex }))
    .filter(({ item }) => !isImageAttachment(item))

  if (nonImageAttachments.length === 0) return null

  return (
    <>
      <div className={`file-attachment-list${compact ? ' file-attachment-list-compact' : ''}`}>
        {nonImageAttachments.map(({ item: attachment, originalIndex }, index) => {
          const iconMeta = getAttachmentIcon(attachment.extension, attachment.name)
          return (
            <div
              className="file-attachment-block"
              key={`${attachment.id}-${index}`}
              title={`点击预览: ${attachment.name}`}
              style={{ cursor: 'pointer' }}
              onClick={() => {
                setPreviewItem(attachment)
              }}
            >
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
          )
        })}
      </div>

      {/* 点击卡片弹出的在线文件预览器 */}
      <FilePreviewModal
        open={Boolean(previewItem)}
        onClose={() => setPreviewItem(null)}
        file={previewItem}
      />
    </>
  )
})

export default FileAttachmentBlock
