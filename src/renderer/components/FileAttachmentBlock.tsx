import { CloseCircleFilled, FileTextOutlined } from '@ant-design/icons'
import type { MessageAttachment, TaskAttachment } from '../../shared/types.js'

type AttachmentItem = TaskAttachment | MessageAttachment

function formatFileSize(size: number) {
  if (!Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export default function FileAttachmentBlock({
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
  if (attachments.length === 0) return null

  return (
    <div className={`file-attachment-list${compact ? ' file-attachment-list-compact' : ''}`}>
      {attachments.map((attachment, index) => (
        <div className="file-attachment-block" key={`${attachment.id}-${index}`} title={attachment.name}>
          <span className="file-attachment-icon" aria-hidden="true">
            <FileTextOutlined />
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
              onClick={() => onRemove(index)}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') onRemove(index)
              }}
            />
          )}
        </div>
      ))}
    </div>
  )
}

