import type { StclawApi } from '../../shared/ipc.js'

// 统一维护预加载层注入的 API，优先使用 stclawApi，兼容旧版 culclawApi / anybuddyApi 名称。
export const rendererApi: StclawApi =
  window.stclawApi ??
  window.stclaw ??
  window.culclawApi ??
  window.culclaw ??
  window.anybuddyApi ??
  window.anybuddy ??
  (() => {
    throw new Error('Electron preload API is unavailable. Make sure the preload script is loaded.')
  })()

