import React from 'react'
import {
  FileText,
  FileSpreadsheet,
  Presentation,
  FileCheck,
  Video,
  Film,
  Clapperboard,
  Sparkles,
  Flame,
  Palette,
  Image as ImageIcon,
  ShieldCheck,
  BookOpen,
  Mic,
  Volume2,
  Users,
  type LucideIcon,
} from 'lucide-react'

interface SkillTheme {
  icon: LucideIcon
  color: string
  bg: string
  border: string
}

/**
 * 技能专属色彩与图标映射配置
 */
const SKILL_THEMES: Record<string, SkillTheme> = {
  'ai-drama-review': {
    icon: ShieldCheck,
    color: '#4F46E5', // 靛蓝 - 合规风控
    bg: '#EEF2FF',
    border: '#E0E7FF',
  },
  'ai-video-clipper': {
    icon: Film,
    color: '#7C3AED', // 紫色 - 剪辑影视
    bg: '#F5F3FF',
    border: '#EDE9FE',
  },
  'brainstorming': {
    icon: Sparkles,
    color: '#D97706', // 琥珀金 - 脑暴灵感
    bg: '#FFFBEB',
    border: '#FEF3C7',
  },
  'character-consistency-workflow': {
    icon: Users,
    color: '#0D9488', // 青翠色 - 角色统一
    bg: '#F0FDFA',
    border: '#CCFBF1',
  },
  'culvideo-writer-topic': {
    icon: BookOpen,
    color: '#059669', // 翡翠绿 - 文化文稿
    bg: '#ECFDF5',
    border: '#D1FAE5',
  },
  'docx': {
    icon: FileText,
    color: '#2563EB', // Word 经典蓝
    bg: '#EFF6FF',
    border: '#DBEAFE',
  },
  'douyin-hot-trend': {
    icon: Flame,
    color: '#EA580C', // 热度橙红
    bg: '#FFF7ED',
    border: '#FFEDD5',
  },
  'jimeng-video': {
    icon: Video,
    color: '#9333EA', // 梦幻紫 - 即梦视频
    bg: '#FAF5FF',
    border: '#F3E8FF',
  },
  'klingai': {
    icon: Clapperboard,
    color: '#E11D48', // 玫瑰红 - 可灵电影感
    bg: '#FFF1F2',
    border: '#FFE4E6',
  },
  'minimax-image-generation': {
    icon: Palette,
    color: '#DB2777', // 艺术粉紫 - 图像生成
    bg: '#FDF2F8',
    border: '#FCE7F3',
  },
  'pdf': {
    icon: FileCheck,
    color: '#DC2626', // PDF 经典红
    bg: '#FEF2F2',
    border: '#FEE2E2',
  },
  'pptx': {
    icon: Presentation,
    color: '#F97316', // PowerPoint 活力橙
    bg: '#FFF7ED',
    border: '#FFEDD5',
  },
  'tencent-tts': {
    icon: Mic,
    color: '#0284C7', // 天青蓝 - 语音录制合成
    bg: '#F0F9FF',
    border: '#E0F2FE',
  },
  'xiaohongshu-ai': {
    icon: ImageIcon,
    color: '#FF2442', // 小红书红
    bg: '#FEF2F2',
    border: '#FEE2E2',
  },
  'xlsx': {
    icon: FileSpreadsheet,
    color: '#16A34A', // Excel 经典绿
    bg: '#F0FDF4',
    border: '#DCFCE7',
  },
}

/**
 * 根据技能名称匹配最优的图标与配色方案
 */
function getSkillTheme(name: string): SkillTheme {
  const normalized = name.toLowerCase().trim()

  // 1. 精确匹配内置技能
  if (SKILL_THEMES[normalized]) {
    return SKILL_THEMES[normalized]
  }

  // 2. 语义关键词智能匹配
  if (normalized.includes('video') || normalized.includes('film') || normalized.includes('clip')) {
    return { icon: Video, color: '#9333EA', bg: '#FAF5FF', border: '#F3E8FF' }
  }
  if (normalized.includes('image') || normalized.includes('paint') || normalized.includes('draw') || normalized.includes('photo')) {
    return { icon: Palette, color: '#DB2777', bg: '#FDF2F8', border: '#FCE7F3' }
  }
  if (normalized.includes('audio') || normalized.includes('sound') || normalized.includes('voice') || normalized.includes('tts')) {
    return { icon: Volume2, color: '#0284C7', bg: '#F0F9FF', border: '#E0F2FE' }
  }
  if (normalized.includes('doc') || normalized.includes('word') || normalized.includes('text')) {
    return { icon: FileText, color: '#2563EB', bg: '#EFF6FF', border: '#DBEAFE' }
  }
  if (normalized.includes('sheet') || normalized.includes('excel') || normalized.includes('table') || normalized.includes('csv')) {
    return { icon: FileSpreadsheet, color: '#16A34A', bg: '#F0FDF4', border: '#DCFCE7' }
  }
  if (normalized.includes('ppt') || normalized.includes('slide') || normalized.includes('present')) {
    return { icon: Presentation, color: '#F97316', bg: '#FFF7ED', border: '#FFEDD5' }
  }
  if (normalized.includes('pdf')) {
    return { icon: FileCheck, color: '#DC2626', bg: '#FEF2F2', border: '#FEE2E2' }
  }
  if (normalized.includes('trend') || normalized.includes('hot') || normalized.includes('rank')) {
    return { icon: Flame, color: '#EA580C', bg: '#FFF7ED', border: '#FFEDD5' }
  }
  if (normalized.includes('review') || normalized.includes('audit') || normalized.includes('check') || normalized.includes('guard')) {
    return { icon: ShieldCheck, color: '#4F46E5', bg: '#EEF2FF', border: '#E0E7FF' }
  }
  if (normalized.includes('write') || normalized.includes('book') || normalized.includes('story')) {
    return { icon: BookOpen, color: '#059669', bg: '#ECFDF5', border: '#D1FAE5' }
  }

  // 3. 通用兜底图标方案（璀璨星光）
  return {
    icon: Sparkles,
    color: '#6366F1',
    bg: '#EEF2FF',
    border: '#E0E7FF',
  }
}

interface SkillIconProps {
  /** 技能唯一标识或名称 */
  name: string
  /** 外框边长大小（px），默认为 24 */
  size?: number
  /** 自定义行内样式 */
  style?: React.CSSProperties
}

/**
 * 技能微型精美图标徽章组件
 */
export const SkillIcon: React.FC<SkillIconProps> = ({ name, size = 24, style }) => {
  const theme = getSkillTheme(name)
  const IconComponent = theme.icon
  const iconSize = Math.max(11, Math.round(size * 0.58))
  const borderRadius = Math.max(4, Math.round(size * 0.25))

  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius,
        backgroundColor: theme.bg,
        border: `1px solid ${theme.border}`,
        color: theme.color,
        flexShrink: 0,
        boxSizing: 'border-box',
        ...style,
      }}
    >
      <IconComponent size={iconSize} strokeWidth={2.2} />
    </span>
  )
}

export default SkillIcon
