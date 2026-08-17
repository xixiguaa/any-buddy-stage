import type { AppSettings, AppState } from '../../shared/types.js';
import { DEFAULT_EXPERTS, DEFAULT_EXPERT_TEAMS } from '../../renderer/data/experts.js';

export function createDefaultSettings(): AppSettings {
  return {
    networkEnabled: false,
    webSearchEnabled: false,
    jinaApiKey: undefined,
    tavilyApiKey: undefined,
    maxConcurrentRuns: 2,
    sandboxEnabled: true,
  };
}

/* 创建应用默认初始化 State 状态结构（初始无任务与工作区） */
export function createDefaultState(): AppState {
  return {
    version: 1,
    tasks: [],
    taskWorkspaces: [],
    messages: [],
    drafts: [],
    workspaces: [],
    agentRuns: [],
    agentEvents: [],
    approvals: [],
    experts: DEFAULT_EXPERTS,
    expertTeams: DEFAULT_EXPERT_TEAMS,
    modelConfigs: [],
    taskArtifacts: [],
    mcpConfigRaw: JSON.stringify({ mcpServers: {} }, null, 2),
    settings: createDefaultSettings(),
  };
}
