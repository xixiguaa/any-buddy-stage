import type { AgentRun, Message, Task, TaskSummary } from '../../shared/types.js'

/** 按原始事件时间构建稳定消息时间线，同一毫秒使用 ID 保证顺序确定。 */
export function sortTimelineMessages(messages: Message[]): Message[] {
  return [...messages].sort((left, right) => (
    left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)
  ))
}

/**
 * 从主进程返回的 Task 更新任务摘要，避免任意历史 Run 覆盖当前任务状态。
 */
export function mergeTaskSummary(tasks: TaskSummary[], task: Task): TaskSummary[] {
  const idx = tasks.findIndex(item => item.id === task.id)
  if (idx === -1) return tasks
  const old = tasks[idx]
  return [
    ...tasks.slice(0, idx),
    {
      ...old,
      title: task.title,
      mode: task.mode,
      status: task.status,
      unreadEventCount: task.unreadEventCount,
      primaryWorkspaceId: task.primaryWorkspaceId,
      expertIds: task.expertIds,
      updatedAt: task.updatedAt,
    },
    ...tasks.slice(idx + 1),
  ]
}

export type StreamingEntry = {
  id: string
  runId: string
  taskId: string
  content: string
  /** 模型流式思考内容 */
  thinking?: string
  /** 当前思考流状态：thinking 思考中 / done 已思考完成 */
  thinkingStatus?: 'thinking' | 'done'
  createdAt: string
}

/**
 * 流式内容只允许在所属任务详情页渲染，防止切换任务后暂态消息串屏。
 */
export function getStreamingEntriesForTask(
  streamingContentByMessageId: Record<string, string>,
  streamingMessageIdsByRun: Record<string, string[]>,
  agentRuns: AgentRun[],
  taskId?: string,
  streamingCreatedAtByMessageId: Record<string, string> = {},
  streamingThinkingByMessageId: Record<string, string> = {},
  streamingThinkingStatusByMessageId: Record<string, 'thinking' | 'done'> = {},
): StreamingEntry[] {
  if (!taskId) {
    return []
  }

  const runsById = new Map(
    agentRuns
      .filter(run => run.taskId === taskId)
      .map(run => [run.id, run]),
  )
  const entries: StreamingEntry[] = []
  for (const [runId, run] of runsById) {
    for (const id of streamingMessageIdsByRun[runId] ?? []) {
      const content = streamingContentByMessageId[id]
      const thinking = streamingThinkingByMessageId[id]
      const thinkingStatus = streamingThinkingStatusByMessageId[id]
      if (content !== undefined || thinking !== undefined) {
        entries.push({
          id,
          runId,
          taskId,
          content: content ?? '',
          ...(thinking !== undefined ? { thinking } : {}),
          ...(thinkingStatus !== undefined ? { thinkingStatus } : {}),
          createdAt: streamingCreatedAtByMessageId[id] ?? run?.createdAt ?? '',
        })
      }
    }
  }
  return entries
}
