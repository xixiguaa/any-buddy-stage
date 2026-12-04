/** 流式消息解析与角色/内容规范化 */
import type { ModelMessage } from '../agent-runtime-types.js';

/**
 * 规范化消息内容为字符串或 null
 * 
 * @param content 原始消息内容（可能为字符串或多模态数组）
 * @returns 提取合并后的字符串内容，无效内容返回 null
 */
export function normalizeMessageContent(content: unknown): string | null {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return null;
  }

  const text = content
    .map(item => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      const blockType = 'type' in item && typeof item.type === 'string' ? item.type : '';
      // 思考/推理块由 readChunkThinking 单独提取，避免混入正文文本
      if (blockType === 'thinking' || blockType === 'reasoning') {
        return '';
      }

      if ('text' in item && typeof item.text === 'string') {
        return item.text;
      }

      if ('content' in item && typeof item.content === 'string') {
        return item.content;
      }

      return '';
    })
    .join('')
    .trim();

  return text || null;
}

/**
 * 规范化角色标识为标准的 ModelMessage 角色类型。
 *
 * @param role 原始角色字符串
 * @returns 标准角色类型标识或 null
 */
export function normalizeRole(role: string): ModelMessage['role'] | null {
  switch (role) {
    case 'assistant':
    case 'ai':
      return 'assistant';
    case 'user':
    case 'human':
      return 'user';
    case 'system':
      return 'system';
    case 'tool':
      return 'tool';
    default:
      return null;
  }
}

/**
 * 从未知返回结果中提取规范化的模型消息列表
 * 
 * @param result 原始执行结果
 * @returns 解析出来的模型消息数组
 */
export function extractMessages(result: unknown): ModelMessage[] {
  if (!result || typeof result !== 'object') {
    return [];
  }

  if ('messages' in result && Array.isArray(result.messages)) {
    return result.messages.flatMap(message => extractMessage(message));
  }

  return extractMessage(result);
}

/**
 * 从单个消息数据结构中解析规范化的模型消息
 * 
 * @param message 原始消息节点
 * @returns 提取的 ModelMessage 数组
 */
export function extractMessage(message: unknown): ModelMessage[] {
  if (!message || typeof message !== 'object') {
    return [];
  }

  const directRole = (message as { role?: unknown }).role;
  const role = typeof directRole === 'string' ? normalizeRole(directRole) : null;
  const content = normalizeMessageContent((message as { content?: unknown }).content);
  if (!role || content === null) {
    return [];
  }

  return [{ role, content }];
}

/**
 * 从流式分块消息中读取文本增量
 * 
 * @param message 消息分块对象
 * @returns 文本内容字符串
 */
export function readChunkText(message: unknown): string {
  if (!message || typeof message !== 'object') {
    return '';
  }

  const directText = (message as { text?: unknown }).text;
  if (typeof directText === 'string') {
    return directText;
  }

  const content = normalizeMessageContent((message as { content?: unknown }).content);
  return content ?? '';
}

/**
 * 从流式分块或完整消息中提取推理/思考增量文本
 * 兼容 DeepSeek/Qwen 的 reasoning_content、OpenAI/Anthropic 风格的 thinking/reasoning content 块
 */
export function readChunkThinking(message: unknown): string {
  if (!message || typeof message !== 'object') {
    return '';
  }

  const record = message as Record<string, unknown>;
  const additionalKwargs = (record.additional_kwargs && typeof record.additional_kwargs === 'object')
    ? (record.additional_kwargs as Record<string, unknown>)
    : undefined;
  const responseMetadata = (record.response_metadata && typeof record.response_metadata === 'object')
    ? (record.response_metadata as Record<string, unknown>)
    : undefined;

  const parts: string[] = [];
  const candidates = [
    additionalKwargs?.reasoning_content,
    additionalKwargs?.reasoning,
    responseMetadata?.reasoning_content,
    responseMetadata?.reasoning,
    record.reasoning_content,
    record.reasoning,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      parts.push(candidate);
      break;
    }
  }

  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (!item || typeof item !== 'object') continue;
      const block = item as Record<string, unknown>;
      if (block.type === 'thinking' || block.type === 'reasoning') {
        const blockText = typeof block.thinking === 'string'
          ? block.thinking
          : typeof block.reasoning === 'string'
            ? block.reasoning
            : typeof block.text === 'string'
              ? block.text
              : '';
        if (blockText) {
          parts.push(blockText);
        }
      }
    }
  }

  return parts.join('');
}

/**
 * 从流式消息中提取工具调用参数，兼容分块与完整工具调用格式。
 * 
 * @param message 消息分块对象
 * @returns 工具调用分块数组
 */
export function readToolCallChunks(message: unknown): Array<{ id?: string; name?: string; args?: string; index?: number }> {
  if (!message || typeof message !== 'object') {
    return [];
  }

  const chunks = (message as { tool_call_chunks?: unknown }).tool_call_chunks;
  if (Array.isArray(chunks) && chunks.length > 0) {
    return chunks.map(chunk => {
      if (!chunk || typeof chunk !== 'object') {
        return {};
      }
      return {
        id: typeof (chunk as { id?: unknown }).id === 'string' ? (chunk as { id?: string }).id : undefined,
        name: typeof (chunk as { name?: unknown }).name === 'string' ? (chunk as { name?: string }).name : undefined,
        args: typeof (chunk as { args?: unknown }).args === 'string' ? (chunk as { args?: string }).args : undefined,
        // 同一条模型消息中的并行工具调用依赖 index 区分，不能只按 source 关联。
        index: typeof (chunk as { index?: unknown }).index === 'number' ? (chunk as { index?: number }).index : undefined,
      };
    });
  }

  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(toolCalls)) {
    return [];
  }

  return toolCalls.map((toolCall, index) => {
    if (!toolCall || typeof toolCall !== 'object') {
      return {};
    }

    const call = toolCall as {
      id?: unknown;
      name?: unknown;
      args?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const rawArgs = call.args ?? call.function?.arguments;
    let args: string | undefined;
    if (typeof rawArgs === 'string') {
      args = rawArgs;
    } else if (rawArgs !== undefined) {
      try {
        args = JSON.stringify(rawArgs);
      } catch {
        args = undefined;
      }
    }

    return {
      id: typeof call.id === 'string' ? call.id : undefined,
      name: typeof call.name === 'string'
        ? call.name
        : typeof call.function?.name === 'string'
          ? call.function.name
          : undefined,
      args,
      index,
    };
  });
}

/**
 * 判断消息是否为工具执行结果类型（tool result）
 *
 * @param message 消息对象
 * @returns 是否为工具结果消息
 */
export function isToolResultMessage(message: unknown): message is { name?: string; text?: string; content?: unknown; tool_call_id?: string } {
  if (!message || typeof message !== 'object') {
    return false;
  }

  const type = (message as { type?: unknown }).type;
  return type === 'tool';
}

/**
 * 从命名空间路径数组中提取来源标识（子 Agent 类型或主流程 'main'）
 * 
 * @param namespace 命名空间数组
 * @param toolCallSubagentMap 工具调用 ID 到子 Agent 类型的映射字典
 * @returns 来源标识名称
 */
export function readNamespaceSource(
  namespace: string[],
  toolCallSubagentMap?: Map<string, { subagentType: string; description?: string }>
): string {
  if (!namespace || !Array.isArray(namespace) || namespace.length === 0) {
    return 'main';
  }

  // 官方 namespace 使用 tools:<toolCallId> 标识子 Agent，名称需由 task 调用参数映射。
  for (const seg of namespace) {
    const str = String(seg).trim();
    if (!str.startsWith('tools:')) continue;
    const toolCallId = str.slice('tools:'.length).trim();
    const mapped = toolCallSubagentMap?.get(toolCallId);
    if (mapped) {
      return mapped.subagentType;
    }
    return `tool-call:${toolCallId}`;
  }
  return 'main';
}

/**
 * 从更新事件数据中提取发生的节点名称列表
 * 
 * @param data 节点更新事件载荷
 * @returns 节点名称列表
 */
export function readUpdateNodeNames(data: unknown): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return [];
  }
  return Object.keys(data as Record<string, unknown>);
}

/**
 * 提取消息对象的 ID 标识
 * 
 * @param message 消息对象
 * @returns 消息 ID 或 undefined
 */
export function readMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') {
    return undefined;
  }

  const id = (message as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : undefined;
}
