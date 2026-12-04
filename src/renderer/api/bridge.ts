import type { AnybuddyApi } from '../../shared/ipc.js'

// 统一维护预加载层注入的 API，优先使用 anybuddyApi / anybuddy，兼容旧版 culclawApi / culclaw 名称。
export const rendererApi: AnybuddyApi =
  window.anybuddyApi ??
  window.anybuddy ??
  window.culclawApi ??
  window.culclaw ??
  (() => {
    throw new Error('Electron preload API is unavailable. Make sure the preload script is loaded.')
  })()

