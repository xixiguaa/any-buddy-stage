import { ipcMain, dialog } from 'electron'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { IPC_CHANNELS } from '../../shared/ipc.js'
import type { IpcResult, WorkspaceArtifact, WorkspaceFileItem, LocalSkillItem } from '../../shared/types.js'
import { CONFIG_DIR_NAME } from '../../shared/constants.js'
import { toIpcError } from './serialize-error.js'
import type { AppService } from '../services/app-service.js'
import { AgentRuntimeService } from '../services/agent-runtime-service.js'
import { logProcessError } from '../runtime/error-logger.js'

const execFileAsync = promisify(execFile)

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function fail(error: unknown): IpcResult<never> {
  logProcessError({ scope: 'ipc-handler' }, error)
  return { ok: false, error: toIpcError(error) }
}

/**
 * 从 SKILL.md 文件内容中提取技能描述 (description)
 */
function extractSkillDescription(content: string): string {
  // 1. 优先尝试提取 YAML frontmatter 中的 description 字段
  const frontmatterMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (frontmatterMatch) {
    const frontmatter = frontmatterMatch[1]
    const descMatch = frontmatter.match(/description:\s*([^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*)/i)
    if (descMatch && descMatch[1]) {
      let desc = descMatch[1]
        .split(/\r?\n/)
        .map(line => line.trim())
        .join(' ')
        .trim()
      // 清理 YAML 标量修饰符与两侧引号
      desc = desc.replace(/^[>|][+-]?\s*/, '')
      desc = desc.replace(/^[\"']|[\"']$/g, '').trim()
      if (desc) return desc
    }
  }

  // 2. 兜底策略：取正文中第一个非空、非标题(#)的段落文本
  const lines = content.split(/\r?\n/)
  let inFrontmatter = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter || !trimmed) continue
    if (trimmed.startsWith('#')) continue
    return trimmed.slice(0, 200)
  }

  return ''
}

/**
 * 列出所有已识别的本地技能及其描述
 */
async function listLocalSkills(): Promise<LocalSkillItem[]> {
  const userSkillsRoot = path.join(os.homedir(), CONFIG_DIR_NAME, 'skills')
  const workspaceDocsSkills = path.resolve(process.cwd(), 'docs', 'skills')
  // 扫描系统用户目录与当前工作区 docs/skills 目录
  const skillRoots = [userSkillsRoot, workspaceDocsSkills]
  const skillMap = new Map<string, LocalSkillItem>()

  for (const skillsRoot of skillRoots) {
    try {
      const entries = await fs.readdir(skillsRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const skillName = entry.name
        const skillFile = path.join(skillsRoot, skillName, 'SKILL.md')
        try {
          const fileContent = await fs.readFile(skillFile, 'utf-8')
          const description = extractSkillDescription(fileContent)
          // 若已有该技能且新提取的描述为空，则保留已有；否则存入或补充描述
          const existing = skillMap.get(skillName)
          if (!existing || (!existing.description && description)) {
            skillMap.set(skillName, {
              name: skillName,
              description,
            })
          }
        } catch {
          // 该目录下无 SKILL.md，跳过
        }
      }
    } catch {
      continue
    }
  }

  return Array.from(skillMap.values()).sort((left, right) => left.name.localeCompare(right.name))
}

/** 扫描工作区文件时忽略的目录名称 */
const IGNORED_WORKSPACE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  'venv',
  '.venv',
  '.git',
  '.vite',
  '.tmp-tests',
  '.anybuddy-inputs',
  '.system-skill-cache',
  'large_tool_results',
])

/**
 * 递归列出指定工作区目录下的普通文件，供输入框 @ 文件引用使用
 */
async function listWorkspaceFiles(rootDir: string): Promise<WorkspaceFileItem[]> {
  const MAX_DEPTH = 4
  const MAX_FILES = 300
  const results: WorkspaceFileItem[] = []

  async function walk(currentDir: string, depth: number) {
    if (depth > MAX_DEPTH || results.length >= MAX_FILES) {
      return
    }

    let entries
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (results.length >= MAX_FILES) {
        break
      }

      // 跳过隐藏目录/文件与常见构建、依赖缓存目录
      if (entry.name.startsWith('.') || IGNORED_WORKSPACE_DIRS.has(entry.name)) {
        continue
      }

      const fullPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath)
          const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, '/')
          const extension = path.extname(entry.name).toLowerCase().replace(/^\./, '')
          results.push({
            relativePath,
            absolutePath: fullPath,
            name: entry.name,
            extension,
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
          })
        } catch {
          // 忽略读取 stat 失败的文件
        }
      }
    }
  }

  await walk(rootDir, 0)
  // 按最后修改时间倒序排列，最新文件靠前展示
  return results.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
}

export function registerIpcHandlers(appService: AppService) {
  const agentRuntime = new AgentRuntimeService(appService)

  ipcMain.handle(IPC_CHANNELS.tasksList, async (_event, filter) => {
    try {
      return ok(appService.listTasks(filter))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksGet, async (_event, taskId: string) => {
    try {
      return ok(appService.getTask(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksCreate, async (_event, input) => {
    try {
      return ok(await appService.createTask(input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksUpdate, async (_event, taskId: string, input) => {
    try {
      return ok(await appService.updateTask(taskId, input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksDelete, async (_event, taskId: string) => {
    try {
      await appService.deleteTask(taskId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksAttachWorkspace, async (_event, taskId: string, workspaceId: string, accessMode) => {
    try {
      return ok(await appService.attachWorkspace(taskId, workspaceId, accessMode))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksDetachWorkspace, async (_event, taskId: string, workspaceId: string) => {
    try {
      await appService.detachWorkspace(taskId, workspaceId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksSetPrimaryWorkspace, async (_event, taskId: string, workspaceId: string) => {
    try {
      return ok(await appService.setPrimaryWorkspace(taskId, workspaceId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksListWorkspaces, async (_event, taskId: string) => {
    try {
      return ok(appService.listTaskWorkspaces(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksMarkRead, async (_event, taskId: string) => {
    try {
      return ok(await appService.markRead(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.tasksListRunning, async () => {
    try {
      return ok(appService.listRunningTasks())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.draftsGet, async (_event, taskId: string) => {
    try {
      return ok(appService.getDraft(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.draftsSave, async (_event, taskId: string, input) => {
    try {
      return ok(await appService.saveDraft(taskId, input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.draftsClear, async (_event, taskId: string) => {
    try {
      await appService.clearDraft(taskId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.messagesList, async (_event, taskId: string) => {
    try {
      return ok(appService.listMessages(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.messagesCreate, async (_event, taskId: string, input) => {
    try {
      return ok(await appService.createMessage(taskId, input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.messagesDelete, async (_event, messageId: string) => {
    try {
      await appService.deleteMessage(messageId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesList, async () => {
    try {
      return ok(appService.listWorkspaces())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesCreateFromPath, async (_event, input) => {
    try {
      return ok(await appService.createWorkspace(input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesPickFolder, async () => {
    try {
      const pathValue = await appService.pickWorkspaceFolder()
      return ok(pathValue)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesPickImages, async () => {
    try {
      // 调起系统原生对话框，允许用户选择多张图片文件
      const paths = await appService.pickImageFiles()
      return ok(paths)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesPickFiles, async () => {
    try {
      // 调起系统原生对话框，允许用户选择任意类型的本地文件
      return ok(await appService.pickFiles())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesRemove, async (_event, workspaceId: string) => {
    try {
      // 标记删除后再中止关联运行，避免运行收尾时将产物回写。
      await appService.removeWorkspace(workspaceId, () => agentRuntime.cancelWorkspaceRuns(workspaceId))
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesOpenFolder, async (_event, workspaceId: string) => {
    try {
      await appService.openWorkspaceFolder(workspaceId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesListTasks, async (_event, workspaceId: string, filter) => {
    try {
      return ok(await appService.listWorkspaceTasks(workspaceId, filter))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesSetDefault, async (_event, workspaceId: string) => {
    try {
      return ok(await appService.setDefaultWorkspace(workspaceId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesScanArtifacts, async (_event, taskId: string) => {
    try {
      const records = appService.listTaskArtifacts(taskId)
      const resultArtifacts: WorkspaceArtifact[] = []

      // 仅返回已显式关联到当前任务的产物，不能按整个工作区兜底扫描。
      for (const rec of records) {
        try {
          const stat = await fs.stat(rec.absolutePath)
          resultArtifacts.push({
            id: rec.id,
            taskId: rec.taskId,
            name: rec.fileName,
            relativePath: rec.relativePath,
            absolutePath: rec.absolutePath,
            extension: rec.extension,
            size: stat.size,
            updatedAt: stat.mtime.toISOString(),
            workspaceId: rec.workspaceId,
          })
        } catch {
          // 磁盘文件已被删除，忽略该记录
        }
      }

      // 按更新时间倒序排列 (最新的产物置顶)
      resultArtifacts.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      return ok(resultArtifacts)
    } catch (error) {
      return fail(error)
    }
  })

  /* 列出指定工作区目录下的文件列表（供 @ 文件引用弹出框使用） */
  ipcMain.handle(IPC_CHANNELS.workspacesListFiles, async (_event, workspaceId: string) => {
    try {
      const workspace = appService.listWorkspaces().find(item => item.id === workspaceId)
      if (!workspace || !workspace.path) {
        return ok([])
      }
      return ok(await listWorkspaceFiles(workspace.path))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.workspacesReadFile, async (_event, absolutePath: string, encoding: 'utf8' | 'base64' = 'utf8') => {
    try {
      const content = await fs.readFile(absolutePath, { encoding: encoding === 'base64' ? 'base64' : 'utf8' })
      return ok(content)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.settingsGet, async () => {
    try {
      return ok(appService.getSettings())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.settingsUpdate, async (_event, input) => {
    try {
      return ok(await appService.updateSettings(input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.expertsList, async () => {
    try {
      return ok(appService.listExperts())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.expertsCreate, async (_event, input) => {
    try {
      return ok(await appService.createExpert(input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.expertsDelete, async (_event, expertId: string) => {
    try {
      await appService.deleteExpert(expertId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.expertTeamsList, async () => {
    try {
      return ok(appService.listExpertTeams())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsListActive, async () => {
    try {
      return ok(appService.listActiveAgentRuns())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsListByTask, async (_event, taskId: string) => {
    try {
      return ok(appService.listAgentRunsByTask(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsListEvents, async (_event, taskId: string) => {
    try {
      return ok(appService.listAgentEvents(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsListApprovals, async (_event, taskId: string) => {
    try {
      return ok(appService.listApprovals(taskId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsGet, async (_event, runId: string) => {
    try {
      return ok(appService.getAgentRun(runId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsStart, async (_event, taskId: string, input) => {
    try {
      return ok(await agentRuntime.start(taskId, input))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsPause, async (_event, runId: string) => {
    try {
      return ok(await agentRuntime.pause(runId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsResume, async (_event, runId: string) => {
    try {
      return ok(await agentRuntime.resume(runId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsCancel, async (_event, runId: string) => {
    try {
      return ok(await agentRuntime.cancel(runId))
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsApprove, async (_event, approvalId: string, decision, editedArgs) => {
    try {
      await agentRuntime.approve(approvalId, decision, editedArgs)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.agentRunsClearByTask, async (_event, taskId: string) => {
    try {
      await appService.clearTaskRuns(taskId)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.configReadModels, async () => {
    try {
      return ok(await appService.readModelsConfig())
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.configWriteModels, async (_event, content: string) => {
    try {
      await appService.writeModelsConfig(content)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  ipcMain.handle(IPC_CHANNELS.configReadMcp, async () => {
    try {
      return ok(await appService.readMcpConfig())
    } catch (error) {
      return fail(error)
    }
  })

  /* 写入 MCP 配置 JSON 字符串 */
  ipcMain.handle(IPC_CHANNELS.configWriteMcp, async (_event, content: string) => {
    try {
      await appService.writeMcpConfig(content)
      return ok(undefined)
    } catch (error) {
      return fail(error)
    }
  })

  /* 列出本地配置与全局 ~/.anybuddy/skills 下的可用技能名称 */
  ipcMain.handle(IPC_CHANNELS.configListSkills, async () => {
    try {
      return ok(await listLocalSkills())
    } catch (error) {
      return fail(error)
    }
  })

  /* 导入技能压缩包或目录至 ~/.anybuddy/skills */
  ipcMain.handle(IPC_CHANNELS.configImportSkill, async (_event, input?: { filePath?: string; autoInstall?: boolean }) => {
    try {
      let targetPath = input?.filePath
      if (!targetPath) {
        const dialogResult = await dialog.showOpenDialog({
          title: '选择技能包文件或目录',
          properties: ['openFile', 'openDirectory'],
          filters: [{ name: '技能压缩包', extensions: ['zip'] }],
        })
        if (dialogResult.canceled || !dialogResult.filePaths[0]) {
          throw new Error('已取消选择文件')
        }
        targetPath = dialogResult.filePaths[0]
      }

      const stat = await fs.stat(targetPath)
      const tempDir = path.join(os.tmpdir(), `anybuddy-skill-import-${Date.now()}`)
      const sourceFolder = tempDir

      try {
        if (stat.isFile()) {
          if (!targetPath.toLowerCase().endsWith('.zip')) {
            throw new Error('仅支持导入 .zip 格式文件或解压后的技能目录')
          }
          await fs.mkdir(tempDir, { recursive: true })
          if (process.platform === 'win32') {
            await execFileAsync('powershell', [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath "${targetPath}" -DestinationPath "${tempDir}" -Force`,
            ])
          } else {
            await execFileAsync('unzip', ['-o', targetPath, '-d', tempDir])
          }
        } else if (stat.isDirectory()) {
          await fs.mkdir(tempDir, { recursive: true })
          await fs.cp(targetPath, tempDir, { recursive: true })
        } else {
          throw new Error('非法的技能包文件或路径')
        }

        let actualSkillDir = sourceFolder
        let skillMdPath = path.join(actualSkillDir, 'SKILL.md')
        let hasSkillMd = false

        try {
          await fs.access(skillMdPath)
          hasSkillMd = true
        } catch {
          const entries = await fs.readdir(sourceFolder, { withFileTypes: true })
          for (const entry of entries) {
            if (entry.isDirectory()) {
              const subSkillMd = path.join(sourceFolder, entry.name, 'SKILL.md')
              try {
                await fs.access(subSkillMd)
                actualSkillDir = path.join(sourceFolder, entry.name)
                skillMdPath = subSkillMd
                hasSkillMd = true
                break
              } catch {
                // continue searching
              }
            }
          }
        }

        if (!hasSkillMd) {
          throw new Error('包内未找到 SKILL.md 文件，无法识别为有效技能包')
        }

        const skillMdContent = await fs.readFile(skillMdPath, 'utf-8')
        let skillName = path.basename(actualSkillDir)
        let skillDesc = ''

        const yamlMatch = skillMdContent.match(/^---\r?\n([\s\S]*?)\r?\n---/)
        if (yamlMatch) {
          const yamlText = yamlMatch[1]
          const nameMatch = yamlText.match(/^name:\s*(.+)$/m)
          if (nameMatch) {
            skillName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '')
          }
          const descMatch = yamlText.match(/^description:\s*(.+)$/m)
          if (descMatch) {
            skillDesc = descMatch[1].trim().replace(/^['"]|['"]$/g, '')
          }
        }

        const safeSkillId = skillName.replace(/[^\w-]/g, '-').replace(/-+/g, '-').toLowerCase() || `skill-${Date.now()}`
        const globalSkillsRoot = path.join(os.homedir(), CONFIG_DIR_NAME, 'skills')
        const finalDestDir = path.join(globalSkillsRoot, safeSkillId)

        await fs.mkdir(globalSkillsRoot, { recursive: true })
        await fs.rm(finalDestDir, { recursive: true, force: true })
        await fs.cp(actualSkillDir, finalDestDir, { recursive: true })

        return ok({ name: safeSkillId, description: skillDesc })
      } finally {
        try {
          await fs.rm(tempDir, { recursive: true, force: true })
        } catch {
          // ignore clean up errors
        }
      }
    } catch (error) {
      return fail(error)
    }
  })
}
