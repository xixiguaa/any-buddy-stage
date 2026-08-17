import React from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import App from './App.js'
import { createStclawClients } from './api/clients.js'
import { rendererApi } from './api/bridge.js'
import { StclawApiProvider } from './api/context.js'
import { useAppStore } from './stores/app-store.js'
import './styles/app.scss'

// 创建 STclaw 客户端实例
const clients = createStclawClients(rendererApi)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <StclawApiProvider clients={clients}>
      <HashRouter>
        <App />
      </HashRouter>
    </StclawApiProvider>
  </React.StrictMode>,
)

useAppStore.getState().bootstrap().catch(error => {
  console.error('Bootstrap failed', error)
})
