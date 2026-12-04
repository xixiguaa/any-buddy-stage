import React, { useEffect, useRef, useState, useCallback } from 'react'
import { Empty, Spin, Button, Tooltip, Space, Tag } from 'antd'
import {
  FileTextOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
  ColumnWidthOutlined,
  OneToOneOutlined,
} from '@ant-design/icons'
import { renderAsync as renderDocx } from 'docx-preview'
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

export interface DocxViewerProps {
  /** 支持直接传入产物对象 */
  file?: WorkspaceArtifact
  /** 支持直接传入本地文件绝对路径 */
  filePath?: string
  /** 文件名（用于提示与标题） */
  fileName?: string
}

/**
 * DOCX 文档富交互预览组件 (基于 docx-preview 升级)
 * 解决默认渲染尺寸超出预览框截断、居中负边距裁切问题，
 * 支持自适应缩放至预览框、手动缩放调节、Ctrl+滚轮缩放与 1:1 复位。
 */
export default function DocxViewer({ file, filePath, fileName }: DocxViewerProps) {
  const targetPath = file?.absolutePath || filePath || ''
  const displayName = file?.name || fileName || 'Word 文档'

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const renderMountRef = useRef<HTMLDivElement>(null)
  const baseDocWidthRef = useRef<number>(816)
  const isFitWidthRef = useRef<boolean>(true)

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [scale, setScale] = useState<number>(1)
  const [isFitWidth, setIsFitWidth] = useState<boolean>(true)
  const [pageCount, setPageCount] = useState<number>(0)

  // 计算并应用适应宽度的缩放比例
  const applyFitWidth = useCallback((containerWidth?: number, allowEnlarge = false) => {
    const width = containerWidth ?? scrollContainerRef.current?.clientWidth ?? 0
    const docWidth = baseDocWidthRef.current || 816
    if (width > 0 && docWidth > 0) {
      // 留出左右各 16px 的可视安全呼吸边距 (共 32px)
      const availableWidth = Math.max(100, width - 32)
      const fitScale = Number((availableWidth / docWidth).toFixed(2))
      // 默认缩小以容纳于预览框，最大不超过 1.0 (避免过度拉大失真)；如手动点击适应宽度则最高 2.5
      const maxScale = allowEnlarge ? 2.5 : 1.0
      const targetScale = Math.max(0.2, Math.min(maxScale, fitScale))
      setScale(targetScale)
    }
  }, [])

  // 加载并解析 DOCX 二进制内容
  useEffect(() => {
    if (!targetPath) {
      setLoading(false)
      setError('缺少文件路径')
      return
    }

    let active = true
    setLoading(true)
    setError(null)
    setPageCount(0)

    async function loadDocx() {
      try {
        const res = await rendererApi.workspace.readFile(targetPath, 'base64')
        if (!res.ok) {
          throw new Error(res.error.message)
        }
        const buffer = base64ToArrayBuffer(res.data)
        if (!renderMountRef.current || !active) return

        // 清空挂载节点
        renderMountRef.current.innerHTML = ''

        // 执行 docx-preview 渲染
        await renderDocx(buffer, renderMountRef.current, undefined, {
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          experimental: true,
          breakPages: true,
        })

        if (!active || !renderMountRef.current) return

        // 统计生成的文档页数，并测量实际文档宽度
        const sections = renderMountRef.current.querySelectorAll('section.docx')
        setPageCount(sections.length)

        let measuredWidth = 816
        if (sections.length > 0) {
          let maxW = 0
          sections.forEach((sec) => {
            const el = sec as HTMLElement
            const rectW = el.getBoundingClientRect().width
            const naturalW = rectW > 0 ? rectW : el.offsetWidth
            if (naturalW > maxW) maxW = naturalW
          })
          if (maxW > 0) measuredWidth = maxW
        }
        baseDocWidthRef.current = measuredWidth

        // 初始默认进入自适应宽度模式，完整缩小到预览框内
        isFitWidthRef.current = true
        setIsFitWidth(true)
        requestAnimationFrame(() => {
          applyFitWidth()
        })
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : '无法解析 DOCX 文档')
        }
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    }

    loadDocx()
    return () => {
      active = false
    }
  }, [targetPath, applyFitWidth])

  // 监听预览框容器尺寸变化 (如侧边栏全屏展开/还原或窗口拉伸)，自适应更新比例
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (isFitWidthRef.current && entry.contentRect.width > 0) {
          applyFitWidth(entry.contentRect.width)
        }
      }
    })

    resizeObserver.observe(container)
    return () => {
      resizeObserver.disconnect()
    }
  }, [applyFitWidth])

  // 放大
  const handleZoomIn = () => {
    isFitWidthRef.current = false
    setIsFitWidth(false)
    setScale((prev) => Math.min(3.0, Number((prev + 0.1).toFixed(2))))
  }

  // 缩小
  const handleZoomOut = () => {
    isFitWidthRef.current = false
    setIsFitWidth(false)
    setScale((prev) => Math.max(0.2, Number((prev - 0.1).toFixed(2))))
  }

  // 恢复 100% 原始比例
  const handleReset100 = () => {
    isFitWidthRef.current = false
    setIsFitWidth(false)
    setScale(1.0)
  }

  // 手动点击切换“适合宽度”
  const handleToggleFitWidth = () => {
    isFitWidthRef.current = true
    setIsFitWidth(true)
    applyFitWidth(undefined, true)
  }

  // 支持 Ctrl + 滚轮平滑缩放
  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      isFitWidthRef.current = false
      setIsFitWidth(false)
      const step = e.deltaY < 0 ? 0.05 : -0.05
      setScale((prev) => Math.max(0.2, Math.min(3.0, Number((prev + step).toFixed(2)))))
    }
  }

  return (
    <div
      className="anybuddy-docx-viewer"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        width: '100%',
        background: '#f8fafc',
        position: 'relative',
        overflow: 'hidden',
      }}
      onWheel={handleWheel}
    >
      {/* 嵌入样式覆盖 docx-preview 默认样式 */}
      <style>{`
        .anybuddy-docx-viewer .docx-wrapper {
          background: transparent !important;
          padding: 16px 0 32px 0 !important;
          display: flex !important;
          flex-direction: column !important;
          align-items: safe center !important;
          min-width: 100% !important;
          width: fit-content !important;
          box-sizing: border-box !important;
          margin: 0 auto !important;
        }
        .anybuddy-docx-viewer .docx-wrapper > section.docx {
          background: #ffffff !important;
          box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08), 0 1px 4px rgba(0, 0, 0, 0.04) !important;
          margin-bottom: 24px !important;
          border-radius: 2px !important;
        }
      `}</style>

      {/* 顶部 DOCX 控制工具栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '6px 14px',
          background: '#ffffff',
          borderBottom: '1px solid #e2e8f0',
          color: '#0f172a',
          userSelect: 'none',
          flexShrink: 0,
          gap: '8px',
          zIndex: 10,
        }}
      >
        {/* 左侧：文件信息与页数展示 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1, overflow: 'hidden' }}>
          <FileTextOutlined style={{ color: '#2563eb', fontSize: '15px', flexShrink: 0 }} />
          <span
            style={{
              fontSize: '13px',
              fontWeight: 600,
              color: '#1e293b',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {displayName}
          </span>
          {pageCount > 0 && (
            <Tag color="blue" style={{ margin: 0, fontSize: '11px', lineHeight: '18px', padding: '0 6px', borderRadius: '10px', flexShrink: 0 }}>
              共 {pageCount} 页
            </Tag>
          )}
        </div>

        {/* 右侧：缩放控制器 */}
        <Space size={4} align="center" style={{ flexShrink: 0 }}>
          <Tooltip title="缩小 (Ctrl + 滚轮向下)">
            <Button
              type="text"
              size="small"
              icon={<ZoomOutOutlined />}
              disabled={scale <= 0.2 || loading}
              onClick={handleZoomOut}
            />
          </Tooltip>

          <span
            style={{
              fontSize: '12px',
              fontWeight: 500,
              color: '#475569',
              minWidth: '46px',
              textAlign: 'center',
              userSelect: 'none',
              padding: '2px 4px',
              borderRadius: '4px',
              background: '#f1f5f9',
            }}
          >
            {Math.round(scale * 100)}%
          </span>

          <Tooltip title="放大 (Ctrl + 滚轮向上)">
            <Button
              type="text"
              size="small"
              icon={<ZoomInOutlined />}
              disabled={scale >= 3.0 || loading}
              onClick={handleZoomIn}
            />
          </Tooltip>

          <div style={{ width: '1px', height: '14px', background: '#cbd5e1', margin: '0 4px' }} />

          <Tooltip title="自适应宽度（整体缩小以完全适应预览框）">
            <Button
              type={isFitWidth ? 'primary' : 'text'}
              size="small"
              icon={<ColumnWidthOutlined />}
              disabled={loading}
              onClick={handleToggleFitWidth}
              style={{
                fontSize: '12px',
                height: '24px',
                padding: '0 8px',
              }}
            >
              适合宽度
            </Button>
          </Tooltip>

          <Tooltip title="恢复 100% 实际大小">
            <Button
              type="text"
              size="small"
              icon={<OneToOneOutlined />}
              disabled={loading}
              onClick={handleReset100}
              style={{
                fontSize: '12px',
                height: '24px',
                padding: '0 6px',
                color: scale === 1.0 && !isFitWidth ? '#2563eb' : undefined,
              }}
            >
              100%
            </Button>
          </Tooltip>
        </Space>
      </div>

      {/* 主体滚动浏览区域 */}
      <div
        ref={scrollContainerRef}
        style={{
          flex: 1,
          width: '100%',
          height: '100%',
          overflow: 'auto',
          background: '#f1f5f9',
          position: 'relative',
        }}
      >
        {/* 居中并排版内容的弹性容器 */}
        <div
          style={{
            minWidth: '100%',
            width: 'fit-content',
            display: 'flex',
            justifyContent: 'safe center',
            boxSizing: 'border-box',
            margin: '0 auto',
          }}
        >
          {/* DOCX 实际挂载点，应用原生 CSS zoom 缩放 */}
          <div
            ref={renderMountRef}
            style={
              {
                zoom: scale,
                transformOrigin: 'top center',
              } as React.CSSProperties
            }
          />
        </div>

        {/* 加载状态 */}
        {loading && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'grid',
              placeItems: 'center',
              background: 'rgba(241, 245, 249, 0.85)',
              zIndex: 20,
            }}
          >
            <Spin tip="正在渲染 DOCX 文档..." />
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
              background: '#f8fafc',
              zIndex: 20,
            }}
          >
            <Empty description={`DOCX 预览失败: ${error}`} />
          </div>
        )}
      </div>
    </div>
  )
}
