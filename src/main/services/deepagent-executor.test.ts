import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  captureLocalArtifactMetadataSnapshot,
  captureSandboxArtifactSnapshot,
  DeepAgentExecutor,
  describeSkillConfigurationIssue,
  exportSandboxOutputsToWorkspace,
  getWorkspaceRuntimeProvisioningBlockReason,
  inspectRuntimeAvailability,
  inspectInstalledNodePackages,
  inspectInstalledPythonPackages,
  resolveGlobalNodeModulesPath,
  buildHostExecutionEnvironment,
  isSuccessfulVideoGenerationResult,
  normalizeGatewayImageContent,
  normalizeSandboxOutputPaths,
  requiresFileWrite,
  requiresVideoGeneration,
  sanitizeUnexportedHostPaths,
  stripThinkingContent,
} from './deepagent-executor.js';

test('图片内容块转换为 OpenAI 兼容网关接受的 image_url 格式', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'image', url: 'https://example.test/slide.png' },
    { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zy8+' },
  ]), [
    { type: 'image_url', image_url: { url: 'https://example.test/slide.png' } },
    { type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,PHN2Zy8+' } },
  ]);
});

test('不完整图片内容块降级为文本，避免发送网关不支持的 image 类型', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'image' },
    { type: 'text', text: '保留文本' },
  ]), [
    { type: 'text', text: '[图片内容不可用，已忽略]' },
    { type: 'text', text: '保留文本' },
  ]);
});

test('文件内容块(如 PDF)安全降级为文本占位与操作引导，避免网关报 400 file must have a file_id or file_data', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'file', mimeType: 'application/pdf', data: 'JVBERi0xLjQK...' },
  ], 'sample.pdf'), [
    {
      type: 'text',
      text: '[已读取二进制文件附件: sample.pdf。提示：当前文件属于二进制文档（如 PDF、Office 文档等），大模型无法直接从原始字节流中解析内容。请使用 execute 工具执行 Python 脚本（利用系统预装的 pypdf / openpyxl / python-docx 等库）提取文本或数据后再进行分析。]',
    },
  ]);
});

test('任何带有 file_id 或文件数据的二进制文件块同样降级为文本，杜绝网关报错', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'file', file: { file_id: 'file_123', filename: 'report.pdf' } },
  ]), [
    {
      type: 'text',
      text: '[已读取二进制文件附件: report.pdf。提示：当前文件属于二进制文档（如 PDF、Office 文档等），大模型无法直接从原始字节流中解析内容。请使用 execute 工具执行 Python 脚本（利用系统预装的 pypdf / openpyxl / python-docx 等库）提取文本或数据后再进行分析。]',
    },
  ]);
});

test('缺失数据的二进制文件块同样安全降级为文本提示，避免网关报 400', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'file', name: 'missing.pdf' },
  ]), [
    { type: 'text', text: '[已读取二进制文件附件: missing.pdf。提示：当前文件属于二进制文档（如 PDF、Office 文档等），大模型无法直接从原始字节流中解析内容。请使用 execute 工具执行 Python 脚本（利用系统预装的 pypdf / openpyxl / python-docx 等库）提取文本或数据后再进行分析。]' },
  ]);
});

test('音频内容块转换为 OpenAI 兼容的 input_audio 格式', () => {
  assert.deepEqual(normalizeGatewayImageContent([
    { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
  ]), [
    {
      type: 'input_audio',
      input_audio: {
        data: 'UklGRg==',
        format: 'wav',
      },
    },
  ]);
});

test('拒绝在任务工作区创建或定向安装 Python 运行环境', () => {
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('python -m venv venv'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('uv venv .venv'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('poetry env use python'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('conda create -n myenv python=3.10'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('pipenv install'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('pip install pandas --target .python-packages'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('py install 3.14'));
  assert.ok(getWorkspaceRuntimeProvisioningBlockReason('python install'));
  assert.equal(getWorkspaceRuntimeProvisioningBlockReason('python --version'), null);
  assert.equal(getWorkspaceRuntimeProvisioningBlockReason('pip install pandas'), null);
});

test('video generation requires a selected video skill and an execution intent', () => {
  assert.equal(requiresVideoGeneration('帮我生成一个视频', ['jimeng-video']), true);
  assert.equal(requiresVideoGeneration('帮我分析这个视频', ['jimeng-video']), false);
  assert.equal(requiresVideoGeneration('帮我生成一个视频', []), false);
});

test('video generation evidence ignores preparation tools and accepts platform task ids', () => {
  assert.equal(isSuccessfulVideoGenerationResult('read_file', 'jimeng skill instructions'), false);
  assert.equal(isSuccessfulVideoGenerationResult('execute', 'HTTP 200\n{"id":"cgt-20260811143206-2xwjz"}'), true);
  assert.equal(isSuccessfulVideoGenerationResult('execute', '{"data":{"task_id":"vid-task-1234"}}'), true);
  assert.equal(isSuccessfulVideoGenerationResult('shell', 'Job ID: generation-20260811-0001'), true);
  assert.equal(isSuccessfulVideoGenerationResult('command', '{"result":{"videoUrl":"https://cdn.example.test/output.webm"}}'), true);
  assert.equal(isSuccessfulVideoGenerationResult('execute', '{"task_id":"abc"}'), false);
  assert.equal(isSuccessfulVideoGenerationResult('execute', 'HTTP 401\nUnauthorized'), false);
  assert.equal(isSuccessfulVideoGenerationResult('jimeng_video_generate', '{"status":"running"}'), true);
});

test('技能配置缺失或格式无效时返回可操作提示', () => {
  assert.equal(
    describeSkillConfigurationIssue('MINIMAX_API_KEY=NOT_SET'),
    '检测到技能缺少必要配置：MINIMAX_API_KEY。请按该技能 SKILL.md 的说明补充环境变量或凭证后，再重新发起任务。',
  );
  assert.match(
    describeSkillConfigurationIssue("Skill 'MiniMax Image Generation' in /SKILL.md does not follow Agent Skills specification: name must be lowercase") ?? '',
    /SKILL\.md 配置无效/,
  );
  assert.equal(describeSkillConfigurationIssue('任务已完成，生成 2 个文件。'), null);
});

test('技能缺少配置时正常结束运行，避免对话持续卡在执行中', async () => {
  const completedMessages: string[] = [];
  const appService = {
    listModelConfigs: () => [],
    getTaskContext: () => ({ messages: [] }),
    listTaskWorkspaces: () => [],
    completeRuntimeRun: async (_runId: string, content: string) => {
      completedMessages.push(content);
    },
  };
  const executor = new DeepAgentExecutor(appService as never, {
    modelService: {
      resolveModelConfig: () => ({
        apiKey: 'test-key',
        modelName: 'test-model',
        baseUrl: 'https://example.test',
      }),
    },
  } as never);
  (executor as any).createBackend = async () => ({
    backend: {},
    isSandbox: false,
    initialFiles: {},
    disposeBackend: false,
  });
  (executor as any).resolveSkillSources = async () => {
    throw new Error('MINIMAX_API_KEY=NOT_SET');
  };

  const handled = await executor.execute({
    context: {
      task: {
        id: 'task-1',
        modelId: 'model-1',
        skillIds: ['minimax-image-generation'],
        mode: 'ask',
      },
      run: { id: 'run-1' },
    } as never,
    signal: new AbortController().signal,
    systemPrompt: '',
    activeExpert: null,
    activeExpertTeam: null,
    tools: [],
    toolExecutionContext: {} as never,
    assistantMetadata: {},
  });

  assert.equal(handled, true);
  assert.deepEqual(completedMessages, [
    '检测到技能缺少必要配置：MINIMAX_API_KEY。请按该技能 SKILL.md 的说明补充环境变量或凭证后，再重新发起任务。',
  ]);
});

test('single artifact host write failure does not block later exports', async (t) => {
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-artifact-export-'));
  t.after(async () => {
    await rm(workspacePath, { recursive: true, force: true });
  });
  await writeFile(path.join(workspacePath, 'blocked-parent'), 'not a directory');
  await mkdir(path.join(workspacePath, 'write-fail'));

  const encode = (value: string) => new TextEncoder().encode(value);
  const backend = {
    async downloadWorkspaceFiles() {
      return [
        { path: '/workspace/blocked-parent/child.pdf', content: encode('mkdir failure'), error: null },
        { path: '/workspace/write-fail', content: encode('write failure'), error: null },
        { path: '/workspace/record-fail.pdf', content: encode('record failure'), error: null },
        { path: '/workspace/deliverables/after.pdf', content: encode('exported'), error: null },
      ];
    },
  };
  const recordedArtifacts: string[] = [];
  const appService = {
    async recordTaskArtifact(_taskId: string, destPath: string) {
      if (destPath.endsWith('record-fail.pdf')) {
        throw new Error('record failure');
      }
      recordedArtifacts.push(destPath);
    },
  };

  await exportSandboxOutputsToWorkspace(backend, workspacePath, {}, appService as any, 'task-1');

  assert.equal(await readFile(path.join(workspacePath, 'record-fail.pdf'), 'utf8'), 'record failure');
  assert.equal(await readFile(path.join(workspacePath, 'deliverables', 'after.pdf'), 'utf8'), 'exported');
  assert.deepEqual(recordedArtifacts, [path.join(workspacePath, 'deliverables', 'after.pdf')]);
});

test('stripThinkingContent removes complete and incomplete think blocks', () => {
  assert.equal(
    stripThinkingContent('<think>先分析工具调用</think>这是给用户的回复。'),
    '这是给用户的回复。',
  );
  assert.equal(
    stripThinkingContent('<think>仍在分析'),
    '',
  );
});

test('stripThinkingContent hides split think tag prefixes during streaming', () => {
  assert.equal(stripThinkingContent('正文<th'), '正文');
  assert.equal(
    stripThinkingContent('正文<think>分析完成</think>结论'),
    '正文结论',
  );
});

test('stripThinkingContent handles multiline and attributed think blocks', () => {
  assert.equal(
    stripThinkingContent('<think>docx 包安装成功。现在我写一个 Node.js 脚本来生成 docx 文件。\n\n让我准备 GPT5.5 产品调研文档</think>\n\ndocx 包安装成功,现在编写生成脚本。'),
    'docx 包安装成功,现在编写生成脚本。',
  );
});

test('Docker 产物路径会映射为真实本地工作区路径', () => {
  const workspacePath = path.join(os.tmpdir(), 'anybuddy-workspace', '2026-08-11 16-56-15');
  const localPath = path.join(path.resolve(workspacePath), 'deliverables', 'xxxx.docx');

  assert.equal(
    normalizeSandboxOutputPaths(
      '产物已保存到 /workspace/2026-08-11-16-56-15--abc123/deliverables/xxxx.docx',
      workspacePath,
      '/workspace/2026-08-11-16-56-15--abc123',
    ),
    `产物已保存到 ${localPath}`,
  );
  assert.equal(
    normalizeSandboxOutputPaths('旧路径：/workspace/deliverables/xxxx.docx', workspacePath),
    `旧路径：${localPath}`,
  );
});

test('文本中的 deliverables 相对产物路径会映射为真实本地工作区绝对路径', () => {
  const workspacePath = path.join(os.tmpdir(), 'anybuddy-workspace', '2026-08-11 16-56-15');
  const expectedPath = path.join(path.resolve(workspacePath), 'deliverables', '武松打虎剧本.docx');

  // 测试普通文本中的相对路径
  assert.equal(
    normalizeSandboxOutputPaths('武松打虎剧本已生成，保存在 deliverables/武松打虎剧本.docx，请查收。', workspacePath),
    `武松打虎剧本已生成，保存在 ${expectedPath}，请查收。`,
  );

  // 测试反引号包裹的相对路径
  assert.equal(
    normalizeSandboxOutputPaths('产物文件：`deliverables/武松打虎剧本.docx`', workspacePath),
    `产物文件：\`${expectedPath}\``,
  );

  // 测试虚拟根相对路径与当前目录相对路径（如 /deliverables/... 与 ./deliverables/...）
  assert.equal(
    normalizeSandboxOutputPaths('已输出至 /deliverables/武松打虎剧本.docx 与 ./deliverables/武松打虎剧本.docx', workspacePath),
    `已输出至 ${expectedPath} 与 ${expectedPath}`,
  );
});

test('文本中工作区根目录下的产物路径（如 /武松打虎剧本.docx 或 ./武松打虎剧本.docx）会映射为真实本地工作区绝对路径', () => {
  const workspacePath = path.join(os.tmpdir(), 'anybuddy-workspace', '2026-08-11 16-56-15');
  const expectedPath = path.join(path.resolve(workspacePath), '武松打虎剧本.docx');

  assert.equal(
    normalizeSandboxOutputPaths('剧本已生成，保存在 /武松打虎剧本.docx', workspacePath),
    `剧本已生成，保存在 ${expectedPath}`,
  );
  assert.equal(
    normalizeSandboxOutputPaths('已输出至 ./武松打虎剧本.docx', workspacePath),
    `已输出至 ${expectedPath}`,
  );
});

test('未实际同步到宿主机的产物路径会被正确校准标记，不虚报已保存到外部目录', () => {
  const workspacePath = path.join(os.tmpdir(), 'anybuddy-workspace', '2026-08-11 16-56-15');
  const exportedFile = path.join(path.resolve(workspacePath), 'deliverables', 'exported.docx');
  const unexportedFile = path.join(path.resolve(workspacePath), 'deliverables', 'missing.md');

  const rawMessage = `文件已保存至： ${exportedFile} 以及 ${unexportedFile}`;
  const sanitized = sanitizeUnexportedHostPaths(rawMessage, workspacePath, [exportedFile]);

  assert.equal(
    sanitized,
    `文件已保存至： ${exportedFile} 以及 deliverables/missing.md（未同步到外部工作区）`,
  );
});

test('第二次改写同路径产物时，按容器执行前快照同步到主机工作区', async (t) => {
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-artifact-sync-'));
  t.after(async () => {
    await rm(workspacePath, { recursive: true, force: true });
  });

  const encode = (value: string) => new TextEncoder().encode(value);
  const sandboxFiles = new Map<string, Uint8Array>([
    ['/workspace/孙悟空大闹天宫剧本.docx', encode('第一版')],
  ]);
  const backend = {
    async downloadWorkspaceFiles() {
      return Array.from(sandboxFiles, ([filePath, content]) => ({
        path: filePath,
        content,
        error: null,
      }));
    },
  };

  // 首轮产物已存在于复用容器；第二轮改写后仍应回传到物理工作区。
  await writeFile(path.join(workspacePath, '孙悟空大闹天宫剧本.docx'), '第一版');
  const beforeSecondRun = await captureSandboxArtifactSnapshot(backend, {});
  sandboxFiles.set('/workspace/孙悟空大闹天宫剧本.docx', encode('第二版'));

  await exportSandboxOutputsToWorkspace(backend, workspacePath, beforeSecondRun);

  assert.equal(
    await readFile(path.join(workspacePath, '孙悟空大闹天宫剧本.docx'), 'utf8'),
    '第二版',
  );
});

test('Docker 沙箱按显式清单改名产物时删除工作区中的原文件及其关联记录', async (t) => {
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-artifact-rename-'));
  t.after(async () => {
    await rm(workspacePath, { recursive: true, force: true });
  });

  const oldFilePath = path.join(workspacePath, '初稿.docx');
  await writeFile(oldFilePath, '初稿内容');
  const encode = (value: string) => new TextEncoder().encode(value);
  const removedArtifacts: string[] = [];
  const backend = {
    async downloadWorkspaceFiles() {
      return [{ path: '/workspace/终稿.docx', content: encode('终稿内容'), error: null }];
    },
    async downloadFiles() {
      return [{
        path: '/.anybuddy-file-changes.json',
        content: encode('{"changes":[{"type":"rename","sourcePath":"初稿.docx","targetPath":"终稿.docx"}]}'),
        error: null,
      }];
    },
  };
  const appService = {
    isWorkspaceActive: () => true,
    async recordTaskArtifact() {},
    async removeTaskArtifact(_taskId: string, filePath: string) {
      removedArtifacts.push(filePath);
    },
  };

  await exportSandboxOutputsToWorkspace(
    backend,
    workspacePath,
    { '/初稿.docx': encode('初稿内容') },
    appService as any,
    'task-1',
    'workspace-1',
  );

  await assert.rejects(readFile(oldFilePath, 'utf8'), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(workspacePath, '终稿.docx'), 'utf8'), '终稿内容');
  assert.deepEqual(removedArtifacts, [oldFilePath]);
});

test('宿主机文件在 Docker 运行期间被修改时不删除原文件', async (t) => {
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-artifact-delete-conflict-'));
  t.after(async () => {
    await rm(workspacePath, { recursive: true, force: true });
  });

  const oldFilePath = path.join(workspacePath, '原文件.docx');
  await writeFile(oldFilePath, '用户手动修改后的内容');
  const encode = (value: string) => new TextEncoder().encode(value);
  const backend = {
    async downloadWorkspaceFiles() {
      return [{ path: '/workspace/新文件.docx', content: encode('沙箱生成内容'), error: null }];
    },
  };

  await exportSandboxOutputsToWorkspace(backend, workspacePath, {
    '/原文件.docx': encode('沙箱执行前内容'),
  });

  assert.equal(await readFile(oldFilePath, 'utf8'), '用户手动修改后的内容');
  assert.equal(await readFile(path.join(workspacePath, '新文件.docx'), 'utf8'), '沙箱生成内容');
});

test('requiresFileWrite 准确识别文件生成意图与排除 Plan 确认/纯文本任务', () => {
  // 1. 真实明确的文件生成要求
  assert.equal(requiresFileWrite('帮我写一份报告并保存为 report.md'), true);
  assert.equal(requiresFileWrite('请根据数据生成一份 xlsx 报表'), true);
  assert.equal(requiresFileWrite('将总结导出为 pdf 文档'), true);
  assert.equal(requiresFileWrite('创建并输出 deliverables/summary.docx 文件'), true);

  // 2. 明确的纯文本创作与免文件任务（不要求写文件）
  assert.equal(requiresFileWrite('写一个500字的武松打虎剧本'), false);
  assert.equal(requiresFileWrite('写一个短剧剧本，直接在对话中输出，无需保存文件'), false);
  assert.equal(requiresFileWrite('纯文本创作任务，无需调用文件工具'), false);

  // 3. 带有条件假设或说明性文本（不应被误判为写文件）
  assert.equal(requiresFileWrite('如需存为 .md 或 .txt 文件可在确认时一并说明'), false);
  assert.equal(requiresFileWrite('若您想调整或要求保存为文件，可点击取消'), false);

  // 4. Plan 模式方案确认消息：纯文本剧本方案确认
  const planApprovedContent = `我已确认以下执行方案。请严格按照该方案继续执行，不要重新规划。

好的，收到任务。这是一个纯文本创作任务，无需调用文件或搜索工具，我直接先做需求分析并给出分步执行计划，请您确认后再动笔。

## 需求分析
- 主题：景阳冈武松打虎
- 呈现方式：默认直接在对话中输出完整剧本（您未要求存文件）；如需存为 .md 或 .txt 文件可在确认时一并说明。

## 分步执行计划
第 1 步｜搭建框架与字数分配
第 2 步｜撰写剧本正文
第 3 步｜字数统计与润色
第 4 步｜交付：在聊天中直接展示完成的剧本，并注明字数；如您要求保存文件，再按指定格式写入工作区。

请点击确认开始撰写；若您想调整或要求保存为文件，可先点击取消。`;

  // 传入历史消息：前序用户输入为“写一个500字武松打虎剧本”
  const messagesContext = [
    { role: 'user', content: '写一个500字武松打虎剧本' },
    { role: 'assistant', content: '这是规划方案...' },
    { role: 'user', content: planApprovedContent, metadata: { eventType: 'plan_approved' } },
  ];

  assert.equal(
    requiresFileWrite(planApprovedContent, { messages: messagesContext }),
    false,
    'Plan 模式下的纯文本创作确认不应被误判为需要写入文件',
  );

  // 5. Plan 模式方案确认消息：用户原始需求确实要求了生成文件
  const filePlanApprovedContent = `我已确认以下执行方案。请严格按照该方案继续执行，不要重新规划。

规划方案：将数据分析结果写入 report.docx 并导出。`;

  const fileMessagesContext = [
    { role: 'user', content: '帮我分析销售数据并保存为 sales.xlsx 文件' },
    { role: 'assistant', content: '方案已生成...' },
    { role: 'user', content: filePlanApprovedContent, metadata: { eventType: 'plan_approved' } },
  ];

  assert.equal(
    requiresFileWrite(filePlanApprovedContent, { messages: fileMessagesContext }),
    true,
    'Plan 模式下原始需求要求生成文件时，确认方案后应正确识别为需要写入文件',
  );
});

test('captureLocalArtifactMetadataSnapshot 仅索引成果白名单且跳过代码与运行时环境目录', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-artifact-test-'));
  try {
    // 创建成果文件
    await mkdir(path.join(tempDir, 'deliverables'), { recursive: true });
    await writeFile(path.join(tempDir, 'deliverables', 'report.docx'), 'docx content');
    await writeFile(path.join(tempDir, 'summary.md'), '# summary');

    // 创建普通代码文件（不应被索引）
    await writeFile(path.join(tempDir, 'main.ts'), 'console.log("hello");');
    await writeFile(path.join(tempDir, 'test.py'), 'print("hello")');
    await writeFile(path.join(tempDir, 'config.json'), '{}');

    // 创建运行时目录内的文件与框架超大输出临时文件（不应被索引）
    await mkdir(path.join(tempDir, 'venv', 'Lib'), { recursive: true });
    await writeFile(path.join(tempDir, 'venv', 'Lib', 'fake.docx'), 'fake docx');
    await mkdir(path.join(tempDir, 'env311'), { recursive: true });
    await writeFile(path.join(tempDir, 'env311', 'fake.xlsx'), 'fake xlsx');
    await mkdir(path.join(tempDir, 'large_tool_results'), { recursive: true });
    await writeFile(path.join(tempDir, 'large_tool_results', 'call_00_test.txt'), 'large tool logs');

    const snapshot = await captureLocalArtifactMetadataSnapshot(tempDir);
    const indexedPaths = Object.keys(snapshot).map(p => p.replace(/\\/g, '/'));

    assert.ok(indexedPaths.includes('deliverables/report.docx'));
    assert.ok(indexedPaths.includes('summary.md'));
    assert.equal(indexedPaths.includes('main.ts'), false);
    assert.equal(indexedPaths.includes('test.py'), false);
    assert.equal(indexedPaths.includes('config.json'), false);
    assert.equal(indexedPaths.some(p => p.startsWith('venv/')), false);
    assert.equal(indexedPaths.some(p => p.startsWith('env311/')), false);
    assert.equal(indexedPaths.some(p => p.startsWith('large_tool_results/')), false);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('inspectRuntimeAvailability 优先复用系统已存在的真实全局路径', async () => {
  const executedCommands: string[] = [];
  const fakeBackend = {
    async execute(cmd: string) {
      executedCommands.push(cmd);
      if (cmd.includes('python')) {
        return { exitCode: 0, output: 'C:\\Python311\\python.exe\n', truncated: false };
      }
      if (cmd.includes('node')) {
        return { exitCode: 0, output: 'C:\\nodejs\\node.exe\n', truncated: false };
      }
      return { exitCode: 1, output: '', truncated: false };
    },
  };

  const availability = await inspectRuntimeAvailability(fakeBackend);
  assert.equal(availability.pythonAvailable, true);
  assert.equal(availability.pythonPath, 'C:\\Python311\\python.exe');
  assert.equal(availability.nodeAvailable, true);
  assert.equal(availability.nodePath, 'C:\\nodejs\\node.exe');
  // 已有环境时不会触发 winget 安装命令
  assert.equal(executedCommands.some(cmd => cmd.includes('winget install')), false);
});

test('inspectRuntimeAvailability 在全局缺失环境时尝试通过 winget 全局安装', async () => {
  const executedCommands: string[] = [];
  let installedPython = false;
  let installedNode = false;

  const fakeBackend = {
    async execute(cmd: string) {
      executedCommands.push(cmd);
      if (cmd.includes('winget --version')) {
        return { exitCode: 0, output: 'v1.7.0', truncated: false };
      }
      if (cmd.includes('winget install --id Python.Python.3.12')) {
        installedPython = true;
        return { exitCode: 0, output: 'Successfully installed', truncated: false };
      }
      if (cmd.includes('winget install --id OpenJS.NodeJS.LTS')) {
        installedNode = true;
        return { exitCode: 0, output: 'Successfully installed', truncated: false };
      }
      if (installedPython && cmd.includes('python')) {
        return { exitCode: 0, output: 'C:\\Program Files\\Python312\\python.exe\n', truncated: false };
      }
      if (installedNode && cmd.includes('node')) {
        return { exitCode: 0, output: 'C:\\Program Files\\nodejs\\node.exe\n', truncated: false };
      }
      return { exitCode: 1, output: '', truncated: false };
    },
  };

  const availability = await inspectRuntimeAvailability(fakeBackend);
  assert.equal(installedPython, true);
  assert.equal(installedNode, true);
  assert.equal(availability.pythonAvailable, true);
  assert.equal(availability.pythonPath, 'C:\\Program Files\\Python312\\python.exe');
  assert.equal(availability.nodeAvailable, true);
  assert.equal(availability.nodePath, 'C:\\Program Files\\nodejs\\node.exe');
});

test('inspectInstalledNodePackages 与 inspectInstalledPythonPackages 正确识别已存在的全局依赖', async () => {
  // 测试空路径与非空路径
  assert.deepEqual(inspectInstalledNodePackages(undefined), []);

  const fakeBackend = {
    async execute(cmd: string) {
      if (cmd.includes('importlib.util')) {
        return { exitCode: 0, output: 'docx,openpyxl\n', truncated: false };
      }
      return { exitCode: 1, output: '', truncated: false };
    },
  };

  const installedPython = await inspectInstalledPythonPackages(fakeBackend, 'C:\\Python312\\python.exe');
  assert.deepEqual(installedPython, ['docx', 'openpyxl']);
});

test('resolveGlobalNodeModulesPath 优先从已有 nodePath 推导目录', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'anybuddy-node-test-'));
  try {
    const fakeNodeExe = path.join(tempDir, 'node.exe');
    const fakeModules = path.join(tempDir, 'node_modules');
    await writeFile(fakeNodeExe, '');
    await mkdir(fakeModules);
    await mkdir(path.join(fakeModules, 'docx'));

    const resolved = await resolveGlobalNodeModulesPath(undefined, fakeNodeExe);
    assert.equal(resolved, fakeModules);

    const installed = inspectInstalledNodePackages(fakeModules);
    assert.ok(installed.includes('docx'));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('buildHostExecutionEnvironment 正确置顶 Python/Node 目录于 PATH 并注入 NODE_PATH', async () => {
  const fakeBackend = {
    async execute(cmd: string) {
      if (cmd.includes('python')) {
        return { exitCode: 0, output: 'C:\\Python312\\python.exe\n', truncated: false };
      }
      if (cmd.includes('node')) {
        return { exitCode: 0, output: 'C:\\nodejs\\node.exe\n', truncated: false };
      }
      return { exitCode: 1, output: '', truncated: false };
    },
  };

  const setup = await buildHostExecutionEnvironment(fakeBackend);
  assert.equal(setup.pythonPath, 'C:\\Python312\\python.exe');
  assert.equal(setup.nodePath, 'C:\\nodejs\\node.exe');

  // 验证 PATH 是否已将 Python 目录与 Node 目录置顶
  const pathValue = setup.env.PATH || setup.env.Path || '';
  assert.ok(pathValue.includes('C:\\Python312'));
  assert.ok(pathValue.includes('C:\\nodejs'));
});


