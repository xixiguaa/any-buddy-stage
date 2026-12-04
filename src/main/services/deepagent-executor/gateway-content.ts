/** 网关多模态内容规范化与 task 工具隐藏中间件 */
import { createMiddleware } from 'langchain';
import path from 'node:path';

function isTaskTool(candidate: unknown): candidate is { name: string } {
  return Boolean(candidate && typeof candidate === 'object' && 'name' in candidate && candidate.name === 'task');
}

// 单专家模式从模型可见工具中移除 task，确保不会触发子 Agent 调度。
export const hideTaskToolMiddleware = createMiddleware({
  name: 'AnybuddyHideTaskTool',
  wrapModelCall(request, handler) {
    return handler({
      ...request,
      tools: request.tools?.filter(candidate => !isTaskTool(candidate)),
    });
  },
});

type GatewayContentBlock = Record<string, unknown>;

/** 将图片、文件等多模态 Block 转换为 OpenAI / LiteLLM 兼容网关接受的格式 */
export function normalizeGatewayImageContent(content: unknown, defaultFilename?: string): unknown {
  if (!Array.isArray(content)) return content;

  let changed = false;
  const normalizedContent = content.map(item => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    const block = item as GatewayContentBlock;

    // 1. 处理文件类型 Block (如 deepagents 的 read_file 读取 PDF 等非文本文件产生的 Block)
    // 注意：各大兼容网关及大模型协议在 ToolMessage 中均不原生支持直接传输二进制 type: 'file' 块，
    // 且直接发送原始 Base64 既极度浪费 Token 又会导致 400 校验报错（file must have a file_id or file_data）。
    // 因此统一降级为文本占位与操作引导提示，引导 Agent 使用环境已具备的 Python 脚本库（如 pypdf/openpyxl）精准提取文本。
    if (block.type === 'file') {
      changed = true;
      const fileObj = (block.file && typeof block.file === 'object') ? (block.file as Record<string, unknown>) : null;
      const filename = (typeof (block.metadata as Record<string, unknown> | undefined)?.filename === 'string' && (block.metadata as Record<string, unknown>).filename)
        || (typeof block.filename === 'string' && block.filename)
        || (typeof fileObj?.filename === 'string' && fileObj.filename)
        || (typeof block.name === 'string' && block.name)
        || defaultFilename
        || '未命名文档';

      return {
        type: 'text',
        text: `[已读取二进制文件附件: ${filename}。提示：当前文件属于二进制文档（如 PDF、Office 文档等），大模型无法直接从原始字节流中解析内容。请使用 execute 工具执行 Python 脚本（利用系统预装的 pypdf / openpyxl / python-docx 等库）提取文本或数据后再进行分析。]`,
      };
    }

    // 2. 处理标准 image 类型 Block，转换为 OpenAI 兼容的 image_url
    if (block.type === 'image') {
      changed = true;
      if (typeof block.url === 'string' && block.url) {
        return {
          type: 'image_url',
          image_url: { url: block.url },
        };
      }
      if (typeof block.data === 'string' && block.data) {
        const mimeType = typeof block.mimeType === 'string' && block.mimeType
          ? block.mimeType
          : (typeof block.mime_type === 'string' && block.mime_type ? block.mime_type : 'image/png');
        return {
          type: 'image_url',
          image_url: { url: `data:${mimeType};base64,${block.data}` },
        };
      }
      // 不完整或缺少实际数据的图片块降级为文本占位，避免网关请求直接报错
      return {
        type: 'text',
        text: '[图片内容不可用，已忽略]',
      };
    }

    // 3. 处理 audio 类型 Block，转换为 OpenAI 兼容的 input_audio
    if (block.type === 'audio') {
      changed = true;
      if (typeof block.data === 'string' && block.data) {
        const mimeType = typeof block.mimeType === 'string' && block.mimeType
          ? block.mimeType
          : (typeof block.mime_type === 'string' && block.mime_type ? block.mime_type : 'audio/wav');
        const format = mimeType.replace(/^audio\//, '') || 'wav';
        return {
          type: 'input_audio',
          input_audio: {
            data: block.data,
            format: format === 'mp3' ? 'mp3' : 'wav',
          },
        };
      }
      return {
        type: 'text',
        text: '[音频内容不可用，已忽略]',
      };
    }

    return item;
  });

  return changed ? normalizedContent : content;
}

/** 在模型请求发出前统一适配多模态（图片/文件）Block，兼容 OpenAI / LiteLLM 格式规范 */
export const normalizeGatewayImageMiddleware = createMiddleware({
  name: 'AnybuddyNormalizeGatewayImage',
  wrapModelCall(request, handler) {
    // 建立工具调用与文件名称映射，方便为 ToolMessage 附件推导更有意义的文件名
    const toolCallFilenameMap = new Map<string, string>();
    for (const msg of request.messages || []) {
      const recordMsg = msg as unknown as Record<string, unknown>;
      if (recordMsg && typeof recordMsg === 'object' && 'tool_calls' in recordMsg && Array.isArray(recordMsg.tool_calls)) {
        for (const tc of recordMsg.tool_calls as Array<{ id?: string; args?: Record<string, unknown> }>) {
          if (tc && tc.id && tc.args && typeof tc.args === 'object' && typeof tc.args.file_path === 'string') {
            const baseName = path.basename(tc.args.file_path);
            if (baseName) {
              toolCallFilenameMap.set(tc.id, baseName);
            }
          }
        }
      }
    }

    const normalizedMessages = (request.messages || []).map(message => {
      if (!message) return message;
      if (Array.isArray(message.content)) {
        const recordMsg = message as unknown as Record<string, unknown>;
        const toolCallId = recordMsg.tool_call_id as string | undefined;
        const defaultFilename = toolCallId ? toolCallFilenameMap.get(toolCallId) : undefined;
        const normalizedContent = normalizeGatewayImageContent(message.content, defaultFilename);
        if (normalizedContent !== message.content) {
          try {
            message.content = normalizedContent as typeof message.content;
            return message;
          } catch {
            return Object.assign(Object.create(Object.getPrototypeOf(message)), message, {
              content: normalizedContent,
            });
          }
        }
      }
      return message;
    });

    return handler({
      ...request,
      messages: normalizedMessages,
    });
  },
});
