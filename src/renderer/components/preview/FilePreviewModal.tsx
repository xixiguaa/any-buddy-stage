import React, { useEffect, useRef, useState } from 'react'
import { Modal, Empty, Spin, Button, Tag, Space, Tooltip } from 'antd'
import {
  FileTextOutlined,
  FileExcelOutlined,
  FilePptOutlined,
  FilePdfOutlined,
  FileImageOutlined,
  FileOutlined,
  FolderOpenOutlined,
  FullscreenOutlined,
  FullscreenExitOutlined,
} from '@ant-design/icons'
import * as pdfjsLib from 'pdfjs-dist'
import { rendererApi } from '../../api/bridge.js'
import { renderMarkdown } from '../../utils/markdown.js'
import XlsxViewer from './XlsxViewer.js'
import PptxViewer from './PptxViewer.js'
import DocxViewer from './DocxViewer.js'

/**
 * 将 Base64 字符串解码为二进制 ArrayBuffer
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

/**
 * 格式化文件大小
 */
function formatFileSize(size?: number) {
  if (!size || !Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/**
 * 根据文件后缀获取图标
 */
function getFileIcon(ext: string) {
  const lower = ext.toLowerCase()
  if (['xlsx', 'xls', 'csv'].includes(lower)) {
    return <FileExcelOutlined style={{ color: '#16a34a' }} />
  }
  if (['pptx', 'ppt'].includes(lower)) {
    return <FilePptOutlined style={{ color: '#ea580c' }} />
  }
  if (['docx', 'doc'].includes(lower)) {
    return <FileTextOutlined style={{ color: '#2563eb' }} />
  }
  if (['pdf'].includes(lower)) {
    return <FilePdfOutlined style={{ color: '#dc2626' }} />
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(lower)) {
    return <FileImageOutlined style={{ color: '#9333ea' }} />
  }
  return <FileOutlined style={{ color: '#64748b' }} />
}

/**
 * DOCX 文档在线预览子组件 (使用升级后的 DocxViewer)
 */
function DocxPreviewBlock({ filePath, fileName }: { filePath: string; fileName?: string }) {
  return <DocxViewer filePath={filePath} fileName={fileName} />
}

/**
 * PDF 文档在线预览子组件
 */
function PdfPreviewBlock({ filePath }: { filePath: string }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [currentPage, setCurrentPage] = useState(1)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError(null)
    setPdfDoc(null)

    async function loadPdf() {
      try {
        const res = await rendererApi.workspace.readFile(filePath, 'base64')
        if (!res.ok) throw new Error(res.error.message)
        const buffer = base64ToArrayBuffer(res.data)
        const task = pdfjsLib.getDocument({ data: buffer })
        const doc = await task.promise
        if (active) {
          setPdfDoc(doc)
          setNumPages(doc.numPages)
          setCurrentPage(1)
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : '无法解析 PDF 文档')
      } finally {
        if (active) setLoading(false)
      }
    }

    loadPdf()
    return () => {
      active = false
    }
  }, [filePath])

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return
    let active = true

    async function renderPage() {
      try {
        const page = await pdfDoc!.getPage(currentPage)
        if (!active || !canvasRef.current) return
        const viewport = page.getViewport({ scale: 1.25 })
        const canvas = canvasRef.current
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        canvas.width = viewport.width
        canvas.height = viewport.height
        await (page.render({ canvasContext: ctx, viewport } as any)).promise
      } catch {
        // 忽略中止报错
      }
    }

    renderPage()
    return () => {
      active = false
    }
  }, [pdfDoc, currentPage])

  if (loading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Spin tip="正在加载 PDF 文档..." />
      </div>
    )
  }

  if (error) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Empty description={`PDF 预览失败: ${error}`} />
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#525659' }}>
      {/* 底部或顶部翻页栏 */}
      <div style={{ padding: '8px 16px', background: '#323639', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', color: '#fff' }}>
        <Button size="small" disabled={currentPage <= 1} onClick={() => setCurrentPage(p => p - 1)}>上一页</Button>
        <span>{currentPage} / {numPages}</span>
        <Button size="small" disabled={currentPage >= numPages} onClick={() => setCurrentPage(p => p + 1)}>下一页</Button>
      </div>
      <div style={{ flex: 1, overflow: 'auto', display: 'flex', justifyContent: 'center', padding: '24px' }}>
        <canvas ref={canvasRef} style={{ boxShadow: '0 4px 16px rgba(0,0,0,0.3)', background: '#fff' }} />
      </div>
    </div>
  )
}

/**
 * 图片预览子组件
 */
function ImagePreviewBlock({ filePath }: { filePath: string }) {
  const [src, setSrc] = useState<string>('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)

    async function loadImage() {
      try {
        const res = await rendererApi.workspace.readFile(filePath, 'base64')
        if (res.ok && active) {
          const ext = filePath.split('.').pop()?.toLowerCase() || 'png'
          const mime = ext === 'svg' ? 'image/svg+xml' : `image/${ext}`
          setSrc(`data:${mime};base64,${res.data}`)
        }
      } catch {
        // 忽略
      } finally {
        if (active) setLoading(false)
      }
    }

    loadImage()
    return () => {
      active = false
    }
  }, [filePath])

  if (loading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Spin tip="正在加载图片..." />
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', background: '#0f172a', padding: '24px' }}>
      <img src={src} alt="预览图片" style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: '4px' }} />
    </div>
  )
}

/**
 * 纯文本 / Markdown 预览子组件
 */
function TextPreviewBlock({ filePath }: { filePath: string }) {
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)

    async function loadText() {
      try {
        const res = await rendererApi.workspace.readFile(filePath, 'utf8')
        if (res.ok && active) {
          setContent(res.data)
        }
      } catch {
        // 忽略
      } finally {
        if (active) setLoading(false)
      }
    }

    loadText()
    return () => {
      active = false
    }
  }, [filePath])

  if (loading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Spin tip="正在加载文本内容..." />
      </div>
    )
  }

  return (
    <div style={{ height: '100%', overflow: 'auto', padding: '24px', background: '#ffffff' }}>
      {renderMarkdown(content)}
    </div>
  )
}

export interface FilePreviewModalProps {
  open: boolean
  onClose: () => void
  file?: {
    name: string
    sourcePath?: string
    absolutePath?: string
    extension?: string
    size?: number
  } | null
}

/**
 * 通用文件在线预览弹窗组件
 */
export default function FilePreviewModal({ open, onClose, file }: FilePreviewModalProps) {
  const [isFullscreen, setIsFullscreen] = useState(false)

  if (!file) return null

  const targetPath = file.absolutePath || file.sourcePath || ''
  const ext = (file.extension || file.name.split('.').pop() || '').toLowerCase()

  // 分发渲染具体的预览内容
  const renderContent = () => {
    if (!targetPath) {
      return (
        <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '48px' }}>
          <Empty description="该文件路径无效，无法加载预览" />
        </div>
      )
    }

    if (['xlsx', 'xls', 'csv'].includes(ext)) {
      return <XlsxViewer filePath={targetPath} fileName={file.name} />
    }

    if (['pptx', 'ppt'].includes(ext)) {
      return <PptxViewer filePath={targetPath} fileName={file.name} />
    }

    if (['docx', 'doc'].includes(ext)) {
      return <DocxPreviewBlock filePath={targetPath} fileName={file.name} />
    }

    if (['pdf'].includes(ext)) {
      return <PdfPreviewBlock filePath={targetPath} />
    }

    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) {
      return <ImagePreviewBlock filePath={targetPath} />
    }

    if (['md', 'txt', 'json', 'js', 'ts', 'tsx', 'jsx', 'py', 'html', 'css', 'scss', 'yml', 'yaml', 'xml'].includes(ext)) {
      return <TextPreviewBlock filePath={targetPath} />
    }

    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '48px' }}>
        <Empty description={`暂不支持 .${ext} 文件格式的在线预览`} />
      </div>
    )
  }

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={isFullscreen ? '100vw' : '85vw'}
      style={
        isFullscreen
          ? { top: 0, padding: 0, maxWidth: '100vw', margin: 0 }
          : { top: '5vh', paddingBottom: 0 }
      }
      styles={{
        wrapper: {
          overflow: 'hidden',
        },
        body: {
          height: isFullscreen ? 'calc(100vh - 54px)' : 'calc(86vh - 54px)',
          padding: 0,
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
        },
      }}
      title={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 20px', borderBottom: '1px solid #f1f5f9' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
            {getFileIcon(ext)}
            <span style={{ fontWeight: 600, fontSize: '15px', color: '#1e293b', maxWidth: '40vw', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {file.name}
            </span>
            {file.size ? (
              <Tag style={{ margin: 0, fontSize: '11px', color: '#64748b' }}>
                {formatFileSize(file.size)}
              </Tag>
            ) : null}
          </div>

          <Space size={8} style={{ marginRight: 24 }}>
            <Tooltip title={isFullscreen ? '退出全屏' : '全屏预览'}>
              <Button
                type="text"
                size="small"
                icon={isFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />}
                onClick={() => setIsFullscreen(!isFullscreen)}
              />
            </Tooltip>
          </Space>
        </div>
      }
    >
      <div style={{ flex: 1, height: '100%', overflow: 'hidden' }}>
        {renderContent()}
      </div>
    </Modal>
  )
}
