import React, { useEffect, useRef, useState, useCallback } from 'react'
import { Empty, Spin, Button, Tooltip, Space } from 'antd'
import {
  LeftOutlined,
  RightOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
  QuestionCircleOutlined,
  CloseOutlined,
  InfoCircleOutlined,
} from '@ant-design/icons'
import { PPTXViewer } from 'pptx-viewer'
import type { WorkspaceArtifact } from '../../../shared/types.js'
import { rendererApi } from '../../api/bridge.js'

/**
 * 将 Base64 字符串解码转换为二进制 ArrayBuffer
 */
function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binaryString = window.atob(base64)
  const len = binaryString.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i)
  }
  return bytes.buffer
}

interface PptxViewerProps {
  /** 支持直接传入产物对象 */
  file?: WorkspaceArtifact
  /** 支持直接传入本地文件绝对路径 */
  filePath?: string
  /** 文件名（用于提示与标题） */
  fileName?: string
}

/**
 * PPTX / PPT 幻灯片在线矢量预览组件 (使用 pptx-viewer 原生 SVG/HTML 渲染引擎)
 * 支持全屏演示、全屏快捷键指引提示、浮动控制栏与平滑翻页。
 */
export default function PptxViewer({ file, filePath, fileName }: PptxViewerProps) {
  const targetPath = file?.absolutePath || filePath || ''
  const displayName = file?.name || fileName || '幻灯片'

  const wrapperRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PPTXViewer | null>(null)
  const idleTimerRef = useRef<any>(null)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [currentSlide, setCurrentSlide] = useState(1)
  const [totalSlides, setTotalSlides] = useState(0)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [showFullscreenHint, setShowFullscreenHint] = useState(false)
  const [showFloatingControls, setShowFloatingControls] = useState(true)

  // 初始化并加载 PPTX 文件
  useEffect(() => {
    if (!targetPath) {
      setLoading(false)
      setError('缺少文件路径')
      return
    }

    let active = true
    setLoading(true)
    setError(null)
    setCurrentSlide(1)
    setTotalSlides(0)

    // 清理旧的 viewer 实例
    if (viewerRef.current) {
      try {
        viewerRef.current.destroy()
      } catch {
        // 忽略已销毁报错
      }
      viewerRef.current = null
    }

    async function loadPptx() {
      try {
        const res = await rendererApi.workspace.readFile(targetPath, 'base64')
        if (!res.ok) {
          throw new Error(res.error.message)
        }

        const buffer = base64ToArrayBuffer(res.data)
        if (!containerRef.current || !active) return

        // 清空容器
        containerRef.current.innerHTML = ''

        // 实例化 PPTXViewer，开启键盘导航与控制
        const viewer = new PPTXViewer(containerRef.current, {
          initialSlide: 0,
          showControls: false, // 使用自建的精美 AntD 控制栏
          keyboardNavigation: true,
          onSlideChange: (index: number) => {
            if (active) setCurrentSlide(index + 1)
          },
          onLoad: (pres: any) => {
            if (active) {
              setTotalSlides(pres?.slides?.length || 1)
              setLoading(false)
            }
          },
          onError: (err: Error) => {
            if (active) {
              setError(err.message || '解析 PPTX 失败')
              setLoading(false)
            }
          },
        })

        viewerRef.current = viewer
        await viewer.load(buffer)

        if (active) {
          const slideCount = viewer.getSlideCount()
          setTotalSlides(slideCount > 0 ? slideCount : 1)
          setLoading(false)
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : '无法读取 PPTX 文件')
          setLoading(false)
        }
      }
    }

    loadPptx()

    return () => {
      active = false
      if (viewerRef.current) {
        try {
          viewerRef.current.destroy()
        } catch {
          // 忽略清理报错
        }
        viewerRef.current = null
      }
    }
  }, [targetPath])

  // 上一张幻灯片
  const handlePrev = useCallback(() => {
    if (!viewerRef.current) return
    const prevIdx = viewerRef.current.previous()
    if (prevIdx >= 0) {
      setCurrentSlide(prevIdx + 1)
    }
  }, [])

  // 下一张幻灯片
  const handleNext = useCallback(() => {
    if (!viewerRef.current) return
    const nextIdx = viewerRef.current.next()
    if (nextIdx >= 0) {
      setCurrentSlide(nextIdx + 1)
    }
  }, [])

  // 切换全屏播放 (将外层根元素置于全屏，确保浮层提示与控制器在全屏下依然展示)
  const handleToggleFullscreen = useCallback(() => {
    if (!wrapperRef.current) return
    if (!document.fullscreenElement) {
      wrapperRef.current
        .requestFullscreen()
        .then(() => {
          setIsFullscreen(true)
          setShowFullscreenHint(true)
        })
        .catch(() => undefined)
    } else {
      document.exitFullscreen().catch(() => undefined)
    }
  }, [])

  // 监听浏览器全屏变动
  useEffect(() => {
    const onFullscreenChange = () => {
      const isNowFullscreen = Boolean(document.fullscreenElement)
      setIsFullscreen(isNowFullscreen)
      if (isNowFullscreen) {
        setShowFullscreenHint(true)
      } else {
        setShowFullscreenHint(false)
      }

      // 全屏尺寸变更后触发重绘
      setTimeout(() => {
        if (viewerRef.current) {
          try {
            ;(viewerRef.current as any).renderCurrentSlide?.()
          } catch {
            // 忽略调用报错
          }
        }
      }, 150)
    }

    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange)
    }
  }, [])



  // 全屏模式下鼠标移动时显示浮动底栏，静止 3 秒后自动隐藏以避免遮挡幻灯片
  const handleMouseMove = useCallback(() => {
    if (!isFullscreen) return
    setShowFloatingControls(true)
    if (idleTimerRef.current) clearTimeout(idleTimerRef.current)
    idleTimerRef.current = setTimeout(() => {
      setShowFloatingControls(false)
    }, 3000)
  }, [isFullscreen])

  // 全局键盘导航事件处理 (支持快捷键：上一页、下一页、空格、Esc 退出全屏、F 切换全屏)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 若当前焦点在文本框输入框内，不拦截按键
      const activeTag = (document.activeElement?.tagName || '').toLowerCase()
      if (['input', 'textarea', 'select'].includes(activeTag)) return

      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === ' ' || e.key === 'PageDown') {
        e.preventDefault()
        handleNext()
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault()
        handlePrev()
      } else if (e.key === 'Escape') {
        if (document.fullscreenElement) {
          e.preventDefault()
          document.exitFullscreen().catch(() => undefined)
        }
      } else if (e.key === 'f' || e.key === 'F') {
        if (!e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault()
          handleToggleFullscreen()
        }
      } else if (e.key === 'Home') {
        e.preventDefault()
        if (viewerRef.current) {
          const ok = viewerRef.current.goToSlide(0)
          if (ok) setCurrentSlide(1)
        }
      } else if (e.key === 'End') {
        e.preventDefault()
        if (viewerRef.current && totalSlides > 0) {
          const ok = viewerRef.current.goToSlide(totalSlides - 1)
          if (ok) setCurrentSlide(totalSlides)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [handleNext, handlePrev, handleToggleFullscreen, totalSlides])

  // 键盘快捷键徽标样式
  const kbdStyle: React.CSSProperties = {
    background: 'rgba(255, 255, 255, 0.16)',
    padding: '2px 7px',
    borderRadius: '5px',
    border: '1px solid rgba(255, 255, 255, 0.28)',
    fontSize: '12px',
    fontWeight: 600,
    color: '#f8fafc',
    boxShadow: '0 1px 2px rgba(0,0,0,0.35)',
    fontFamily: 'inherit',
    lineHeight: 1,
  }

  return (
    <div
      ref={wrapperRef}
      onMouseMove={handleMouseMove}
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        width: '100%',
        background: '#1e293b',
        position: 'relative',
        overflow: 'hidden',
        cursor: isFullscreen && !showFloatingControls && !showFullscreenHint ? 'none' : 'default',
      }}
    >
      {/* 顶部常规幻灯片控制栏（非全屏时显示） */}
      {!isFullscreen && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 16px',
            background: '#0f172a',
            borderBottom: '1px solid #334155',
            color: '#f8fafc',
            userSelect: 'none',
            zIndex: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            <span
              style={{
                fontSize: '13px',
                fontWeight: 600,
                color: '#e2e8f0',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {displayName}
            </span>
            {totalSlides > 0 && (
              <span style={{ fontSize: '11px', color: '#94a3b8', background: '#1e293b', padding: '2px 8px', borderRadius: '12px' }}>
                共 {totalSlides} 页
              </span>
            )}
          </div>

          {/* 翻页与全屏控制器 */}
          <Space size={8} align="center">
            <Tooltip title="上一页 (← / ↑ / PageUp)">
              <Button
                type="text"
                size="small"
                icon={<LeftOutlined style={{ color: currentSlide <= 1 ? '#475569' : '#e2e8f0' }} />}
                disabled={currentSlide <= 1 || loading}
                onClick={handlePrev}
              />
            </Tooltip>

            <span style={{ fontSize: '13px', fontWeight: 500, color: '#cbd5e1', minWidth: '60px', textAlign: 'center' }}>
              {totalSlides > 0 ? `${currentSlide} / ${totalSlides}` : '-'}
            </span>

            <Tooltip title="下一页 (→ / ↓ / Space / PageDown)">
              <Button
                type="text"
                size="small"
                icon={<RightOutlined style={{ color: currentSlide >= totalSlides ? '#475569' : '#e2e8f0' }} />}
                disabled={currentSlide >= totalSlides || loading}
                onClick={handleNext}
              />
            </Tooltip>

            <div style={{ width: '1px', height: '16px', background: '#334155', margin: '0 4px' }} />

            <Tooltip title="全屏放映 (F) - 支持按 ← → 翻页，Esc 退出">
              <Button
                type="text"
                size="small"
                icon={<FullscreenOutlined style={{ color: '#e2e8f0' }} />}
                onClick={handleToggleFullscreen}
              />
            </Tooltip>
          </Space>
        </div>
      )}

      {/* 核心幻灯片渲染容器 */}
      <div
        style={{
          flex: 1,
          position: 'relative',
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div
          ref={containerRef}
          style={{
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        />

        {/* 全屏操作指引顶部横幅提示 (进入全屏后常驻显示，除非用户主动点击关闭) */}
        {isFullscreen && showFullscreenHint && (
          <div
            style={{
              position: 'absolute',
              top: '24px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 100,
              background: 'rgba(15, 23, 42, 0.94)',
              backdropFilter: 'blur(16px)',
              border: '1px solid rgba(255, 255, 255, 0.18)',
              borderRadius: '12px',
              padding: '12px 20px',
              boxShadow: '0 16px 40px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.06)',
              color: '#f8fafc',
              display: 'flex',
              alignItems: 'center',
              gap: '20px',
              maxWidth: '92vw',
              userSelect: 'none',
              animation: 'fadeIn 0.25s ease-out',
            }}
          >
            {/* 标题标识 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#60a5fa', fontWeight: 600, fontSize: '13px' }}>
              <InfoCircleOutlined style={{ fontSize: '16px' }} />
              <span>全屏放映模式</span>
            </div>

            {/* 操作提示条目 */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#cbd5e1' }}>
                <span>上一张：</span>
                <kbd style={kbdStyle}>←</kbd>
                <span style={{ color: '#64748b' }}>或</span>
                <kbd style={kbdStyle}>↑</kbd>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#cbd5e1' }}>
                <span>下一张：</span>
                <kbd style={kbdStyle}>→</kbd>
                <span style={{ color: '#64748b' }}>或</span>
                <kbd style={kbdStyle}>↓</kbd>
                <span style={{ color: '#64748b' }}>或</span>
                <kbd style={kbdStyle}>Space 空格</kbd>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#cbd5e1' }}>
                <span>退出全屏：</span>
                <kbd style={kbdStyle}>Esc</kbd>
              </div>
            </div>

            {/* 关闭按钮 */}
            <button
              onClick={() => setShowFullscreenHint(false)}
              style={{
                background: 'rgba(255, 255, 255, 0.1)',
                border: 'none',
                borderRadius: '6px',
                padding: '4px 10px',
                color: '#e2e8f0',
                cursor: 'pointer',
                fontSize: '12px',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                transition: 'background 0.15s ease',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(255, 255, 255, 0.2)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(255, 255, 255, 0.1)')}
            >
              <span>我知道了</span>
              <CloseOutlined style={{ fontSize: '10px' }} />
            </button>
          </div>
        )}

        {/* 全屏模式下的底部浮动控制栏（鼠标移动时唤醒，闲置 3 秒后淡出） */}
        {isFullscreen && (
          <div
            style={{
              position: 'absolute',
              bottom: '24px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 90,
              background: 'rgba(15, 23, 42, 0.9)',
              backdropFilter: 'blur(12px)',
              border: '1px solid rgba(255, 255, 255, 0.15)',
              borderRadius: '32px',
              padding: '6px 16px',
              boxShadow: '0 10px 32px rgba(0, 0, 0, 0.6)',
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              opacity: showFloatingControls ? 1 : 0,
              pointerEvents: showFloatingControls ? 'auto' : 'none',
              transition: 'opacity 0.25s ease',
              userSelect: 'none',
            }}
          >
            <Tooltip title="上一张 (← / ↑)">
              <Button
                type="text"
                size="small"
                icon={<LeftOutlined style={{ color: currentSlide <= 1 ? '#475569' : '#f8fafc' }} />}
                disabled={currentSlide <= 1 || loading}
                onClick={handlePrev}
              />
            </Tooltip>

            <span style={{ fontSize: '13px', fontWeight: 600, color: '#f1f5f9', minWidth: '60px', textAlign: 'center' }}>
              {totalSlides > 0 ? `${currentSlide} / ${totalSlides}` : '-'}
            </span>

            <Tooltip title="下一张 (→ / ↓ / Space)">
              <Button
                type="text"
                size="small"
                icon={<RightOutlined style={{ color: currentSlide >= totalSlides ? '#475569' : '#f8fafc' }} />}
                disabled={currentSlide >= totalSlides || loading}
                onClick={handleNext}
              />
            </Tooltip>

            <div style={{ width: '1px', height: '16px', background: 'rgba(255, 255, 255, 0.2)', margin: '0 2px' }} />

            <Tooltip title="查看快捷键操作指南">
              <Button
                type="text"
                size="small"
                icon={<QuestionCircleOutlined style={{ color: '#93c5fd' }} />}
                onClick={() => setShowFullscreenHint(true)}
              />
            </Tooltip>

            <Tooltip title="退出全屏 (Esc)">
              <Button
                type="text"
                size="small"
                icon={<FullscreenExitOutlined style={{ color: '#f8fafc' }} />}
                onClick={handleToggleFullscreen}
              />
            </Tooltip>
          </div>
        )}

        {/* 加载中状态 */}
        {loading && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              background: 'rgba(15, 23, 42, 0.75)',
              zIndex: 20,
            }}
          >
            <Spin tip="正在渲染 PPTX 幻灯片..." />
          </div>
        )}

        {/* 错误提示 */}
        {error && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              padding: '40px',
              background: '#0f172a',
              zIndex: 20,
            }}
          >
            <Empty description={<span style={{ color: '#94a3b8' }}>{`PPT 预览失败: ${error}`}</span>} />
          </div>
        )}
      </div>
    </div>
  )
}
