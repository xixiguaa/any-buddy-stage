# DeepAgentExecutor 模块拆分 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline) or superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 `deepagent-executor.ts`（约 3300 行）按职责拆到 `deepagent-executor/` 目录，保留根目录兼容入口，不改变任何运行时行为。

**Architecture:** 纯函数/工具迁入独立模块；`DeepAgentExecutor` 留在 `executor.ts`；`deepagent-executor.ts` 仅 `export *`；现有测试与 `agent-runtime-service` 的 import 路径不变。

**Tech Stack:** TypeScript ESM（相对路径带 `.js`）、现有 `node:test`、pnpm。

## Global Constraints

- 只搬迁，禁止改逻辑/提示词/守卫文案
- 不拆 `execute` 内部流程（方案 A）
- 不主动提交 git（除非用户另行要求）
- 不跑 `lint` / `package` / `make`
- 新代码保留中文注释

---

### Task 1: 创建叶子模块（types / runtime / gateway / path / delivery）

**Files:**
- Create: `src/main/services/deepagent-executor/types.ts`
- Create: `src/main/services/deepagent-executor/runtime-environment.ts`
- Create: `src/main/services/deepagent-executor/gateway-content.ts`
- Create: `src/main/services/deepagent-executor/path-utils.ts`
- Create: `src/main/services/deepagent-executor/delivery-guards.ts`

**Interfaces:**
- Produces: 原文件全部对应 `export` 符号名不变；内部类型 `CommandExecutionBackend` 等由 `types.ts` 导出供兄弟模块使用

- [x] **Step 1:** 从原文件剪切对应代码块到上述文件，补齐各文件 import
- [x] **Step 2:** 确认无循环依赖（types 不依赖其它 deepagent-executor 模块）

### Task 2: 创建 artifacts / skills / message-stream

**Files:**
- Create: `src/main/services/deepagent-executor/workspace-artifacts.ts`
- Create: `src/main/services/deepagent-executor/skill-paths.ts`
- Create: `src/main/services/deepagent-executor/message-stream.ts`

**Interfaces:**
- Consumes: `types`、`path-utils`（如需要）、`../../shared/constants.js`、`docker-sandbox-backend`
- Produces: `FileChange`、`captureSandboxArtifactSnapshot`、`exportSandboxOutputsToWorkspace`、技能守卫与镜像函数、流式消息解析函数

- [x] **Step 1:** 剪切并修正 import
- [x] **Step 2:** 导出 executor 需要的内部函数（`installWorkspaceSkillVirtualPathGuard`、`recordLocalWorkspaceOutputs` 等）

### Task 3: 迁入 executor + barrel + 兼容层

**Files:**
- Create: `src/main/services/deepagent-executor/executor.ts`
- Create: `src/main/services/deepagent-executor/index.ts`
- Modify: `src/main/services/deepagent-executor.ts` → 薄 `export * from './deepagent-executor/index.js'`

**Interfaces:**
- Consumes: Task 1–2 全部模块
- Produces: `DeepAgentExecutor` 及 index 再导出清单（与测试 import 对齐）

- [x] **Step 1:** 将类与仅类使用的辅助函数迁入 `executor.ts`
- [x] **Step 2:** `index.ts` 再导出全部原 public API
- [x] **Step 3:** 根文件改为兼容层

### Task 4: 验证

**Files:**
- Test: `src/main/services/deepagent-executor.test.ts`（不改断言）

- [x] **Step 1:** `pnpm exec tsc -p tsconfig.test.json`
- [x] **Step 2:** `node --test .tmp-tests/src/main/services/deepagent-executor.test.js`
- [x] **Step 3:** 确认 `agent-runtime-service.ts` 仍可解析 `DeepAgentExecutor`

## Spec coverage

| Spec 项 | Task |
|---|---|
| 目录结构与模块边界 | 1–3 |
| 兼容入口 | 3 |
| 不改行为 / 测试路径 | 3–4 |
| 不拆 execute 内部 | 3（类整体搬迁） |
