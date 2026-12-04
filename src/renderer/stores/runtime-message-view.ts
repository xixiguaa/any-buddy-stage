import type { AgentEvent, Message } from '../../shared/types.js';

type StreamingEventSnapshot = {
  eventId: string
  taskId: string
  runId: string
  content: string
  metadata?: Record<string, unknown>
  createdAt: string
};

export type RuntimeEventCard = {
  id: string
  taskId: string
  runId: string
  toolName?: string
  title: string
  description: string
  tone: 'neutral' | 'info' | 'warning' | 'success' | 'error'
  detail?: string
  status?: 'running' | 'completed' | 'failed' | 'waiting_approval'
  createdAt: string
  eventType: AgentEvent['type']
};

function stringifyPayload(value: unknown) {
  if (typeof value === 'string') {
    return value;
  }
  if (value === null || value === undefined) {
    return '';
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function readToolName(payload: Record<string, unknown>) {
  const toolName = payload.toolName;
  if (typeof toolName === 'string' && toolName.trim()) {
    return toolName;
  }

  const originalArgs = payload.originalArgs;
  if (originalArgs && typeof originalArgs === 'object') {
    const nestedToolName = (originalArgs as Record<string, unknown>).toolName;
    if (typeof nestedToolName === 'string' && nestedToolName.trim()) {
      return nestedToolName;
    }
  }

  return 'unknown';
}

function describeRunStatus(payload: Record<string, unknown>) {
  const currentNode = String(payload.currentNode ?? 'idle');
  switch (currentNode) {
    case 'loading_skills': {
      const requested = Array.isArray(payload.requestedSkillIds) ? payload.requestedSkillIds.length : 0;
      return requested > 0 ? `正在加载 ${requested} 个技能` : '没有配置技能，跳过技能加载';
    }
    case 'skill_loaded':
      return `技能已加载: ${String(payload.skillId ?? 'unknown')}`;
    case 'skill_missing':
      return `技能未找到: ${String(payload.skillId ?? 'unknown')}`;
    case 'skills_ready':
      return `技能准备完成: ${String(payload.resolvedCount ?? 0)}/${String(payload.requestedCount ?? 0)}`;
    default:
      return `${String(payload.status ?? 'unknown')} · ${currentNode}`;
  }
}

/** 只有带有可展示内容的最终消息才能替换对应的流式文本。 */
export function isPersistedFinalAssistantMessage(message: Message, runId?: string) {
  return (
    message.role === 'assistant' &&
    message.runId === runId &&
    message.content.trim().length > 0 &&
    message.metadata?.final === true &&
    !message.metadata?.synthetic &&
    message.metadata?.source !== 'runtime_tool_progress'
  )
}

export function buildVisibleMessages(baseMessages: Message[], events: AgentEvent[]): Message[] {
  const visibleMessages = [...baseMessages]

  // 1. 将所有的事件（包括工具调用、结果、中断等待）作为 synthetic message 混入进来。
  // 注意：流式中的 agent_message 事件不进 visibleMessages（它的最新内容由 streamingContentByMessageId 提供），
  // 这样 messages 数组在流式阶段引用保持稳定，避免整页重新渲染。
  for (const event of events) {
    if (event.type === 'agent_message' && event.payload?.streaming === true) {
      continue;
    }
    const summary = summarizeRuntimeEvent(event);
    if (summary) {
      // 避免重复混入
      const alreadyHas = visibleMessages.some(m => m.id === `event-${event.id}`);
      if (!alreadyHas) {
        visibleMessages.push(summary);
      }
    }
  }

  // 2. 去重与流式状态管理
  const persistedAssistantMessages = baseMessages.filter(m => m.role === 'assistant');
  const persistedFinalAssistantMessages = persistedAssistantMessages.filter(
    message => isPersistedFinalAssistantMessage(message, message.runId)
  );
  const persistedRunsWithFinalAssistant = new Set(persistedFinalAssistantMessages.map(m => m.runId));

  // 找出每个 runId 下的最新一个 agent_message 事件 ID
  const latestAgentMessageEventIdByRun = new Map<string, string>();
  const agentMessageEvents = events.filter(e => e.type === 'agent_message');
  for (const event of agentMessageEvents) {
    latestAgentMessageEventIdByRun.set(event.runId, event.id);
  }

  return visibleMessages
      .filter(message => {
        if (message.metadata?.synthetic && message.role === 'assistant') {
          const runId = message.runId ?? '';
          // 最终消息落库后，所有对应流式镜像都由持久化消息接管。
          if (persistedRunsWithFinalAssistant.has(runId)) {
            return false;
          }
          // 活动运行只保留最新流式段，旧段已经被同一消息的后续快照替代。
          const latestEventId = latestAgentMessageEventIdByRun.get(runId);
          if (latestEventId && message.id !== `event-${latestEventId}`) {
            return false;
          }
        }
        return true;
      })
    .map(message => {
      // 动态更新流式输出状态：只有当该 run 没有持久化消息，且此消息是该 run 下的最新的一个 agent_message 时，才标记为 streaming
      if (message.metadata?.synthetic && message.role === 'assistant') {
        const isRunActive = !persistedRunsWithFinalAssistant.has(message.runId ?? '');
        const latestEventId = latestAgentMessageEventIdByRun.get(message.runId ?? '');
        const isLatest = latestEventId && message.id === `event-${latestEventId}`;
        
        return {
          ...message,
          metadata: {
            ...message.metadata,
            streaming: Boolean(isRunActive && isLatest),
          }
        };
      }
      return message;
    })
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** 移除助手消息中残留的 <think> 思维链，确保 UI 卡片展示文本干净 */
function stripThinkingContent(content: string): string {
  return content
    .replace(/<think\b[^>]*>[\s\S]*?<\/think\s*>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .trim();
}

export function summarizeRuntimeEvent(event: AgentEvent): Message | null {
  const createdAt = event.createdAt;

  switch (event.type) {
    case 'agent_message': {
      const role = typeof event.payload.role === 'string' ? event.payload.role : 'assistant';
      const rawContent = typeof event.payload.content === 'string' ? event.payload.content : '';
      const content = role === 'assistant' ? stripThinkingContent(rawContent) : rawContent;
      const thinking = typeof event.payload.thinking === 'string' ? event.payload.thinking : '';
      if (!content.trim() && !thinking.trim()) {
        return null;
      }
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: role as Message['role'],
        content,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          ...event.payload,
        },
        createdAt,
      };
    }
    case 'tool_called': {
      const toolName = String(event.payload.toolName ?? 'unknown');
      // 跳过内部 task 调度的工具事件（已有 subagent_started / subagent_completed 专门高级卡片）以及 unknown 事件
      if (toolName === 'task' || toolName.endsWith('task') || toolName === 'unknown') {
        return null;
      }
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'tool',
        content: `调用工具: ${toolName}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          payload: event.payload,
          runtimeScope: typeof event.payload.runtimeScope === 'string'
            ? event.payload.runtimeScope
            : 'internal',
        },
        createdAt,
      };
    }
    case 'tool_result': {
      const toolName = String(event.payload.toolName ?? 'unknown');
      if (toolName === 'task' || toolName.endsWith('task') || toolName === 'unknown') {
        return null;
      }
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'tool',
        content: `工具结果: ${toolName}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          payload: event.payload,
          runtimeScope: typeof event.payload.runtimeScope === 'string'
            ? event.payload.runtimeScope
            : 'internal',
        },
        createdAt,
      };
    }
    case 'approval_requested': {
      const originalArgs = event.payload.originalArgs as Record<string, unknown> | undefined
      const isUserClarification = originalArgs?.approvalType === 'user_clarification'
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'system',
        content: isUserClarification
          ? `等待用户补充信息: ${String(event.payload.reason ?? '请在弹窗中选择或填写补充细节')}`
          : `等待恢复: ${String(event.payload.reason ?? '敏感操作需要确认参数')}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          payload: event.payload,
        },
        createdAt,
      };
    }
    case 'subagent_started': {
      const subagentName = String(event.payload.subagentName ?? event.payload.expertId ?? '子 Agent');
      const reason = String(event.payload.reason ?? '已启动协作子任务');
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'system',
        content: `🤖 子 Agent [${subagentName}] 启动: ${reason}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          subagentName,
          payload: event.payload,
          runtimeScope: 'internal',
        },
        createdAt,
      };
    }
    case 'subagent_progress': {
      const subagentName = String(event.payload.subagentName ?? event.payload.expertId ?? '子 Agent');
      const stepDescription = String(event.payload.stepDescription ?? '正在处理');
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'system',
        content: `⚡ 子 Agent [${subagentName}] 进度: ${stepDescription}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          subagentName,
          payload: event.payload,
          runtimeScope: 'internal',
        },
        createdAt,
      };
    }
    case 'subagent_completed': {
      const subagentName = String(event.payload.subagentName ?? event.payload.expertId ?? '子 Agent');
      const summary = String(event.payload.summary ?? '已完成协作');
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'system',
        content: `✅ 子 Agent [${subagentName}] 完成: ${summary}`,
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          subagentName,
          payload: event.payload,
          runtimeScope: 'internal',
        },
        createdAt,
      };
    }
    case 'run_failed':
      return {
        id: `event-${event.id}`,
        taskId: event.taskId,
        runId: event.runId,
        role: 'system',
        content: String(event.payload.message ?? 'Unknown runtime failure'),
        metadata: {
          synthetic: true,
          sourceEventId: event.id,
          eventType: event.type,
          payload: event.payload,
        },
        createdAt,
      };
    default:
      return null;
  }
}

export function buildRuntimeEventCard(event: AgentEvent): RuntimeEventCard {
  switch (event.type) {
    case 'tool_called':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        toolName: String(event.payload.toolName ?? 'unknown'),
        title: `工具调用 · ${String(event.payload.toolName ?? 'unknown')}`,
        description: 'Agent 正在调用工具',
        tone: 'info',
        detail: stringifyPayload(event.payload.arguments),
        status: 'running',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'tool_result':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        toolName: String(event.payload.toolName ?? 'unknown'),
        title: `工具结果 · ${String(event.payload.toolName ?? 'unknown')}`,
        description: '工具已返回结果',
        tone: 'success',
        detail: stringifyPayload(event.payload.result),
        status: 'completed',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'approval_requested': {
      const originalArgs = event.payload.originalArgs as Record<string, unknown> | undefined;
      const isUserClarification = originalArgs?.approvalType === 'user_clarification';
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        toolName: readToolName(event.payload),
        title: isUserClarification ? '等待用户补充信息' : '等待恢复',
        description: String(event.payload.reason ?? (isUserClarification ? '请填写补充信息' : '敏感操作需要确认参数')),
        tone: 'warning',
        detail: stringifyPayload(event.payload.originalArgs),
        status: 'waiting_approval',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    }
    case 'interrupt_resolved': {
      const isUserClarification = event.payload.approvalType === 'user_clarification';
      const decision = String(event.payload.decision ?? 'resolved');
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        toolName: readToolName(event.payload),
        title: isUserClarification ? '已提交补充信息' : '中断已恢复',
        description: isUserClarification
          ? (decision === 'rejected' ? '已跳过补充，继续回答' : '用户已确认补充信息')
          : `恢复结果: ${decision}`,
        tone: !isUserClarification && decision === 'rejected' ? 'error' : 'success',
        detail: stringifyPayload(event.payload.editedArgs),
        status: !isUserClarification && decision === 'rejected' ? 'failed' : 'completed',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    }
    case 'subagent_started':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: `子 Agent 启动 · ${String(event.payload.subagentName ?? event.payload.expertId ?? 'default-expert')}`,
        description: String(event.payload.reason ?? '已启动协作子任务'),
        tone: 'info',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'subagent_progress':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: `子 Agent 进度 · ${String(event.payload.subagentName ?? event.payload.expertId ?? 'default-expert')}`,
        description: String(event.payload.stepDescription ?? '正在处理步骤'),
        tone: 'info',
        detail: stringifyPayload(event.payload),
        status: 'running',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'subagent_completed':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: `子 Agent 结束 · ${String(event.payload.subagentName ?? event.payload.expertId ?? 'default-expert')}`,
        description: String(event.payload.summary ?? event.payload.status ?? 'completed'),
        tone: String(event.payload.status) === 'failed'
          ? 'error'
          : String(event.payload.status) === 'cancelled'
            ? 'warning'
            : 'success',
        detail: stringifyPayload(event.payload.summary ?? event.payload.reason ?? event.payload.error),
        status: 'completed',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'run_failed':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: '运行失败',
        description: String(event.payload.message ?? 'unknown error'),
        tone: 'error',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'run_completed':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: '运行完成',
        description: '当前运行已结束',
        tone: 'success',
        createdAt: event.createdAt,
        eventType: event.type,
      };
    case 'run_status':
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: '状态更新',
        description: describeRunStatus(event.payload),
        tone: 'neutral',
        detail: stringifyPayload(event.payload.skillId ?? event.payload.resolved ?? event.payload.tried),
        createdAt: event.createdAt,
        eventType: event.type,
      };
    default:
      return {
        id: event.id,
        taskId: event.taskId,
        runId: event.runId,
        title: event.type,
        description: '',
        tone: 'neutral',
        detail: stringifyPayload(event.payload),
        createdAt: event.createdAt,
        eventType: event.type,
      };
  }
}

export function buildRuntimeToolCards(events: AgentEvent[]): RuntimeEventCard[] {
  const cards: RuntimeEventCard[] = [];
  const pendingByTool = new Map<string, RuntimeEventCard>();

  for (const event of events) {
    if (event.type === 'tool_called') {
      const card = buildRuntimeEventCard(event);
      const toolName = card.toolName ?? 'unknown';
      const nextCard = {
        ...card,
        status: 'running' as const,
      };
      pendingByTool.set(`${event.runId}:${toolName}`, nextCard);
      cards.push(nextCard);
      continue;
    }

    if (event.type === 'tool_result' || event.type === 'interrupt_resolved' || event.type === 'approval_requested') {
      const toolName = readToolName(event.payload);
      const key = `${event.runId}:${toolName}`;
      const existing = pendingByTool.get(key);
      if (!existing) {
        cards.push({
          ...buildRuntimeEventCard(event),
          toolName,
          status: event.type === 'approval_requested' ? 'waiting_approval' : 'completed',
        });
        continue;
      }

      if (event.type === 'tool_result') {
        existing.title = `工具结果 · ${toolName}`;
        existing.description = '工具已返回结果';
        existing.detail = stringifyPayload(event.payload.result);
        existing.tone = 'success';
        existing.status = 'completed';
        continue;
      }

      if (event.type === 'approval_requested') {
        const originalArgs = event.payload.originalArgs as Record<string, unknown> | undefined;
        const isUserClarification = originalArgs?.approvalType === 'user_clarification';
        existing.title = isUserClarification ? '等待用户补充信息' : '等待恢复';
        existing.description = String(event.payload.reason ?? (isUserClarification ? '请填写补充信息' : '敏感操作需要确认参数'));
        existing.detail = stringifyPayload(event.payload.originalArgs);
        existing.tone = 'warning';
        existing.status = 'waiting_approval';
        continue;
      }

      if (event.type === 'interrupt_resolved') {
        const isUserClarification = event.payload.approvalType === 'user_clarification';
        const decision = String(event.payload.decision ?? 'resolved');
        existing.title = isUserClarification ? '已提交补充信息' : '中断已恢复';
        existing.description = isUserClarification
          ? (decision === 'rejected' ? '已跳过补充，继续回答' : '用户已确认补充信息')
          : `恢复结果: ${decision}`;
        existing.detail = stringifyPayload(event.payload.editedArgs);
        existing.tone = !isUserClarification && decision === 'rejected' ? 'error' : 'success';
        existing.status = !isUserClarification && decision === 'rejected' ? 'failed' : 'completed';
      }
    }
  }

  return cards.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}
