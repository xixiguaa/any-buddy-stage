import { useMemo } from 'react'
import { FileTextOutlined, PictureOutlined } from '@ant-design/icons'
import SkillIcon from './SkillIcon.js'
import { isImageExtension, parseMentionSegments } from '../utils/mention-format.js'
import './MentionMessageContent.scss'

/**
 * 用户历史消息内容渲染组件
 * 参照 AiUserMessage.vue 逻辑，将 @[name](file:path) 与 @[name](skill) 解析并回显为行内 HTML 小块
 */
export default function MentionMessageContent({ content }: { content: string }) {
  const segments = useMemo(() => parseMentionSegments(content), [content])

  return (
    <div className="mention-message-content">
      {segments.map((segment, index) => {
        if (segment.type === 'text') {
          return <span key={`text-${index}`}>{segment.text}</span>
        }

        if (segment.type === 'skill') {
          return (
            <span
              key={`skill-${index}-${segment.name}`}
              className="mention-chip-inline is-skill is-in-bubble"
              title={`技能: ${segment.name}`}
            >
              <span className="chip-icon">
                <SkillIcon name={segment.name} size={14} />
              </span>
              <span className="chip-name">{segment.name}</span>
            </span>
          )
        }

        const isImage = isImageExtension(segment.path || segment.name)
        return (
          <span
            key={`file-${index}-${segment.path}`}
            className={`mention-chip-inline is-file is-in-bubble${isImage ? ' is-image' : ''}`}
            title={segment.path}
          >
            {isImage ? <PictureOutlined className="chip-icon" /> : <FileTextOutlined className="chip-icon" />}
            <span className="chip-name">{segment.name}</span>
          </span>
        )
      })}
    </div>
  )
}
