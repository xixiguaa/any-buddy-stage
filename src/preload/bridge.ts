import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc.js'
import type { AnybuddyApi } from '../shared/ipc.js'
import type {
  AgentEvent,
  AgentRun,
  AppSettings,
  CreateAgentRunInput,
  CreateMessageInput,
  CreateTaskInput,
  CreateWorkspaceInput,
  ExpertPreset,
  ExpertTeamPreset,
  HumanApproval,
  IpcResult,
  Message,
  TaskRuntimePayload,
  Task,
  TaskAttachment,
  TaskDraft,
  TaskFilter,
  TaskSummary,
  TaskWorkspaceContext,
  UpdateTaskInput,
  Workspace,
  WorkspaceSummary,
  WorkspaceArtifact,
  WorkspaceFileItem,
  LocalSkillItem,
} from '../shared/types.js'

async function invoke<T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<T>>
}

// 创建 Anybuddy 主进程与渲染进程通信的统一 Bridge 实例
const anybuddyApi: AnybuddyApi = {
  task: {
    list: filter => invoke<TaskSummary[]>(IPC_CHANNELS.tasksList, filter),
    get: taskId => invoke<Task | null>(IPC_CHANNELS.tasksGet, taskId),
    create: input => invoke<Task>(IPC_CHANNELS.tasksCreate, input satisfies CreateTaskInput),
    update: (taskId, input) => invoke<Task>(IPC_CHANNELS.tasksUpdate, taskId, input satisfies UpdateTaskInput),
    delete: taskId => invoke<void>(IPC_CHANNELS.tasksDelete, taskId),
    attachWorkspace: (taskId, workspaceId, accessMode) => invoke(IPC_CHANNELS.tasksAttachWorkspace, taskId, workspaceId, accessMode),
    detachWorkspace: (taskId, workspaceId) => invoke<void>(IPC_CHANNELS.tasksDetachWorkspace, taskId, workspaceId),
    setPrimaryWorkspace: (taskId, workspaceId) => invoke<Task>(IPC_CHANNELS.tasksSetPrimaryWorkspace, taskId, workspaceId),
    listWorkspaces: taskId => invoke<TaskWorkspaceContext[]>(IPC_CHANNELS.tasksListWorkspaces, taskId),
    markRead: taskId => invoke<Task>(IPC_CHANNELS.tasksMarkRead, taskId),
    listRunning: () => invoke<TaskSummary[]>(IPC_CHANNELS.tasksListRunning),
  },
  draft: {
    get: taskId => invoke<TaskDraft | null>(IPC_CHANNELS.draftsGet, taskId),
    save: (taskId, input) => invoke<TaskDraft>(IPC_CHANNELS.draftsSave, taskId, input),
    clear: taskId => invoke<void>(IPC_CHANNELS.draftsClear, taskId),
  },
  message: {
    list: taskId => invoke<Message[]>(IPC_CHANNELS.messagesList, taskId),
    create: (taskId, input) => invoke<Message>(IPC_CHANNELS.messagesCreate, taskId, input satisfies CreateMessageInput),
    delete: messageId => invoke<void>(IPC_CHANNELS.messagesDelete, messageId),
  },
  workspace: {
    list: () => invoke<WorkspaceSummary[]>(IPC_CHANNELS.workspacesList),
    createFromPath: input => invoke<Workspace>(IPC_CHANNELS.workspacesCreateFromPath, input satisfies CreateWorkspaceInput),
    pickFolder: () => invoke<string | null>(IPC_CHANNELS.workspacesPickFolder),
    // 调起主进程原生的图片选择对话框
    pickImages: () => invoke<string[] | null>(IPC_CHANNELS.workspacesPickImages),
    // 调起主进程原生的任意文件选择框，只返回文件元数据与本地源路径
    pickFiles: () => invoke<TaskAttachment[] | null>(IPC_CHANNELS.workspacesPickFiles),
    remove: workspaceId => invoke<void>(IPC_CHANNELS.workspacesRemove, workspaceId),
    openFolder: workspaceId => invoke<void>(IPC_CHANNELS.workspacesOpenFolder, workspaceId),
    listTasks: (workspaceId, filter) => invoke<TaskSummary[]>(IPC_CHANNELS.workspacesListTasks, workspaceId, filter),
    setDefault: workspaceId => invoke<AppSettings>(IPC_CHANNELS.workspacesSetDefault, workspaceId),
    scanArtifacts: taskId => invoke(IPC_CHANNELS.workspacesScanArtifacts, taskId),
    listFiles: workspaceId => invoke<WorkspaceFileItem[]>(IPC_CHANNELS.workspacesListFiles, workspaceId),
    readFile: (absolutePath, encoding) => invoke(IPC_CHANNELS.workspacesReadFile, absolutePath, encoding),
  },
  settings: {
    get: () => invoke<AppSettings>(IPC_CHANNELS.settingsGet),
    update: input => invoke<AppSettings>(IPC_CHANNELS.settingsUpdate, input),
  },
  expert: {
    list: () => invoke<ExpertPreset[]>(IPC_CHANNELS.expertsList),
    create: input => invoke<ExpertPreset>(IPC_CHANNELS.expertsCreate, input),
    delete: expertId => invoke<void>(IPC_CHANNELS.expertsDelete, expertId),
  },
  expertTeam: {
    list: () => invoke<ExpertTeamPreset[]>(IPC_CHANNELS.expertTeamsList),
  },
  agentRun: {
    listActive: () => invoke<AgentRun[]>(IPC_CHANNELS.agentRunsListActive),
    listByTask: taskId => invoke<AgentRun[]>(IPC_CHANNELS.agentRunsListByTask, taskId),
    listEvents: taskId => invoke<AgentEvent[]>(IPC_CHANNELS.agentRunsListEvents, taskId),
    listApprovals: taskId => invoke<HumanApproval[]>(IPC_CHANNELS.agentRunsListApprovals, taskId),
    get: runId => invoke<AgentRun | null>(IPC_CHANNELS.agentRunsGet, runId),
    start: (taskId, input) => invoke<AgentRun>(IPC_CHANNELS.agentRunsStart, taskId, input),
    pause: runId => invoke<AgentRun>(IPC_CHANNELS.agentRunsPause, runId),
    resume: runId => invoke<AgentRun>(IPC_CHANNELS.agentRunsResume, runId),
    cancel: runId => invoke<AgentRun>(IPC_CHANNELS.agentRunsCancel, runId),
    approve: (approvalId, decision, editedArgs) => invoke<void>(IPC_CHANNELS.agentRunsApprove, approvalId, decision, editedArgs),
    clearByTask: taskId => invoke<void>(IPC_CHANNELS.agentRunsClearByTask, taskId),
    subscribeActive: listener => {
      const channel = 'agent-run:active-changed'
      const handler = (_event: Electron.IpcRendererEvent, runs: AgentRun[]) => listener(runs)
      ipcRenderer.on(channel, handler)
      return () => ipcRenderer.removeListener(channel, handler)
    },
    subscribeTask: (taskId, listener) => {
      const channel = `agent-run:task-changed:${taskId}`
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: TaskRuntimePayload,
      ) => listener(payload)
      ipcRenderer.on(channel, handler)
      return () => ipcRenderer.removeListener(channel, handler)
    },
  },
  config: {
    readModels: () => invoke<string>(IPC_CHANNELS.configReadModels),
    writeModels: content => invoke<void>(IPC_CHANNELS.configWriteModels, content),
    readMcp: () => invoke<string>(IPC_CHANNELS.configReadMcp),
    writeMcp: content => invoke<void>(IPC_CHANNELS.configWriteMcp, content),
    listSkills: () => invoke<LocalSkillItem[]>(IPC_CHANNELS.configListSkills),
    importSkill: input => invoke<{ name: string; description?: string }>(IPC_CHANNELS.configImportSkill, input),
  },
}

// 向渲染进程全局 Window 对象注入 API 桥接点
contextBridge.exposeInMainWorld('anybuddy', anybuddyApi)
contextBridge.exposeInMainWorld('anybuddyApi', anybuddyApi)
contextBridge.exposeInMainWorld('culclaw', anybuddyApi)
contextBridge.exposeInMainWorld('culclawApi', anybuddyApi)
