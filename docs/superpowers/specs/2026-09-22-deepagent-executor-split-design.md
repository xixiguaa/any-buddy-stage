# DeepAgentExecutor 模块拆分设计

日期：2026-09-22  
状态：已实现  
范围：仅重构拆分，不改变已有行为

## 背景

`src/main/services/deepagent-executor.ts` 约 3300 行，混杂了：

- 全局 Python/Node 运行时探测与工作区环境守卫
- 网关图片/附件内容规范化与 middleware
- 沙箱产物快照与导出
- 技能虚拟路径守卫与镜像
- 消息流解析与交付判定工具函数
- `DeepAgentExecutor` 主类（`execute` / `createBackend`）

维护成本高，但当前不希望触碰执行流程。因此采用「只抽纯函数/工具模块」的方案 A。

## 目标

1. 将可独立理解的纯函数与辅助逻辑拆到 `deepagent-executor/` 目录。
2. 保持对外导入路径兼容：`./deepagent-executor.js` 仍可用。
3. 不改任何业务逻辑、提示词文案、守卫规则、测试断言。
4. `DeepAgentExecutor.execute` 内部流程本轮不拆（留给后续方案 B）。

## 非目标

- 不拆分 `execute` 内部阶段（createBackend / 流式处理 / 收尾交付）。
- 不调整 IPC、AppService、DockerSandboxBackend 契约。
- 不改测试用例内容（仅必要时调整 import，优先走兼容层避免改动）。
- 不引入新依赖、不改运行时配置。

## 目录结构

```
src/main/services/deepagent-executor/
  types.ts                 # 命令执行后端等内部共享类型
  runtime-environment.ts   # 全局 Python/Node 探测、依赖清单、环境变量、工作区环境守卫
  gateway-content.ts       # normalizeGatewayImageContent + 相关 middleware
  path-utils.ts            # stripThinking / 沙箱路径规范化 / 宿主机路径脱敏
  workspace-artifacts.ts   # 快照、原子写、沙箱产物导出
  skill-paths.ts           # 技能虚拟路径守卫、镜像技能到 backend
  delivery-guards.ts       # requiresFileWrite / 视频交付 / 技能配置问题描述等
  message-stream.ts        # extractMessages、tool call chunk 等流式解析（仅被类使用）
  executor.ts              # DeepAgentExecutor 类（含 createBackend / execute）
  index.ts                 # 对外 barrel：再导出类 + 现有全部 public export

src/main/services/deepagent-executor.ts
  # 薄兼容层：export * from './deepagent-executor/index.js'
```

## 模块边界与迁移映射

| 新文件 | 迁入内容（按现有职责） | 导出策略 |
|---|---|---|
| `types.ts` | `CommandExecutionResult`、`CommandExecutionBackend`、Docker 类型守卫等共享类型 | 内部为主；需要时 re-export |
| `runtime-environment.ts` | `getWorkspaceRuntimeProvisioningBlockReason`、guard 安装、probe/install、`inspectRuntimeAvailability`、`buildHostExecutionEnvironment`、包清单探测 | 保持现有 `export` |
| `gateway-content.ts` | `normalizeGatewayImageContent`、`normalizeGatewayImageMiddleware`、`hideTaskToolMiddleware`（若仅 executor 用可非 export） | 保持现有 `export` |
| `path-utils.ts` | `stripThinkingContent`、`normalizeSandboxOutputPaths`、`sanitizeUnexportedHostPaths` 及驱动器路径辅助 | 保持现有 `export` |
| `workspace-artifacts.ts` | 工作区文件锁、原子写、本地/沙箱快照、`exportSandboxOutputsToWorkspace`、`FileChange` 等 | 保持现有 `export` |
| `skill-paths.ts` | 全局技能根目录、虚拟路径守卫、`mirrorSkillIntoBackend` / remote 镜像 | 内部为主 |
| `delivery-guards.ts` | `isPlanApprovalMessage`、`requiresFileWrite`、视频交付判定、`describeSkillConfigurationIssue` 等 | 保持现有 `export` |
| `message-stream.ts` | `extractMessages`、tool call chunk 读取、tool result 识别等 | 内部，供 `executor.ts` 使用 |
| `executor.ts` | `DeepAgentExecutor` 类及仅类使用的局部辅助（如 serialize/deserialize tool result、abort 辅助、model API 选择） | `export class DeepAgentExecutor` |
| `index.ts` | 聚合再导出，保证测试与运行时现有符号仍可从入口拿到 | public API 稳定 |

## 兼容性策略

1. 保留 `src/main/services/deepagent-executor.ts` 作为薄 re-export，避免改动：
   - `src/main/services/agent-runtime-service.ts`
   - `src/main/services/deepagent-executor.test.ts`
2. 所有当前 `export` 的函数/类型/类，必须从兼容层可导入，符号名不变。
3. 未导出的内部函数按模块内聚迁移，不额外扩大 public API。

## 实施约束

1. **纯搬迁**：优先剪切粘贴 + 修正 import；禁止顺手改逻辑。
2. **中文注释**：新文件保留原有中文注释；新增说明性注释用中文。
3. **不改 UI**：仅主进程服务层文件。
4. **循环依赖**：`executor.ts` 可依赖各 helper；helper 之间尽量单向依赖（`types` ← 其他模块；`path-utils` 可被 artifacts 使用）。若出现环，提取共享片段到 `types.ts` 或更小公共模块。
5. **验证**：
   - 运行 `pnpm exec tsc -p tsconfig.test.json`（或项目既有测试编译方式）
   - 运行相关 `node --test .tmp-tests/.../deepagent-executor.test.js`
   - 用户未要求时不跑 `lint` / `package` / `make`

## 风险与缓解

| 风险 | 缓解 |
|---|---|
| 漏导出导致测试/运行时 import 失败 | `index.ts` 对照原文件 export 清单做核对 |
| 模块间循环依赖 | 先拆叶子模块，再迁类；编译期发现即调整 |
| 剪切时误改逻辑 | 不做行为级 diff；测试全绿即视为通过 |
| 文件路径在 Windows 下的相对 import | 统一使用 `.js` 扩展名的 ESM 相对路径（与仓库现状一致） |

## 验收标准

1. 原 `deepagent-executor.ts` 变为薄兼容层（或极短 re-export）。
2. `deepagent-executor/` 下按上表拆分，单文件职责可读。
3. 现有 `deepagent-executor.test.ts` 无需改断言即可通过（import 路径可不变）。
4. `agent-runtime-service.ts` 仍可从原路径导入 `DeepAgentExecutor`。
5. 无功能性行为变更（提示词、守卫文案、导出规则保持一致）。

## 后续可选（本轮不做）

方案 B：再拆 `DeepAgentExecutor` 内部阶段（backend 创建、流式事件处理、交付收尾）为协作模块。
