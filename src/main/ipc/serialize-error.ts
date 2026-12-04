import type { IpcError } from '../../shared/types.js'
import { formatUserFriendlyError } from '../runtime/user-friendly-error.js'

/** 将主进程异常序列化为对用户友好的 IPC 错误对象 */
export function toIpcError(error: unknown): IpcError {
  return {
    code: 'INTERNAL_ERROR',
    message: formatUserFriendlyError(error, '操作失败，请稍后重试。'),
  }
}

