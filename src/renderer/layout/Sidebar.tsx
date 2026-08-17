import { useMemo, useState } from 'react'
import type { ModelApiMode, TaskSummary } from '../../shared/types.js'
import { NavLink, useNavigate, useLocation } from 'react-router-dom'
import { Layout, Button, Badge, Modal, Input, Popover, Avatar, Dropdown, Space, Tag, Tooltip, Switch, Divider, Form, Card } from 'antd'
import {
  PlusOutlined,
  SearchOutlined,
  FilterOutlined,
  SettingOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  DownOutlined,
  RightOutlined,
  UserOutlined,
  SyncOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  DatabaseOutlined,
  DeleteOutlined,
  LoadingOutlined,
  SlidersOutlined
} from '@ant-design/icons'
import { Sparkles, ShieldAlert, Award, MoreHorizontal } from 'lucide-react'
import logoImg from '../assets/img/logo.png'
import { useAppStore } from '../stores/app-store.js'
import { createStclawClients } from '../api/clients.js'
import { rendererApi } from '../api/bridge.js'
import CustomPopover from '../components/Popover.js'

const { Sider } = Layout

const TIME_FILTERS = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: 'last_7_days', label: '7d' },
  { value: 'last_30_days', label: '30d' },
] as const

/**
 * 匹配任务更新时间范围
 */
function matchesTimeRange(updatedAt: string, timeRange: (typeof TIME_FILTERS)[number]['value']) {
  if (timeRange === 'all') {
    return true
  }

  const updated = new Date(updatedAt)
  if (Number.isNaN(updated.getTime())) {
    return false
  }

  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())

  if (timeRange === 'today') {
    return updated.getTime() >= startOfToday.getTime()
  }

  const daysBack = timeRange === 'last_7_days' ? 7 : 30
  const cutoff = new Date(startOfToday)
  cutoff.setDate(cutoff.getDate() - (daysBack - 1))
  return updated.getTime() >= cutoff.getTime()
}

export default function Sidebar() {
  const navigate = useNavigate()
  const location = useLocation()
  const tasks = useAppStore(state => state.tasks)
  const workspaces = useAppStore(state => state.workspaces)
  const search = useAppStore(state => state.sidebarSearch)
  const statusFilter = useAppStore(state => state.sidebarStatusFilter)
  const timeRange = useAppStore(state => state.sidebarTimeRange)
  const settings = useAppStore(state => state.settings)
  const customModels = useAppStore(state => state.customModels)

  const setSidebarSearch = useAppStore(state => state.setSidebarSearch)
  const setSidebarStatusFilter = useAppStore(state => state.setSidebarStatusFilter)
  const setSidebarTimeRange = useAppStore(state => state.setSidebarTimeRange)
  const saveCustomModels = useAppStore(state => state.saveCustomModels)
  const updateSettings = useAppStore(state => state.updateSettings)
  const deleteTask = useAppStore(state => state.deleteTask)

  const [showSearchModal, setShowSearchModal] = useState(false)
  const [showFilterPopover, setShowFilterPopover] = useState(false)
  const [expandedWorkspaceIds, setExpandedWorkspaceIds] = useState<Record<string, boolean>>({})
  const [collapsed, setCollapsed] = useState(false)

  const [tasksCollapsed, setTasksCollapsed] = useState(false)
  const [workspacesCollapsed, setWorkspacesCollapsed] = useState(false)
  const [hoveredWorkspaceId, setHoveredWorkspaceId] = useState<string | null>(null)
  const [activeWorkspacePopoverId, setActiveWorkspacePopoverId] = useState<string | null>(null)
  const [hoveredTopTaskId, setHoveredTopTaskId] = useState<string | null>(null)
  const [hoveredSpaceTaskId, setHoveredSpaceTaskId] = useState<string | null>(null)
  const [activeTaskPopoverId, setActiveTaskPopoverId] = useState<string | null>(null)

  // 设置弹窗状态
  const [showSettingsModal, setShowSettingsModal] = useState(false)
  const [activeSettingsTab, setActiveSettingsTab] = useState('account')

  // 自定义模型表单状态
  const [newModelName, setNewModelName] = useState('')
  const [newModelEndpoint, setNewModelEndpoint] = useState('')
  const [newModelKey, setNewModelKey] = useState('')
  const [newModelBase, setNewModelBase] = useState('')
  const [newModelApiMode, setNewModelApiMode] = useState<ModelApiMode>('auto')

  // 全局助理设置表单状态
  const [wechatWebhook, setWechatWebhook] = useState(settings?.wechatWebhook ?? '')
  const [wechatSecret, setWechatSecret] = useState(settings?.wechatSecret ?? '')
  const [dingtalkWebhook, setDingtalkWebhook] = useState(settings?.dingtalkWebhook ?? '')
  const [dingtalkSecret, setDingtalkSecret] = useState(settings?.dingtalkSecret ?? '')

  useMemo(() => {
    if (settings) {
      setWechatWebhook(settings.wechatWebhook ?? '')
      setWechatSecret(settings.wechatSecret ?? '')
      setDingtalkWebhook(settings.dingtalkWebhook ?? '')
      setDingtalkSecret(settings.dingtalkSecret ?? '')
    }
  }, [settings])

  // 根据搜索词和筛选条件过滤任务
  const filteredTasks = useMemo(() => {
    const keyword = search.trim().toLowerCase()
    return tasks.filter(task => {
      if (statusFilter === 'active' && !['queued', 'running', 'paused', 'waiting_approval'].includes(task.status)) {
        return false
      }
      if (statusFilter === 'waiting_approval' && task.status !== 'waiting_approval') {
        return false
      }
      if (statusFilter === 'failed' && task.status !== 'failed') {
        return false
      }
      if (!matchesTimeRange(task.updatedAt, timeRange)) {
        return false
      }
      if (!keyword) return true
      return `${task.title} ${task.primaryWorkspaceName ?? ''} ${task.status}`.toLowerCase().includes(keyword)
    })
  }, [search, statusFilter, tasks, timeRange])

  // 按工作空间聚合任务列表
  const tasksByWorkspace = useMemo(() => {
    return workspaces.map(workspace => ({
      workspace,
      tasks: filteredTasks.filter(task => task.primaryWorkspaceId === workspace.id),
    }))
  }, [filteredTasks, workspaces])

  // 切换工作空间展开/收起状态
  function toggleWorkspace(workspaceId: string) {
    setExpandedWorkspaceIds(state => ({
      ...state,
      [workspaceId]: !state[workspaceId],
    }))
  }

  // 处理用户菜单或偏好项点击事件
  const handleUserMenuClick = (info: { key: string }) => {
    if (info.key === 'settings') {
      setShowSettingsModal(true)
      setActiveSettingsTab('system')
    } else if (info.key === 'update') {
      Modal.info({
        title: '检查更新',
        content: '当前已是最新版本 v1.1.5',
      })
    }
  }

  // 侧边栏底部偏好菜单配置
  const userMenuItems = {
    items: [
      { key: 'settings', label: '系统设置', icon: <SettingOutlined /> },
      { key: 'update', label: '检查更新', icon: <SyncOutlined /> },
    ],
    onClick: handleUserMenuClick,
  }

  // 删除任务处理逻辑
  const handleDeleteTask = (task: typeof tasks[number]) => {
    Modal.confirm({
      title: '删除任务',
      content: `确定要删除任务 "${task.title}" 吗？此操作不可逆。`,
      okText: '确定',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        await deleteTask(task.id)
        if (location.pathname.startsWith(`/tasks/${task.id}`)) {
          navigate('/tasks/new')
        }
      }
    })
  }

  /** 打开任务绑定的主工作区文件夹。 */
  const handleOpenTaskWorkspaceFolder = async (task: TaskSummary) => {
    if (!task.primaryWorkspaceId) {
      Modal.warning({
        title: '无法打开文件夹',
        content: '该任务尚未绑定主工作区。',
      })
      return
    }

    const clients = createStclawClients(rendererApi)
    const result = await clients.workspace.openFolder(task.primaryWorkspaceId)
    if (!result.ok) {
      Modal.error({
        title: '无法打开文件夹',
        content: result.error.message || '工作区文件夹可能已被删除或移动。',
      })
    }
  }

  /** 渲染任务悬停时的操作菜单，菜单打开后保持可见。 */
  const renderTaskActions = (task: TaskSummary, isHovered: boolean) => {
    if (!isHovered && activeTaskPopoverId !== task.id) return null

    return (
      <CustomPopover
        content={
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '132px' }}>
            <Button
              type="text"
              size="small"
              icon={<FolderOpenOutlined />}
              style={{ textAlign: 'left', fontSize: '12px', justifyContent: 'flex-start' }}
              onClick={async event => {
                event.preventDefault()
                event.stopPropagation()
                setActiveTaskPopoverId(null)
                await handleOpenTaskWorkspaceFolder(task)
              }}
            >
              打开文件夹
            </Button>
            <Button
              type="text"
              size="small"
              danger
              icon={<DeleteOutlined />}
              style={{ textAlign: 'left', fontSize: '12px', justifyContent: 'flex-start' }}
              onClick={event => {
                event.preventDefault()
                event.stopPropagation()
                setActiveTaskPopoverId(null)
                handleDeleteTask(task)
              }}
            >
              删除任务
            </Button>
          </div>
        }
        trigger="click"
        placement="bottomRight"
        open={activeTaskPopoverId === task.id}
        onOpenChange={(open: boolean) => setActiveTaskPopoverId(open ? task.id : null)}
      >
        <Button
          type="text"
          size="small"
          aria-label={`打开任务“${task.title}”的操作菜单`}
          icon={<MoreHorizontal size={15} />}
          onClick={event => event.preventDefault()}
          style={{ width: '22px', height: '22px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b' }}
        />
      </CustomPopover>
    )
  }

  // 获取状态 Tag 标签（适配主题紫色透明底背景）
  const getStatusTag = (status: string) => {
    const tagStyle = { margin: 0, fontSize: '10px', height: '20px', lineHeight: '18px', padding: '0 6px', display: 'inline-flex', alignItems: 'center', borderRadius: '4px', fontWeight: 500 }
    switch (status) {
      case 'running':
        return <LoadingOutlined title="运行中" aria-label="运行中" spin style={{ color: '#6F2BDC', fontSize: '15px' }} />
      case 'waiting_approval':
      case 'paused':
        return <Tag style={{ ...tagStyle, background: 'rgba(111, 43, 220, 0.08)', color: '#6F2BDC', border: '1px solid rgba(111, 43, 220, 0.15)' }}>Paused</Tag>
      case 'failed':
        return <Tag style={{ ...tagStyle, background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.2)' }}>Failed</Tag>
      case 'completed':
        return <Tag style={{ ...tagStyle, background: 'rgba(16, 185, 129, 0.1)', color: '#10b981', border: '1px solid rgba(16, 185, 129, 0.2)' }}>Done</Tag>
      default:
        return <Tag style={{ ...tagStyle, background: 'rgba(111, 43, 220, 0.08)', color: '#6F2BDC', border: '1px solid rgba(111, 43, 220, 0.15)' }}>{status}</Tag>
    }
  }

  // 添加自定义模型
  const handleAddCustomModel = async () => {
    if (!newModelName || !newModelEndpoint) {
      Modal.error({ title: '添加失败', content: '模型名称和接口地址不能为空' })
      return
    }
    if (!newModelBase.trim()) {
      Modal.error({ title: '添加失败', content: '模型型号不能为空' })
      return
    }
    const now = new Date().toISOString()
    const normalizedEndpoint = newModelEndpoint.trim().replace(/\/+$/, '')
    const inferredApiMode: ModelApiMode = /deepseek/i.test(normalizedEndpoint) ? 'chat_completions' : newModelApiMode
    const newModel = {
      id: newModelName.toLowerCase().replace(/[^a-z0-9-_]+/g, '-'),
      name: newModelName,
      provider: 'openai_compatible' as const,
      baseUrl: normalizedEndpoint,
      apiKeyRef: newModelKey || undefined,
      modelName: newModelBase.trim(),
      apiMode: inferredApiMode,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    const updated = [...customModels, newModel]
    await saveCustomModels(updated)
    setNewModelName('')
    setNewModelEndpoint('')
    setNewModelKey('')
    setNewModelBase('')
    setNewModelApiMode('auto')
    Modal.success({ title: '保存成功', content: '自定义模型已保存写入' })
  }

  // 删除自定义模型
  const handleDeleteCustomModel = async (modelId: string) => {
    const updated = customModels.filter(model => model.id !== modelId)
    await saveCustomModels(updated)
  }

  // 保存全局助理配置
  const handleSaveAssistantConfig = async () => {
    await updateSettings({
      wechatWebhook,
      wechatSecret,
      dingtalkWebhook,
      dingtalkSecret
    })
    Modal.success({ title: '保存成功', content: '全局助理集成配置已更新' })
  }

  // 时间筛选 Popover 内容（主色调调优为紫色）
  const filterContent = (
    <div style={{ padding: '8px 4px', width: '220px', background: '#ffffff' }}>
      <div style={{ marginBottom: '12px' }}>
        <div style={{ fontSize: '13px', fontWeight: 600, color: '#334155', marginBottom: '8px' }}>筛选时间：</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {(['all', 'today', 'last_7_days', 'last_30_days'] as const).map(value => {
            const labels = { all: '全部时间', today: '今天', last_7_days: '最近 7 天', last_30_days: '最近 30 天' }
            const active = timeRange === value
            return (
              <Button
                key={value}
                type={active ? 'primary' : 'default'}
                size="small"
                onClick={() => setSidebarTimeRange(value)}
                style={{
                  textAlign: 'left',
                  borderRadius: '6px',
                  background: active ? '#6F2BDC' : 'transparent',
                  color: active ? '#ffffff' : '#475569',
                  border: active ? '1px solid #6F2BDC' : '1px solid #e2e8f0',
                  boxShadow: 'none',
                }}
              >
                {labels[value]}
              </Button>
            )
          })}
        </div>
      </div>
      <Divider style={{ margin: '8px 0' }} />
      <Button
        type="text"
        danger
        block
        onClick={() => {
          setSidebarTimeRange('all')
          setSidebarStatusFilter('all')
          setSidebarSearch('')
        }}
        style={{ fontSize: '12px', height: '28px', padding: 0 }}
      >
        清空筛选条件（重置）
      </Button>
    </div>
  )

  return (
    <Sider
      width={280}
      collapsedWidth={64}
      collapsible
      collapsed={collapsed}
      trigger={null}
      theme="light"
      style={{
        borderRight: '1px solid #e2e8f0',
        background: '#f8fafc',
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 12px' }}>
        {/* 顶部品牌区域与头部动作控制按钮 */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: collapsed ? 'center' : 'space-between',
          marginBottom: '20px',
          padding: '0 4px'
        }}>
          {!collapsed ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {/* 使用项目 logo 图片 */}
                <img
                  src={logoImg}
                  alt="logo"
                  style={{
                    width: '130px',
                    height: '36px',
                    objectFit: "fill"
                  }}
                />
              </div>
              <Space size={2}>
                <Tooltip title="收起侧边栏">
                  <Button
                    type="text"
                    size="small"
                    icon={<MenuFoldOutlined />}
                    onClick={() => setCollapsed(true)}
                    style={{ color: '#64748b', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  />
                </Tooltip>
                <Tooltip title="搜索任务">
                  <Button
                    type="text"
                    size="small"
                    icon={<SearchOutlined />}
                    onClick={() => setShowSearchModal(true)}
                    style={{ color: '#64748b', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                  />
                </Tooltip>
                <Popover
                  content={filterContent}
                  trigger="click"
                  placement="bottomRight"
                  open={showFilterPopover}
                  onOpenChange={setShowFilterPopover}
                  overlayStyle={{ zIndex: 1050 }}
                >
                  <Tooltip title="筛选选项">
                    <Button
                      type="text"
                      size="small"
                      icon={<FilterOutlined />}
                      style={{ color: '#64748b', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    />
                  </Tooltip>
                </Popover>
              </Space>
            </>
          ) : (
            <Button
              type="text"
              icon={<MenuUnfoldOutlined />}
              onClick={() => setCollapsed(false)}
              style={{ color: '#64748b' }}
            />
          )}
        </div>

        {/* 侧边栏可滚动区域 */}
        <div style={{ flex: 1, overflowY: 'auto', margin: '0 -4px', padding: '0 4px' }}>
          {/* 主导航入口 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginBottom: '20px' }}>
            <NavLink
              to="/tasks/new"
              className={({ isActive }) => `sidebar-nav-item ${isActive && location.pathname === '/tasks/new' ? 'active' : ''}`}
              style={({ isActive }) => ({
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '8px 12px',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: 500,
                color: isActive && location.pathname === '/tasks/new' ? '#6F2BDC' : '#475569',
                background: isActive && location.pathname === '/tasks/new' ? '#F5EEFF' : 'transparent',
              })}
            >
              <PlusOutlined style={{ fontSize: '14px' }} />
              {!collapsed && <span>开始创作</span>}
            </NavLink>

            <NavLink
              to="/inspiration"
              className={({ isActive }) => `sidebar-nav-item ${isActive ? 'active' : ''}`}
              style={({ isActive }) => ({
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '8px 12px',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: 500,
                color: isActive ? '#6F2BDC' : '#475569',
                background: isActive ? '#F5EEFF' : 'transparent',
              })}
            >
              <Sparkles size={16} />
              {!collapsed && <span>灵感广场</span>}
            </NavLink>

            <NavLink
              to="/experts"
              className={({ isActive }) => `sidebar-nav-item ${isActive ? 'active' : ''}`}
              style={({ isActive }) => ({
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '8px 12px',
                borderRadius: '8px',
                fontSize: '13px',
                fontWeight: 500,
                color: isActive ? '#6F2BDC' : '#475569',
                background: isActive ? '#F5EEFF' : 'transparent',
              })}
            >
              <Award size={16} />
              {!collapsed && <span>创作资源</span>}
            </NavLink>
          </div>

          {!collapsed && (
            <>
              {/* 顶部任务列表折叠菜单 */}
              <div style={{ marginBottom: '16px' }}>
                <div
                  onClick={() => setTasksCollapsed(!tasksCollapsed)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '4px 8px',
                    cursor: 'pointer',
                    fontSize: '11px',
                    color: '#94a3b8',
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    userSelect: 'none',
                  }}
                >
                  <Space size={4}>
                    <span>任务</span>
                    <Badge count={filteredTasks.length} size="small" style={{ backgroundColor: '#F5EEFF', color: '#6F2BDC', boxShadow: 'none' }} />
                  </Space>
                  {tasksCollapsed ? <RightOutlined style={{ fontSize: '9px' }} /> : <DownOutlined style={{ fontSize: '9px' }} />}
                </div>

                {!tasksCollapsed && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '6px', paddingLeft: '4px' }}>
                    {filteredTasks.map(task => {
                      // 需求1：选中空间下面的任务和上面任务列表的状态不需要同步
                      // 仅当当前 URL 参数没有带有 from=space 时，上面任务列表才判断为选中状态
                      const isTopTaskActive = location.pathname === `/tasks/${task.id}` && new URLSearchParams(location.search).get('from') !== 'space'
                      // 独立控制顶部任务列表的 Hover 状态，不与空间下的任务同步
                      const isHovered = hoveredTopTaskId === task.id

                      return (
                        <NavLink
                          key={task.id}
                          to={`/tasks/${task.id}`}
                          onMouseEnter={() => setHoveredTopTaskId(task.id)}
                          onMouseLeave={() => setHoveredTopTaskId(null)}
                          className={() => `sidebar-nav-item ${isTopTaskActive ? 'active' : ''}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 10px',
                            borderRadius: '8px',
                            // 需求：上面任务列表只显示名字，选中与 Hover 维持紫色主题
                            background: isTopTaskActive ? '#F5EEFF' : isHovered ? 'rgba(111, 43, 220, 0.04)' : 'transparent',
                            border: isTopTaskActive ? '1px solid #E9D5FF' : '1px solid transparent',
                            boxShadow: isTopTaskActive ? '0 2px 8px rgba(111, 43, 220, 0.08)' : 'none',
                            transition: 'all 0.2s ease',
                          }}
                        >
                          {/* 仅显示任务名字 */}
                          <span style={{ fontSize: '13px', fontWeight: isTopTaskActive ? 600 : 500, color: isTopTaskActive ? '#6F2BDC' : '#1e293b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, marginRight: '8px' }}>
                            {task.title}
                          </span>
                          {/* 预留右侧操作区域，避免 hover 挂载菜单时任务标题重新排版。 */}
                          <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', width: '48px', height: '22px', flexShrink: 0 }}>
                            {/* 顶部任务列表与工作区任务保持运行状态同步，运行中时显示转圈。 */}
                            {task.status === 'running' && (
                              getStatusTag(task.status)
                            )}
                            {renderTaskActions(task, isHovered)}
                          </span>
                        </NavLink>
                      )
                    })}
                    {!filteredTasks.length && (
                      <div style={{ fontSize: '12px', color: '#94a3b8', padding: '8px', textAlign: 'center' }}>暂无任务</div>
                    )}
                  </div>
                )}
              </div>

              {/* 空间 (Workspaces) 折叠菜单 */}
              <div style={{ marginBottom: '16px' }}>
                <div
                  onClick={() => setWorkspacesCollapsed(!workspacesCollapsed)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '4px 8px',
                    cursor: 'pointer',
                    fontSize: '11px',
                    color: '#94a3b8',
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    userSelect: 'none',
                  }}
                >
                  <Space size={4}>
                    <span>空间</span>
                    <Badge count={workspaces.length} size="small" style={{ backgroundColor: '#F5EEFF', color: '#6F2BDC', boxShadow: 'none' }} />
                  </Space>
                  {workspacesCollapsed ? <RightOutlined style={{ fontSize: '9px' }} /> : <DownOutlined style={{ fontSize: '9px' }} />}
                </div>

                {!workspacesCollapsed && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px', paddingLeft: '4px' }}>
                    {tasksByWorkspace.map(({ workspace }) => {
                      const expanded = expandedWorkspaceIds[workspace.id] ?? false
                      const wsTasksList = tasks.filter(t => t.primaryWorkspaceId === workspace.id)
                      const isWorkspaceHovered = hoveredWorkspaceId === workspace.id

                      return (
                        <div
                          key={workspace.id}
                          style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}
                        >
                          {/* 需求2：hover 空间下面任务列表时，仅在 Hover 空间标题这一行时触发高亮 */}
                          <div
                            onClick={() => {
                              toggleWorkspace(workspace.id)
                            }}
                            onMouseEnter={() => setHoveredWorkspaceId(workspace.id)}
                            onMouseLeave={() => setHoveredWorkspaceId(null)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '6px 8px',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              // 需求3：使用淡紫色 Hover 效果
                              background: isWorkspaceHovered ? 'rgba(111, 43, 220, 0.06)' : 'transparent',
                              transition: 'all 0.2s ease',
                            }}
                          >
                            <Space size={8} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                              <FolderOutlined style={{ color: isWorkspaceHovered ? '#6F2BDC' : '#64748b' }} />
                              <span style={{ fontSize: '13px', fontWeight: 500, color: isWorkspaceHovered ? '#6F2BDC' : '#334155' }}>{workspace.name}</span>
                            </Space>

                            <Space size={2} onClick={e => e.stopPropagation()}>
                              {(isWorkspaceHovered || activeWorkspacePopoverId === workspace.id) && (
                                <CustomPopover
                                  content={
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '120px' }}>
                                      <Button
                                        type="text"
                                        size="small"
                                        icon={<FolderOpenOutlined />}
                                        style={{ textAlign: 'left', fontSize: '12px', justifyContent: 'flex-start' }}
                                        onClick={async (e) => {
                                          e.stopPropagation()
                                          setActiveWorkspacePopoverId(null)
                                          // 打开本地文件夹
                                          const clients = createStclawClients(rendererApi)
                                          const res = await clients.workspace.openFolder(workspace.id)
                                          if (!res.ok) {
                                            Modal.error({
                                              title: '无法打开文件夹',
                                              content: res.error.message || '文件夹可能已被删除或移动。',
                                              okText: '好的'
                                            })
                                          }
                                        }}
                                      >
                                        打开文件夹
                                      </Button>
                                      <Button
                                        type="text"
                                        size="small"
                                        danger
                                        icon={<DeleteOutlined />}
                                        style={{ textAlign: 'left', fontSize: '12px', justifyContent: 'flex-start' }}
                                        onClick={async (e) => {
                                          e.stopPropagation()
                                          setActiveWorkspacePopoverId(null)
                                          Modal.confirm({
                                            title: '移除工作空间',
                                            content: `确定要从列表中移除空间 "${workspace.name}" 吗？`,
                                            okText: '确认',
                                            cancelText: '取消',
                                            onOk: async () => {
                                              const clients = createStclawClients(rendererApi)
                                              await clients.workspace.remove(workspace.id)
                                              const refreshed = await clients.workspace.list()
                                              if (refreshed.ok) {
                                                useAppStore.setState({ workspaces: refreshed.data })
                                              }
                                            }
                                          })
                                        }}
                                      >
                                        从列表中移除
                                      </Button>
                                    </div>
                                  }
                                  trigger="click"
                                  placement="bottomRight"
                                  open={activeWorkspacePopoverId === workspace.id}
                                  onOpenChange={(open: boolean) => setActiveWorkspacePopoverId(open ? workspace.id : null)}
                                >
                                  <Button
                                    type="text"
                                    size="small"
                                    icon={<MoreHorizontal size={14} />}
                                    style={{ width: '20px', height: '20px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                                  />
                                </CustomPopover>
                              )}
                              <Button
                                type="text"
                                size="small"
                                icon={expanded ? <DownOutlined style={{ fontSize: '10px' }} /> : <RightOutlined style={{ fontSize: '10px' }} />}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  toggleWorkspace(workspace.id)
                                }}
                                style={{ width: '20px', height: '20px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                              />
                            </Space>
                          </div>

                          {expanded && (
                            <div style={{
                              marginLeft: '14px',
                              paddingLeft: '10px',
                              borderLeft: '1px dashed #cbd5e1',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '2px',
                            }}>
                              {wsTasksList.map(task => {
                                // 需求1：选中空间下面的任务通过 ?from=space 区分激活状态，不与上面任务列表联动
                                const isSpaceTaskActive = location.pathname === `/tasks/${task.id}` && new URLSearchParams(location.search).get('from') === 'space'
                                // 独立控制空间任务列表的 Hover 状态，不与顶部任务同步
                                const isTaskHovered = hoveredSpaceTaskId === task.id

                                return (
                                  <NavLink
                                    key={task.id}
                                    to={`/tasks/${task.id}?from=space`}
                                    onMouseEnter={() => setHoveredSpaceTaskId(task.id)}
                                    onMouseLeave={() => setHoveredSpaceTaskId(null)}
                                    className={() => `workspace-task-link ${isSpaceTaskActive ? 'is-active' : ''}`}
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      padding: '4px 8px',
                                      borderRadius: '4px',
                                      fontSize: '12px',
                                      // 需求3：选中态使用主题紫色 `#6F2BDC` 和浅紫色背景 `#F5EEFF`
                                      color: isSpaceTaskActive ? '#6F2BDC' : isTaskHovered ? '#6F2BDC' : '#64748b',
                                      background: isSpaceTaskActive ? '#F5EEFF' : isTaskHovered ? 'rgba(111, 43, 220, 0.06)' : 'transparent',
                                      fontWeight: isSpaceTaskActive ? 600 : 500,
                                      transition: 'all 0.2s ease',
                                    }}
                                  >
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, marginRight: '8px' }}>
                                      {task.title}
                                    </span>
                                    {/* 采用固定宽高的右侧容器包裹，放置 Tag 与删除图标，防止 hover 时组件宽度变化引起二次 trigger 抖动 */}
                                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexShrink: 0, minWidth: '48px', height: '20px' }}>
                                      {isTaskHovered ? (
                                        <DeleteOutlined
                                          style={{
                                            color: '#ef4444',
                                            cursor: 'pointer',
                                            fontSize: '13px',
                                            padding: '2px 4px',
                                          }}
                                          onClick={(e) => {
                                            e.preventDefault()
                                            e.stopPropagation()
                                            handleDeleteTask(task)
                                          }}
                                        />
                                      ) : (
                                        getStatusTag(task.status)
                                      )}
                                    </div>
                                  </NavLink>
                                )
                              })}
                              {!wsTasksList.length && (
                                <div style={{ fontSize: '11px', color: '#94a3b8', padding: '4px 8px' }}>无任务</div>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* 侧边栏底部设置与个人信息入口 */}
        <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: '12px', marginTop: 'auto' }}>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: collapsed ? 'center' : 'space-between',
            padding: '4px 0'
          }}>
            <Dropdown menu={userMenuItems} trigger={['click']} placement="topRight">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: collapsed ? 'center' : 'flex-start',
                  gap: collapsed ? 0 : '10px',
                  cursor: 'pointer',
                  overflow: 'hidden',
                  width: '100%',
                  padding: collapsed ? '6px 0' : '6px 8px',
                  borderRadius: '8px',
                  transition: 'background 0.2s',
                }}
              >
                {/* 底部设置 Avatar 使用主题紫色，配置 flexShrink: 0 防止侧边栏收起时被弹性压缩变形 */}
                <Avatar
                  size={32}
                  icon={<SettingOutlined />}
                  style={{
                    flexShrink: 0,
                    backgroundColor: '#6F2BDC',
                    color: '#ffffff',
                  }}
                />
                {!collapsed && (
                  <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, flex: 1 }}>
                    <span style={{ fontSize: '13px', fontWeight: 600, color: '#334155', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      设置
                    </span>
                  </div>
                )}
              </div>
            </Dropdown>
          </div>
        </div>
      </div>

      {/* 全局搜索弹窗 */}
      <Modal
        open={showSearchModal}
        onCancel={() => setShowSearchModal(false)}
        footer={null}
        title="Search tasks"
        width={560}
        centered
        styles={{ body: { padding: '8px 0' } }}
      >
        <div style={{ padding: '0 16px 12px 16px' }}>
          <Input
            autoFocus
            size="large"
            placeholder="输入任务标题、工作空间或状态搜索..."
            prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
            value={search}
            onChange={event => setSidebarSearch(event.target.value)}
            style={{ borderRadius: '8px' }}
          />
        </div>
        <div style={{ maxHeight: '360px', overflowY: 'auto', padding: '0 16px' }}>
          {filteredTasks.map(task => (
            <div
              key={task.id}
              onClick={() => {
                navigate(`/tasks/${task.id}`)
                setShowSearchModal(false)
              }}
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                cursor: 'pointer',
                marginBottom: '6px',
                border: '1px solid #f1f5f9',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                transition: 'background 0.2s',
              }}
              className="search-result-item"
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: '13px', color: '#1e293b' }}>{task.title}</strong>
                {getStatusTag(task.status)}
              </div>
              <div style={{ display: 'flex', gap: '8px', fontSize: '11px', color: '#94a3b8' }}>
                <span>{task.primaryWorkspaceName ?? 'No Workspace'}</span>
                <span>·</span>
                <span>{task.mode}</span>
                <span>·</span>
                <span>{task.unreadEventCount} unread</span>
              </div>
            </div>
          ))}
          {!filteredTasks.length && (
            <div style={{ padding: '24px 0', textAlign: 'center', color: '#94a3b8', fontSize: '13px' }}>
              未找到匹配的任务
            </div>
          )}
        </div>
      </Modal>

      {/* 系统设置 Modal */}
      <Modal
        open={showSettingsModal}
        onCancel={() => setShowSettingsModal(false)}
        footer={null}
        width={820}
        centered
        styles={{ body: { padding: 0 } }}
      >
        <div style={{ display: 'flex', height: '560px', borderRadius: '12px', overflow: 'hidden' }}>
          {/* 左侧菜单 */}
          <div style={{
            width: '200px',
            background: '#f8fafc',
            borderRight: '1px solid #f1f5f9',
            padding: '24px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px'
          }}>
            <div style={{ fontSize: '12px', fontWeight: 600, color: '#94a3b8', padding: '0 12px 12px 12px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>设置选项</div>
            {[
              { key: 'account', label: '账户管理', icon: <UserOutlined /> },
              { key: 'system', label: '系统设置', icon: <SettingOutlined /> },
              { key: 'models', label: '模型', icon: <DatabaseOutlined /> },
              { key: 'assistant', label: '助理设置', icon: <SlidersOutlined /> },
              { key: 'security', label: '安全中心', icon: <ShieldAlert size={15} /> },
            ].map(item => {
              const active = activeSettingsTab === item.key
              return (
                <div
                  key={item.key}
                  onClick={() => setActiveSettingsTab(item.key)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '10px',
                    padding: '10px 14px',
                    borderRadius: '8px',
                    fontSize: '13px',
                    fontWeight: active ? 600 : 500,
                    color: active ? '#6F2BDC' : '#64748b',
                    background: active ? '#F5EEFF' : 'transparent',
                    cursor: 'pointer',
                    transition: 'all 0.2s',
                  }}
                >
                  {item.icon}
                  <span>{item.label}</span>
                </div>
              )
            })}
          </div>

          {/* 右侧面板 */}
          <div style={{ flex: 1, padding: '32px', display: 'flex', flexDirection: 'column', overflowY: 'auto', background: '#ffffff' }}>
            {activeSettingsTab === 'account' && (
              <div>
                <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a', marginBottom: '24px' }}>账户管理</h2>
                <Card style={{ borderRadius: '12px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                    <Avatar size={64} icon={<UserOutlined />} style={{ backgroundColor: '#6F2BDC' }} />
                    <div>
                      <div style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a' }}>本地用户</div>
                      <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '4px' }}>本地工作台运行状态：正常</div>
                    </div>
                  </div>
                </Card>
              </div>
            )}

            {activeSettingsTab === 'system' && settings && (
              <div>
                <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a', marginBottom: '24px' }}>系统设置</h2>
                <Form layout="vertical" initialValues={settings}>
                  {/* 允许联网搜索与外部访问统一开关 */}
                  <Form.Item label="允许联网搜索" style={{ marginBottom: settings.webSearchEnabled ? '12px' : '20px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '13px', color: '#64748b' }}>当执行复杂研究任务时，允许 Agent 使用 Tavily AI 检索时效信息</span>
                      <Switch
                        checked={settings.webSearchEnabled}
                        onChange={checked => updateSettings({ networkEnabled: checked, webSearchEnabled: checked })}
                      />
                    </div>
                  </Form.Item>

                  {settings.webSearchEnabled && (
                    <div style={{ background: '#f8fafc', padding: '12px 14px', borderRadius: 8, border: '1px solid #e2e8f0', marginBottom: '20px' }}>
                      <Form.Item label="Tavily API Key" style={{ marginBottom: 0 }}>
                        <Input.Password
                          placeholder="tvly-xxxxxxxxxxxxxxxxxxxx"
                          value={settings.tavilyApiKey ?? ''}
                          onChange={e => updateSettings({ tavilyApiKey: e.target.value.trim() || undefined })}
                          style={{ borderRadius: 6, marginBottom: 6 }}
                        />
                        <div style={{ fontSize: '12px', color: '#64748b', lineHeight: '1.6' }}>
                          Tavily AI 专为 AI Agent 研发，每月提供 1,000 次免费调用（无需信用卡）。可前往{' '}
                          <a href="https://tavily.com" target="_blank" rel="noreferrer" style={{ color: '#2563eb' }}>
                            tavily.com
                          </a>{' '}
                          注册并复制 API Key。若未配置，Agent 发起联网搜索时将提醒添加。
                        </div>
                      </Form.Item>
                    </div>
                  )}

                  <Form.Item label="最大并发运行任务数" style={{ marginBottom: '20px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '13px', color: '#64748b' }}>限制后台同时执行的 Agent 任务的最大数量（1-4）</span>
                      <Input
                        type="number"
                        min={1}
                        max={4}
                        value={settings.maxConcurrentRuns}
                        onChange={e => updateSettings({ maxConcurrentRuns: parseInt(e.target.value) || 2 })}
                        style={{ width: '120px', borderRadius: '6px' }}
                      />
                    </div>
                  </Form.Item>

                  <Form.Item label="默认工作区" style={{ marginBottom: '10px' }}>
                    <span style={{ fontSize: '13px', color: '#64748b', display: 'block', marginBottom: '8px' }}>
                      新创建任务时，默认绑定的本地文件夹项目
                    </span>
                    <select
                      value={settings.defaultWorkspaceId ?? ''}
                      onChange={e => updateSettings({ defaultWorkspaceId: e.target.value || undefined })}
                      style={{ width: '100%', height: '36px', borderRadius: '8px', border: '1px solid #e2e8f0', padding: '0 8px' }}
                    >
                      <option value="">无 (None)</option>
                      {workspaces.map(workspace => (
                        <option key={workspace.id} value={workspace.id}>
                          {workspace.name}
                        </option>
                      ))}
                    </select>
                  </Form.Item>
                </Form>
              </div>
            )}

            {activeSettingsTab === 'models' && (
              <div>
                <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a', marginBottom: '6px' }}>自定义模型</h2>
                <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '20px' }}>
                  本地配置文件保存路径：<code>%USERPROFILE%\.stclaw\models.json</code>
                </div>

                <div style={{ marginBottom: '24px' }}>
                  <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '12px' }}>已保存模型列表：</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {customModels.map(model => (
                      <div
                        key={model.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '10px 14px',
                          borderRadius: '8px',
                          background: '#f8fafc',
                          border: '1px solid #e2e8f0',
                        }}
                      >
                        <div>
                          <strong style={{ fontSize: '13px', color: '#0f172a' }}>{model.name}</strong>
                          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                            Base Model: {model.modelName} · Endpoint: {model.baseUrl}
                          </div>
                        </div>
                        <Button
                          danger
                          type="text"
                          size="small"
                          icon={<DeleteOutlined />}
                          onClick={() => handleDeleteCustomModel(model.id)}
                        />
                      </div>
                    ))}
                    {!customModels.length && (
                      <div style={{ fontSize: '12px', color: '#94a3b8', textAlign: 'center', padding: '16px' }}>
                        暂无自定义模型
                      </div>
                    )}
                  </div>
                </div>

                <Divider />

                <div>
                  <div style={{ fontSize: '14px', fontWeight: 600, color: '#334155', marginBottom: '16px' }}>添加本地模型：</div>
                  <Space direction="vertical" size={12} style={{ width: '100%' }}>
                    <div>
                      <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>模型名称：</span>
                      <Input
                        placeholder="例如: local-llama3"
                        value={newModelName}
                        onChange={e => setNewModelName(e.target.value)}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>模型型号：</span>
                      <Input
                        placeholder="例如: gpt-4o-mini、deepseek-chat、qwen2.5-coder"
                        value={newModelBase}
                        onChange={e => setNewModelBase(e.target.value)}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>接口地址 (Endpoint)：</span>
                      <Input
                        placeholder="例如: http://localhost:11434/v1"
                        value={newModelEndpoint}
                        onChange={e => setNewModelEndpoint(e.target.value)}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>API 模式：</span>
                      <select
                        value={newModelApiMode}
                        onChange={e => setNewModelApiMode(e.target.value as ModelApiMode)}
                        style={{ width: '100%', height: '36px', borderRadius: '8px', border: '1px solid #e2e8f0', padding: '0 8px' }}
                      >
                        <option value="auto">自动</option>
                        <option value="responses">Responses API</option>
                        <option value="chat_completions">Compatible Chat API</option>
                      </select>
                    </div>
                    <div>
                      <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>API Key (可选)：</span>
                      <Input.Password
                        placeholder="填入您的 API Token"
                        value={newModelKey}
                        onChange={e => setNewModelKey(e.target.value)}
                      />
                    </div>
                    <Button type="primary" onClick={handleAddCustomModel} style={{ background: '#6F2BDC', fontWeight: 600, marginTop: '8px' }}>
                      保存自定义模型
                    </Button>
                  </Space>
                </div>
              </div>
            )}

            {activeSettingsTab === 'assistant' && (
              <div>
                <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a', marginBottom: '24px' }}>助理集成设置 (全局)</h2>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  <Card title="微信助理全局默认配置" style={{ borderRadius: '10px', border: '1px solid #f1f5f9' }} styles={{ body: { padding: '16px' } }}>
                    <Space direction="vertical" size={12} style={{ width: '100%' }}>
                      <div>
                        <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>Webhook 地址：</span>
                        <Input
                          placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxx"
                          value={wechatWebhook}
                          onChange={e => setWechatWebhook(e.target.value)}
                        />
                      </div>
                      <div>
                        <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>签名密钥 (Secret)：</span>
                        <Input.Password
                          placeholder="请输入微信签名密钥"
                          value={wechatSecret}
                          onChange={e => setWechatSecret(e.target.value)}
                        />
                      </div>
                    </Space>
                  </Card>

                  <Card title="钉钉助理全局默认配置" style={{ borderRadius: '10px', border: '1px solid #f1f5f9' }} styles={{ body: { padding: '16px' } }}>
                    <Space direction="vertical" size={12} style={{ width: '100%' }}>
                      <div>
                        <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>Webhook 地址：</span>
                        <Input
                          placeholder="https://oapi.dingtalk.com/robot/send?access_token=xxx"
                          value={dingtalkWebhook}
                          onChange={e => setDingtalkWebhook(e.target.value)}
                        />
                      </div>
                      <div>
                        <span style={{ fontSize: '12px', color: '#64748b', display: 'block', marginBottom: '4px' }}>安全设置密钥：</span>
                        <Input.Password
                          placeholder="请输入钉钉签名密钥"
                          value={dingtalkSecret}
                          onChange={e => setDingtalkSecret(e.target.value)}
                        />
                      </div>
                    </Space>
                  </Card>

                  <Button type="primary" onClick={handleSaveAssistantConfig} style={{ background: '#6F2BDC', fontWeight: 600, width: 'fit-content' }}>
                    保存全局参数
                  </Button>
                </div>
              </div>
            )}

            {activeSettingsTab === 'security' && settings && (
              <div>
                <h2 style={{ fontSize: '18px', fontWeight: 700, color: '#0f172a', marginBottom: '24px' }}>安全中心</h2>
                <Card style={{ borderRadius: '12px', border: '1px solid #f1f5f9' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <strong style={{ fontSize: '14px', color: '#0f172a', display: 'block' }}>开启沙箱安全机制</strong>
                      <span style={{ fontSize: '12px', color: '#64748b', marginTop: '2px', display: 'block' }}>
                        启用时将隔离运行不安全的脚本和命令，需要人工审查和二次确认。
                      </span>
                    </div>
                    <Switch
                      checked={settings.sandboxEnabled ?? true}
                      onChange={checked => updateSettings({ sandboxEnabled: checked })}
                    />
                  </div>
                </Card>
              </div>
            )}
          </div>
        </div>
      </Modal>
    </Sider>
  )
}
