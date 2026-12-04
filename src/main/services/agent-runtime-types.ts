import type {
  AgentRun,
  AppSettings,
  ClarificationAnswer,
  ModelApiMode,
  ModelConfig,
  Task,
  TaskWorkspaceContext,
  UserClarificationPayload,
} from '../../shared/types.js'
import type { ZodTypeAny } from 'zod'

/** 用户澄清弹窗的阻塞等待返回结果 */
export type UserClarificationResult = {
  decision: 'approved' | 'rejected' | 'edited'
  answers?: ClarificationAnswer[]
  skipped?: boolean
}

export type RuntimeContext = {
  task: Task
  run: AgentRun
  model: ModelConfig | null
  settings: AppSettings
  taskExperts?: string[]
}

// 项目拓展工具名称联合类型（包含搜索、单网页抓取与模糊问题反问）
export type AgentToolName = 'web_search' | 'read_web_page' | 'ask_user_question'

export type AgentToolCall = {
  name: AgentToolName
  arguments: Record<string, unknown>
}

export type ToolExecutionResult = {
  summary: string
  data: Record<string, unknown>
}

export type ToolExecutionContext = RuntimeContext & {
  /** 当前运行的中断信号，用于任务取消时立刻唤醒并中止等待 */
  signal?: AbortSignal
  /** 发起用户补充信息请求并挂起等待前端确认回传 */
  requestUserClarification?: (payload: UserClarificationPayload) => Promise<UserClarificationResult>
}

export type AllowedShellCommand = {
  command: string
  executable: string
  args: string[]
}

export type ToolDefinition = {
  name: AgentToolName
  description: string
  connectorId?: string
  inputSchema?: ZodTypeAny
  requiresApproval: boolean
  execute(context: ToolExecutionContext, args: Record<string, unknown>): Promise<ToolExecutionResult>
}

export type TaskContextSnapshot = {
  task: Task
  workspaces: TaskWorkspaceContext[]
  messageCount: number
  approvalCount: number
}

export type ResolvedModelConfig = {
  model: ModelConfig
  baseUrl: string
  modelName: string
  apiMode: ModelApiMode
  apiKey: string | null
}

export type ModelMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  id?: string
}

export class ModelApiModeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelApiModeMismatchError';
  }
}

// 工具执行如果触发敏感操作恢复点，需要立刻中断当前 agent 轮次，等待确认后再恢复。
export class AgentApprovalPendingError extends Error {
  constructor(
    public readonly toolName: string,
    public readonly result: ToolExecutionResult,
  ) {
    super(`Tool paused for confirmation: ${toolName}`);
    this.name = 'AgentApprovalPendingError';
  }
}

