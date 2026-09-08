import React, { useEffect, useMemo, useState } from 'react'
import { Empty, Spin, Table, Tabs, Tag, Input, Space, Tooltip } from 'antd'
import { SearchOutlined, FileExcelOutlined } from '@ant-design/icons'
import * as XLSX from 'xlsx'
import type { WorkspaceArtifact } from '../../../shared/types.js'
import { rendererApi } from '../../api/bridge.js'

/**
 * 将 0 索引列号转换为 Excel 风格的列字母 (例如 0 -> A, 1 -> B, 25 -> Z, 26 -> AA)
 */
export function getExcelColumnLetter(colIndex: number): string {
  let letter = ''
  let temp = colIndex + 1
  while (temp > 0) {
    const rem = (temp - 1) % 26
    letter = String.fromCharCode(65 + rem) + letter
    temp = Math.floor((temp - 1) / 26)
  }
  return letter
}

/** 单个工作表的解析结果结构 */
export interface ParsedSheetData {
  name: string
  columns: any[]
  data: Record<string, any>[]
  titleBanner?: string
  totalRows: number
  totalCols: number
}

interface XlsxViewerProps {
  /** 支持直接传入产物对象 */
  file?: WorkspaceArtifact
  /** 支持直接传入本地文件绝对路径 */
  filePath?: string
  /** 文件名（用于提示与标题） */
  fileName?: string
}

/**
 * 解析单个工作表，彻底避免数据列丢失与首行大标题截断问题
 */
function parseWorksheet(worksheet: XLSX.WorkSheet, sheetName: string): ParsedSheetData {
  // 采用 defval: '' 避免空值稀疏列被跳过导致索引错位
  const jsonRows = XLSX.utils.sheet_to_json<unknown[]>(worksheet, { header: 1, defval: '' })
  if (!jsonRows || jsonRows.length === 0) {
    return {
      name: sheetName,
      columns: [],
      data: [],
      totalRows: 0,
      totalCols: 0,
    }
  }

  // 1. 全面计算真实最大列数（结合 worksheet['!ref'] 范围与所有行的实际长度）
  let maxCols = 0
  if (worksheet['!ref']) {
    try {
      const range = XLSX.utils.decode_range(worksheet['!ref'])
      maxCols = Math.max(maxCols, range.e.c - range.s.c + 1)
    } catch {
      // 容错处理
    }
  }
  for (const row of jsonRows) {
    if (Array.isArray(row)) {
      maxCols = Math.max(maxCols, row.length)
    }
  }

  if (maxCols === 0) {
    return {
      name: sheetName,
      columns: [],
      data: [],
      totalRows: 0,
      totalCols: 0,
    }
  }

  // 2. 智能识别表头行与大标题横幅
  let headerRowIndex = 0
  let dataStartIndex = 1
  let titleBanner: string | undefined = undefined

  const row0 = Array.isArray(jsonRows[0]) ? jsonRows[0] : []
  const row0FilledCount = row0.filter(cell => cell !== undefined && cell !== null && String(cell).trim() !== '').length

  // 若首行仅有 1 个单元格有内容，而全表拥有多列，且第二行存在多个单元格内容：说明首行为标题横幅，第二行才是真正表头
  if (jsonRows.length > 1 && maxCols > 1 && row0FilledCount === 1) {
    const row1 = Array.isArray(jsonRows[1]) ? jsonRows[1] : []
    const row1FilledCount = row1.filter(cell => cell !== undefined && cell !== null && String(cell).trim() !== '').length
    if (row1FilledCount > 1) {
      titleBanner = String(row0.find(cell => Boolean(cell)) ?? '').trim()
      headerRowIndex = 1
      dataStartIndex = 2
    }
  } else if (jsonRows.length === 1) {
    // 只有 1 行数据时，不能把唯一的一行吃掉当表头，将其作为数据行展示
    headerRowIndex = -1
    dataStartIndex = 0
  }

  const rawHeader = headerRowIndex >= 0 && Array.isArray(jsonRows[headerRowIndex]) ? jsonRows[headerRowIndex] : []

  // 3. 构建表头列结构：首列为行号索引 (#)，其余各列补充 Excel 列字母标号 (A, B, C...)
  const columns: any[] = [
    {
      title: '#',
      key: '__index',
      width: 56,
      fixed: 'left',
      align: 'center',
      render: (_: any, record: any) => (
        <span style={{ color: '#94a3b8', fontSize: '11px', fontFamily: 'monospace' }}>
          {record.__rowIndex}
        </span>
      ),
    },
  ]

  for (let c = 0; c < maxCols; c++) {
    const colLetter = getExcelColumnLetter(c)
    const headerCell = rawHeader[c]
    const headerTitle = headerCell !== undefined && headerCell !== null && String(headerCell).trim() !== ''
      ? String(headerCell).trim()
      : `列 ${colLetter}`

    columns.push({
      title: (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 60 }}>
          <span style={{ fontSize: '10px', color: '#94a3b8', fontWeight: 600, letterSpacing: '0.5px' }}>
            {colLetter}
          </span>
          <span style={{ fontWeight: 600, color: '#1e293b', whiteSpace: 'nowrap' }} title={headerTitle}>
            {headerTitle}
          </span>
        </div>
      ),
      dataIndex: `col_${c}`,
      key: `col_${c}`,
      ellipsis: {
        showTitle: true,
      },
      minWidth: 110,
    })
  }

  // 4. 提取数据行，遍历全部 maxCols，杜绝任何列数据遗漏
  const rawDataRows = jsonRows.slice(dataStartIndex)
  const data: Record<string, any>[] = rawDataRows.map((row, index) => {
    const rowObj: Record<string, any> = {
      key: `row_${index}`,
      __rowIndex: index + 1,
    }
    const rowArr = Array.isArray(row) ? row : []
    for (let c = 0; c < maxCols; c++) {
      const cellVal = rowArr[c]
      let displayVal = ''
      if (cellVal !== undefined && cellVal !== null) {
        if (cellVal instanceof Date) {
          displayVal = cellVal.toLocaleDateString()
        } else if (typeof cellVal === 'object') {
          displayVal = JSON.stringify(cellVal)
        } else {
          displayVal = String(cellVal)
        }
      }
      rowObj[`col_${c}`] = displayVal
    }
    return rowObj
  })

  return {
    name: sheetName,
    columns,
    data,
    titleBanner,
    totalRows: data.length,
    totalCols: maxCols,
  }
}

/**
 * 完整、高性能且无数据截断的 XLSX / XLS / CSV 电子表格在线预览组件
 */
export default function XlsxViewer({ file, filePath, fileName }: XlsxViewerProps) {
  const targetPath = file?.absolutePath || filePath || ''
  const displayName = file?.name || fileName || '表格'

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [sheets, setSheets] = useState<ParsedSheetData[]>([])
  const [activeSheet, setActiveSheet] = useState<string>('')
  const [searchText, setSearchText] = useState('')

  useEffect(() => {
    if (!targetPath) {
      setLoading(false)
      setError('缺少文件路径')
      return
    }

    let active = true
    setLoading(true)
    setError(null)
    setSearchText('')

    async function loadWorkbook() {
      try {
        const res = await rendererApi.workspace.readFile(targetPath, 'base64')
        if (!res.ok) {
          throw new Error(res.error.message)
        }

        // 读取工作簿，开启日期解析与数字格式化
        const workbook = XLSX.read(res.data, {
          type: 'base64',
          cellDates: true,
          cellNF: true,
        })

        const parsedSheets = workbook.SheetNames.map(sheetName => {
          const worksheet = workbook.Sheets[sheetName]
          return parseWorksheet(worksheet, sheetName)
        })

        if (active) {
          setSheets(parsedSheets)
          if (parsedSheets.length > 0) {
            setActiveSheet(parsedSheets[0].name)
          }
        }
      } catch (err) {
        if (active) {
          setError(err instanceof Error ? err.message : '无法解析 Excel 文件')
        }
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    }

    loadWorkbook()
    return () => {
      active = false
    }
  }, [targetPath])

  const currentSheet = useMemo(() => {
    return sheets.find(s => s.name === activeSheet) || sheets[0]
  }, [sheets, activeSheet])

  // 快捷搜索过滤
  const filteredData = useMemo(() => {
    if (!currentSheet) return []
    if (!searchText.trim()) return currentSheet.data
    const query = searchText.trim().toLowerCase()
    return currentSheet.data.filter(row => {
      for (let c = 0; c < currentSheet.totalCols; c++) {
        const val = row[`col_${c}`]
        if (val && String(val).toLowerCase().includes(query)) {
          return true
        }
      }
      return false
    })
  }, [currentSheet, searchText])

  if (loading) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Spin tip="正在解析 Excel 电子表格..." />
      </div>
    )
  }

  if (error) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: '40px' }}>
        <Empty description={`Excel 预览失败: ${error}`} />
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', background: '#ffffff' }}>
      {/* 顶部工具栏：工作表页签与搜索过滤栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '8px',
          padding: '8px 16px',
          borderBottom: '1px solid #e2e8f0',
          background: '#f8fafc',
        }}
      >
        {/* 多工作表 Sheet 标签栏 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
          {sheets.length > 1 ? (
            <Tabs
              activeKey={activeSheet}
              onChange={setActiveSheet}
              items={sheets.map(s => ({
                key: s.name,
                label: (
                  <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <FileExcelOutlined style={{ color: '#16a34a' }} />
                    {s.name}
                  </span>
                ),
              }))}
              size="small"
              style={{ marginBottom: -8 }}
            />
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: 600, color: '#334155' }}>
              <FileExcelOutlined style={{ color: '#16a34a', fontSize: '15px' }} />
              <span>{currentSheet?.name || displayName}</span>
            </div>
          )}
        </div>

        {/* 统计指标与搜索输入框 */}
        <Space size={10} align="center">
          {currentSheet?.titleBanner && (
            <Tag color="blue" style={{ margin: 0, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {currentSheet.titleBanner}
            </Tag>
          )}
          {currentSheet && (
            <span style={{ fontSize: '12px', color: '#64748b' }}>
              共 {currentSheet.totalRows} 行 · {currentSheet.totalCols} 列
            </span>
          )}
          <Input
            placeholder="搜索表格数据..."
            prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
            value={searchText}
            onChange={e => setSearchText(e.target.value)}
            allowClear
            size="small"
            style={{ width: 160 }}
          />
        </Space>
      </div>

      {/* 核心表格展示区域 */}
      <div style={{ flex: 1, overflow: 'auto', padding: '12px' }}>
        {currentSheet && (
          <Table
            columns={currentSheet.columns}
            dataSource={filteredData}
            pagination={{
              pageSize: 50,
              showSizeChanger: true,
              pageSizeOptions: ['20', '50', '100', '200'],
              showTotal: total => `共 ${total} 条数据`,
              size: 'small',
            }}
            size="small"
            bordered
            scroll={{ x: 'max-content', y: 'calc(100vh - 280px)' }}
          />
        )}
      </div>
    </div>
  )
}
