import { createContext, useContext, type ReactNode } from 'react'
import type { StclawClients } from './clients.js'

// 创建 STclaw API 客户端 Context
const StclawApiContext = createContext<StclawClients | null>(null)

/**
 * STclaw API 上下文提供者组件
 */
export function StclawApiProvider({
  clients,
  children,
}: {
  clients: StclawClients
  children: ReactNode
}) {
  return <StclawApiContext.Provider value={clients}>{children}</StclawApiContext.Provider>
}

/**
 * 获取 STclaw API 客户端实例 Hook
 */
export function useStclawClients() {
  const value = useContext(StclawApiContext)
  if (!value) {
    throw new Error('StclawApiProvider is missing')
  }
  return value
}

// 兼容性导出别名
export const CulclawApiContext = StclawApiContext
export const CulclawApiProvider = StclawApiProvider
export const useCulclawClients = useStclawClients

export const AnybuddyApiContext = StclawApiContext
export const AnybuddyApiProvider = StclawApiProvider
export const useAnybuddyClients = useStclawClients

