import { Navigate, Route, Routes } from 'react-router-dom'
import { ConfigProvider, App as AntdApp } from 'antd'
import AppShell from './layout/AppShell.js'
import NewTaskPage from './pages/new-task/index.js'
import TaskDetailPage from './pages/task-detail/index.js'
import ExpertsPage from './pages/experts/index.js'
import SettingsPage from './pages/settings/index.js'
import InspirationPage from './pages/inspiration/index.js'

export default function App() {
  return (
    <ConfigProvider
      /* 全局 Modal 居中配置 */
      modal={{
        centered: true,
      }}
      theme={{
        token: {
          /* 全局主色：#565AFD */
          colorPrimary: '#565AFD',
          borderRadius: 10,
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans SC", sans-serif',
          colorLink: '#565AFD',
          colorLinkHover: '#4549E0',
          colorBgLayout: '#f8fafc',
        },
        components: {
          Button: {
            borderRadius: 8,
            colorPrimary: '#565AFD',
            colorPrimaryHover: '#4549E0',
            colorPrimaryActive: '#3E42D6',
            controlHeight: 36,
          },
          Select: {
            borderRadius: 8,
            controlHeight: 36,
          },
          Input: {
            borderRadius: 8,
            controlHeight: 36,
          },
          Tabs: {
            colorPrimary: '#565AFD',
            colorPrimaryHover: '#4549E0',
            colorPrimaryActive: '#3E42D6',
          },
          Card: {
            borderRadiusLG: 12,
          },
          Menu: {
            itemBorderRadius: 8,
            /* 菜单选中态浅色背景与主色字 */
            itemSelectedBg: '#EEF0FF',
            itemSelectedColor: '#565AFD',
          },
          Modal: {
            /* 弹窗中的主色按钮统一主题色 */
            colorPrimary: '#565AFD',
            colorPrimaryHover: '#4549E0',
            colorPrimaryActive: '#3E42D6',
          },
        },
      }}
    >
      <AntdApp>
        <AppShell>
          <Routes>
            <Route path="/" element={<Navigate to="/tasks/new" replace />} />
            <Route path="/tasks/new" element={<NewTaskPage />} />
            <Route path="/tasks/:taskId" element={<TaskDetailPage />} />
            <Route path="/inspiration" element={<InspirationPage />} />
            <Route path="/experts" element={<ExpertsPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/tasks/new" replace />} />
          </Routes>
        </AppShell>
      </AntdApp>
    </ConfigProvider>
  )
}


