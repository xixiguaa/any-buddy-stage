import { createContext, useContext, type ReactNode } from 'react'
import type { AnybuddyClients } from './clients.js'

// 创建 Anybuddy API 客户端 Context
export const AnybuddyApiContext = createContext<AnybuddyClients | null>(null)

/**
 * Anybuddy API 上下文提供者组件
 */
export function AnybuddyApiProvider({
  clients,
  children,
}: {
  clients: AnybuddyClients
  children: ReactNode
}) {
  return <AnybuddyApiContext.Provider value={clients}>{children}</AnybuddyApiContext.Provider>
}

/**
 * 获取 Anybuddy API 客户端实例 Hook
 */
export function useAnybuddyClients() {
  const value = useContext(AnybuddyApiContext)
  if (!value) {
    throw new Error('AnybuddyApiProvider is missing')
  }
  return value
}

// 兼容性导出别名
export const CulclawApiContext = AnybuddyApiContext
export const CulclawApiProvider = AnybuddyApiProvider
export const useCulclawClients = useAnybuddyClients

