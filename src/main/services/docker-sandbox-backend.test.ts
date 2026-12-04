import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  isAllowedArtifactFile,
  isRuntimeEnvironmentDirectory,
  DockerSandboxBackend,
  resolveContainerWorkspacePath,
  resolveDockerWorkspaceDirectoryName,
  isDockerUnavailableError,
} from './docker-sandbox-backend.js';

test('artifact export only allows user delivery formats', () => {
  assert.equal(isAllowedArtifactFile('node_modules/example/package.json'), false);
  assert.equal(isAllowedArtifactFile('nested/node_modules/example/report.pdf'), false);
  assert.equal(isRuntimeEnvironmentDirectory('venv'), true);
  assert.equal(isRuntimeEnvironmentDirectory('.venv'), true);
  assert.equal(isRuntimeEnvironmentDirectory('python_env'), true);
  assert.equal(isRuntimeEnvironmentDirectory('env311'), true);
  assert.equal(isRuntimeEnvironmentDirectory('my_env'), true);
  assert.equal(isRuntimeEnvironmentDirectory('Lib'), true);
  assert.equal(isRuntimeEnvironmentDirectory('Scripts'), true);
  assert.equal(isRuntimeEnvironmentDirectory('Python'), true);
  assert.equal(isRuntimeEnvironmentDirectory('pythoncore-3.14-64'), true);
  assert.equal(isAllowedArtifactFile('venv/Lib/site-packages/README.md'), false);
  assert.equal(isAllowedArtifactFile('Python/LICENSE.txt'), false);
  assert.equal(isAllowedArtifactFile('Python/pythoncore-3.14-64/Doc/guide.md'), false);
  assert.equal(isAllowedArtifactFile('Python/_cache/last_welcome.txt'), false);
  assert.equal(isAllowedArtifactFile('python_env/notes.txt'), false);
  assert.equal(isAllowedArtifactFile('package.json'), false);
  assert.equal(isAllowedArtifactFile('package-lock.json'), false);
  assert.equal(isAllowedArtifactFile('pnpm-lock.yaml'), false);
  assert.equal(isAllowedArtifactFile('deliverables/report.pdf'), true);
  assert.equal(isAllowedArtifactFile('deliverables/REPORT.DOCX'), true);
  assert.equal(isAllowedArtifactFile('deliverables/slide.pptx'), true);
  assert.equal(isAllowedArtifactFile('deliverables/GPT-5.6产品调研报告.md'), true);
  assert.equal(isAllowedArtifactFile('deliverables/report.markdown'), true);
  assert.equal(isAllowedArtifactFile('deliverables/data.csv'), true);
  assert.equal(isAllowedArtifactFile('deliverables/notes.txt'), true);
  assert.equal(isAllowedArtifactFile('deliverables/data.json'), false);
  assert.equal(isAllowedArtifactFile('src/main.ts'), false);
  assert.equal(isAllowedArtifactFile('scripts/setup.js'), false);
  assert.equal(isAllowedArtifactFile('tools/generate.py'), false);
  assert.equal(isAllowedArtifactFile('styles/app.css'), false);
  assert.equal(isAllowedArtifactFile('config/agent.yaml'), false);
  assert.equal(isAllowedArtifactFile('large_tool_results/call_00_pRN8Qdw8Vcfwch0F8Ai63273.txt'), false);
  assert.equal(isAllowedArtifactFile('nested/large_tool_results/call_01.txt'), false);
});

test('local docker passes the upload script as one Docker argument', () => {
  const backend = new DockerSandboxBackend();
  const backendState = backend as any;
  backendState.containerId = 'sandbox-container';
  const script = 'while IFS="|" read -r encodedPath encodedContent; do echo "$encodedPath"; done';

  assert.deepEqual(backendState.buildDockerExecArgs(script, true), [
    'exec',
    '-i',
    '-w',
    '/workspace',
    'sandbox-container',
    'sh',
    '-lc',
    backendState.loadPersistentSkillEnvironment(script),
  ]);
});

test('virtual workspace paths resolve inside the Docker workspace', () => {
  const backend = new DockerSandboxBackend();
  const backendState = backend as any;

  assert.equal(
    backendState.toContainerWorkspacePath('/孙悟空大闹天宫剧本.md'),
    '/workspace/孙悟空大闹天宫剧本.md',
  );
  assert.equal(
    backendState.toContainerWorkspacePath('/workspace/孙悟空大闹天宫剧本.md'),
    '/workspace/孙悟空大闹天宫剧本.md',
  );
  assert.equal(backendState.toContainerWorkspacePath('/../escape.md'), null);
  assert.equal(backendState.toContainerWorkspacePath('//escape.md'), null);
});

test('每个工作区使用持久 Docker 工作区根目录', () => {
  const backend = new DockerSandboxBackend({ workspaceName: '武松打虎剧本' });
  const backendState = backend as any;
  backendState.containerId = 'sandbox-container';

  assert.equal(resolveContainerWorkspacePath('武松打虎剧本'), '/workspaces/武松打虎剧本');
  assert.equal(
    backendState.toContainerWorkspacePath('/剧本.md'),
    '/workspaces/武松打虎剧本/剧本.md',
  );
  assert.deepEqual(backendState.buildDockerExecArgs('pwd'), [
    'exec',
    '-w',
    '/workspaces/武松打虎剧本',
    'sandbox-container',
    'sh',
    '-lc',
    backendState.loadPersistentSkillEnvironment('pwd'),
  ]);
  assert.throws(() => resolveContainerWorkspacePath('../other'));
});

test('workspace id 直接作为持久 Docker 工作区目录名', () => {
  const firstDirectory = resolveDockerWorkspaceDirectoryName('同名剧本', 'workspace-first-id');
  const secondDirectory = resolveDockerWorkspaceDirectoryName('同名剧本', 'workspace-second-id');

  assert.equal(firstDirectory, 'workspace-first-id');
  assert.equal(secondDirectory, 'workspace-second-id');
  assert.notEqual(firstDirectory, secondDirectory);
  assert.equal(
    resolveContainerWorkspacePath('同名剧本', 'workspace-first-id'),
    `/workspaces/${firstDirectory}`,
  );
  assert.equal(
    resolveContainerWorkspacePath('同名剧本', 'workspace-first-id', 'task-1'),
    `/workspaces/${firstDirectory}/tasks/task-1`,
  );
});

test('技能 Key 写入共享 env 并在每个 workspace 命令前加载', () => {
  const backend = new DockerSandboxBackend({
    workspaceName: '共享凭证工作区',
    workspaceId: 'shared-credential-workspace',
  });
  const command = (backend as any).loadPersistentSkillEnvironment('printenv MINIMAX_API_KEY');

  assert.match(command, /export ANYBUDDY_SKILL_ENV_DIRECTORY='\/workspaces\/_shared\/env'/);
  assert.match(command, /cat > '\/tmp\/anybuddy-bin\/anybuddy-set-env' <<'EOF'/);
  assert.match(command, /target="\$directory\/\$key\.env"/);
  assert.match(command, /for env_directory in '\/workspaces\/_shared\/env' '\/workspaces\/shared-credential-workspace\/env'; do/);
  assert.match(command, /for env_file in "\$env_directory"\/\*\.env; do/);
});

test('启动预热时只迁移共享 env 中不存在的旧凭证文件', () => {
  const backend = new DockerSandboxBackend();
  const migrationCommand = (backend as any).createLegacySkillEnvironmentMigrationScript();

  assert.match(migrationCommand, /for workspace_env_directory in '\/workspaces'\/\*\/env; do/);
  assert.match(migrationCommand, /case "\$variable_name" in "" \| \[0-9\]\* \| \*\[!A-Za-z0-9_\]\*\) continue ;; esac/);
  assert.match(migrationCommand, /\[ -f "\$target" \] && continue/);
  assert.match(migrationCommand, /chmod 600 "\$target"/);
});

test('工作区兼容旧 /workspace 路径并统一为虚拟路径', () => {
  const backend = new DockerSandboxBackend({
    workspaceName: '武松打虎剧本',
    workspaceId: 'workspace-path-normalization',
  });
  const backendState = backend as any;
  const workspaceRoot = backend.getContainerWorkspaceRoot();

  assert.equal(backend.normalizeWorkspaceVirtualPath('/workspace/剧本.md'), '/剧本.md');
  assert.equal(backend.normalizeWorkspaceVirtualPath('/剧本.md'), '/剧本.md');
  assert.equal(
    backendState.toContainerWorkspacePath('/workspace/剧本.md'),
    `${workspaceRoot}/剧本.md`,
  );
});

test('Shell 命令兼容旧工作区路径且允许工具使用临时绝对路径', () => {
  const backend = new DockerSandboxBackend({
    workspaceName: '武松打虎剧本',
    workspaceId: 'workspace-shell-boundary',
  });
  const backendState = backend as any;
  const workspaceRoot = backend.getContainerWorkspaceRoot();

  assert.doesNotThrow(() => backendState.normalizeShellCommand('printf ok > deliverables/result.md'));
  assert.doesNotThrow(() => backendState.normalizeShellCommand(`cat '${workspaceRoot}/input.md'`));
  assert.equal(
    backendState.normalizeShellCommand('cat /workspace/shared.md'),
    `cat ${workspaceRoot}/shared.md`,
  );
  assert.equal(
    backendState.normalizeShellCommand('printf temp > /tmp/shared.md'),
    'printf temp > /tmp/shared.md',
  );
  assert.equal(
    backendState.normalizeShellCommand('cat /.system-skill-cache/my-skill/SKILL.md'),
    `cat ${workspaceRoot}/skills/my-skill/SKILL.md`,
  );
  assert.match(
    backendState.normalizeShellCommand(`find -L ${workspaceRoot} -maxdepth 1 -not -path ${workspaceRoot}`),
    /timeout 10s sh -lc .*find -P/,
  );

  const spacedBackend = new DockerSandboxBackend({
    workspaceName: '带 空格的剧本',
    workspaceId: 'workspace-with-spaces',
  });
  const spacedBackendState = spacedBackend as any;
  assert.doesNotThrow(() => spacedBackendState.normalizeShellCommand(
    `cat '${spacedBackend.getContainerWorkspaceRoot()}/input file.md'`,
  ));
});

test('内置 ls 将虚拟根目录映射到当前 Docker 工作区', async () => {
  const backend = new DockerSandboxBackend({
    workspaceName: '武松打虎剧本',
    workspaceId: 'workspace-ls-root',
  });
  const workspaceRoot = backend.getContainerWorkspaceRoot();
  const commands: string[] = [];

  // BaseSandbox.ls 通过 execute 调用 POSIX find/stat；返回失败结果即可验证目标路径。
  (backend as any).execute = async (command: string) => {
    commands.push(command);
    return { output: 'path is not available', exitCode: 1, truncated: false };
  };

  await backend.ls('/');
  await backend.ls('/workspace');

  assert.equal(commands.length, 2);
  assert.equal(commands.every(command => command.includes(workspaceRoot)), true);
});

test('uploadFiles maps virtual paths to the Docker workspace before transfer', async () => {
  const backend = new DockerSandboxBackend();
  const backendState = backend as any;
  backendState.containerId = 'sandbox-container';
  const inputChunks: string[] = [];
  backendState.ensureContainer = async () => {};
  backendState.runDocker = async (_args: string[], writeInput?: (stream: any) => Promise<void>) => {
    await writeInput?.({
      destroyed: false,
      write(chunk: string) {
        inputChunks.push(chunk);
        return true;
      },
    });
    const encodedPath = inputChunks[0].split('|')[0];
    return { stdout: 'OK|' + encodedPath + '\n', stderr: '', exitCode: 0, truncated: false };
  };

  const response = await backend.uploadFiles([
    ['/孙悟空大闹天宫剧本.md', new Uint8Array(Buffer.from('剧本内容'))],
  ]);

  const [encodedPath] = inputChunks[0].split('|');
  assert.equal(Buffer.from(encodedPath, 'base64').toString(), '/workspace/孙悟空大闹天宫剧本.md');
  assert.deepEqual(response, [{ path: '/孙悟空大闹天宫剧本.md', error: null }]);
});

test('downloadFiles keeps DeepAgents large tool result paths at the container root', async () => {
  const backend = new DockerSandboxBackend({ workspaceName: 'large-tool-result-workspace' });
  const backendState = backend as any;
  const inputChunks: string[] = [];
  const largeToolResultPath = '/large_tool_results/call_00_aquJALanrCQvTwHgCNFv8414.txt';
  backendState.containerId = 'sandbox-container';
  backendState.ensureContainer = async () => {};
  backendState.runDocker = async (_args: string[], writeInput?: (stream: any) => Promise<void>) => {
    await writeInput?.({
      destroyed: false,
      write(chunk: string) {
        inputChunks.push(chunk);
        return true;
      },
    });
    const encodedPath = inputChunks[0].trim();
    return {
      stdout: `OK|${encodedPath}|${Buffer.from('large tool result').toString('base64')}\n`,
      stderr: '',
      exitCode: 0,
      truncated: false,
    };
  };

  const response = await backend.downloadFiles([largeToolResultPath]);

  assert.equal(Buffer.from(inputChunks[0].trim(), 'base64').toString(), largeToolResultPath);
  assert.deepEqual(response, [{
    path: largeToolResultPath,
    content: new Uint8Array(Buffer.from('large tool result')),
    error: null,
  }]);
});

test('uploadFiles keeps DeepAgents large tool result paths at the container root', async () => {
  const backend = new DockerSandboxBackend({ workspaceName: 'large-tool-result-workspace' });
  const backendState = backend as any;
  const inputChunks: string[] = [];
  const largeToolResultPath = '/large_tool_results/call_00_dZoCw8dMQOaFrPOVLIH62774.txt';
  backendState.containerId = 'sandbox-container';
  backendState.ensureContainer = async () => {};
  backendState.runDocker = async (_args: string[], writeInput?: (stream: any) => Promise<void>) => {
    await writeInput?.({
      destroyed: false,
      write(chunk: string) {
        inputChunks.push(chunk);
        return true;
      },
    });
    const [encodedPath] = inputChunks[0].split('|');
    return { stdout: `OK|${encodedPath}\n`, stderr: '', exitCode: 0, truncated: false };
  };

  const response = await backend.uploadFiles([
    [largeToolResultPath, new Uint8Array(Buffer.from('large tool result'))],
  ]);

  const [encodedPath] = inputChunks[0].split('|');
  assert.equal(Buffer.from(encodedPath, 'base64').toString(), largeToolResultPath);
  assert.deepEqual(response, [{ path: largeToolResultPath, error: null }]);
});

test('global sandbox reuses the fixed stopped container and only stops it on close', async () => {
  const backend = new DockerSandboxBackend({ sandboxId: 'global' });
  const backendState = backend as any;
  const dockerCalls: string[][] = [];
  const success = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, truncated: false });

  backendState.executor = {
    async runDocker(args: string[]) {
      dockerCalls.push(args);
      if (args[0] === 'ps' && args[1] === '-q') return success();
      if (args[0] === 'ps' && args[1] === '-aq') return success('existing-container\n');
      if (args[0] === 'inspect') return success('global\n');
      if (args[0] === 'start' || args[0] === 'stop') return success('existing-container\n');
      throw new Error('unexpected Docker command: ' + args.join(' '));
    },
    async close() {},
  };

  await backend.start();
  await backend.close();

  assert.equal(backendState.containerName, 'anybuddy-sandbox-global');
  assert.deepEqual(dockerCalls, [
    ['ps', '-q', '--filter', 'name=^/anybuddy-sandbox-global$'],
    ['ps', '-q', '--filter', 'name=^/anybuddy-sandbox-global$'],
    ['ps', '-aq', '--filter', 'name=^/anybuddy-sandbox-global$'],
    ['inspect', '--format', '{{ index .Config.Labels "anybuddy.sandbox.id" }}', 'existing-container'],
    ['start', 'existing-container'],
    ['inspect', '--format', '{{ index .Config.Labels "anybuddy.sandbox.id" }}', 'existing-container'],
    ['inspect', '--format', '{{ index .Config.Labels "anybuddy.sandbox.id" }}', 'existing-container'],
    ['stop', 'existing-container'],
  ]);
});

test('global sandbox refuses a same-named container without the global label', async () => {
  const backend = new DockerSandboxBackend({ sandboxId: 'global' });
  const backendState = backend as any;
  const dockerCalls: string[][] = [];
  const success = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, truncated: false });

  backendState.executor = {
    async runDocker(args: string[]) {
      dockerCalls.push(args);
      if (args[0] === 'ps' && args[1] === '-q') return success('foreign-container\n');
      if (args[0] === 'inspect') return success('other-sandbox\n');
      throw new Error('unexpected Docker command: ' + args.join(' '));
    },
    async close() {},
  };

  await assert.rejects(backend.start(), /anybuddy\.sandbox\.id 标签不是 global/);
  await backend.close();

  assert.deepEqual(dockerCalls, [
    ['ps', '-q', '--filter', 'name=^/anybuddy-sandbox-global$'],
    ['inspect', '--format', '{{ index .Config.Labels "anybuddy.sandbox.id" }}', 'foreign-container'],
    ['ps', '-q', '--filter', 'name=^/anybuddy-sandbox-global$'],
    ['inspect', '--format', '{{ index .Config.Labels "anybuddy.sandbox.id" }}', 'foreign-container'],
  ]);
});

test('resetWorkspace keeps persistent task workspace contents', async () => {
  const backend = new DockerSandboxBackend({ sandboxId: 'global' });
  const backendState = backend as any;
  const dockerCalls: string[][] = [];
  backendState.containerId = 'sandbox-container';
  backendState.containerReadyPromise = Promise.resolve();
  backendState.executor = {
    async runDocker(args: string[]) {
      dockerCalls.push(args);
      return { stdout: '', stderr: '', exitCode: 0, truncated: false };
    },
    async close() {},
  };

  await backend.resetWorkspace();

  assert.deepEqual(dockerCalls, []);
});

test('removeWorkspaceDirectory removes only the selected Docker workspace directory', async () => {
  const backend = new DockerSandboxBackend({ workspaceName: 'retained-local-workspace' });
  const backendState = backend as any;
  const dockerCalls: string[][] = [];
  backendState.containerId = 'sandbox-container';
  backendState.containerReadyPromise = Promise.resolve();
  backendState.executor = {
    async runDocker(args: string[]) {
      dockerCalls.push(args);
      return { stdout: '', stderr: '', exitCode: 0, truncated: false };
    },
    async close() {},
  };

  await backend.removeWorkspaceDirectory();

  assert.deepEqual(dockerCalls, [[
    'exec',
    '-w',
    '/workspaces',
    'sandbox-container',
    'sh',
    '-lc',
    backendState.loadPersistentSkillEnvironment("rm -rf -- '/workspaces/retained-local-workspace'"),
  ]]);
});

test('downloadWorkspaceFiles returns Docker workspace paths and continues after an individual transfer failure', async () => {
  const backend = new DockerSandboxBackend({ sandboxId: 'global' });
  const backendState = backend as any;
  const downloadPath = (filePath: string) => Buffer.from(filePath).toString('base64');
  const downloadContent = (content: string) => Buffer.from(content).toString('base64');
  let downloadAttempts = 0;
  backendState.containerId = 'sandbox-container';
  backendState.containerReadyPromise = Promise.resolve();
  backendState.executor = {
    async runDocker(args: string[]) {
      const command = args.at(-1);
      if (command?.includes('timeout 10s find -P . -type f -print0')) {
        return {
          stdout: './deliverables/ok.pdf\0./deliverables/second.docx\0./deliverables/third.pptx\0',
          stderr: '',
          exitCode: 0,
          truncated: false,
        };
      }

      downloadAttempts += 1;
      if (downloadAttempts === 2) {
        return { stdout: '', stderr: 'transfer limit', exitCode: 0, truncated: true };
      }

      const filePath = downloadAttempts === 1
        ? '/workspace/deliverables/ok.pdf'
        : '/workspace/deliverables/third.pptx';
      const content = downloadAttempts === 1 ? 'ok' : 'third';
      return {
        stdout: 'OK|' + downloadPath(filePath) + '|' + downloadContent(content) + '\n',
        stderr: '',
        exitCode: 0,
        truncated: false,
      };
    },
    async close() {},
  };

  const files = await backend.downloadWorkspaceFiles();

  assert.equal(downloadAttempts, 3);
  assert.deepEqual(files[0], {
    path: '/workspace/deliverables/ok.pdf',
    content: new Uint8Array(Buffer.from('ok')),
    error: null,
  });
  assert.deepEqual(files[1], {
    path: '/workspace/deliverables/second.docx',
    content: null,
    error: 'invalid_path',
  });
  assert.deepEqual(files[2], {
    path: '/workspace/deliverables/third.pptx',
    content: new Uint8Array(Buffer.from('third')),
    error: null,
  });
});

test('downloadWorkspaceFiles retains the total transfer limit across individual files', async () => {
  const backend = new DockerSandboxBackend({ sandboxId: 'global', maxTransferBytes: 120 });
  const backendState = backend as any;
  const content = 'a'.repeat(50);
  let downloadAttempts = 0;
  backendState.containerId = 'sandbox-container';
  backendState.containerReadyPromise = Promise.resolve();
  backendState.executor = {
    async runDocker(args: string[]) {
      const command = args.at(-1);
      if (command?.includes('timeout 10s find -P . -type f -print0')) {
        return { stdout: './one.pdf\0./two.pdf\0', stderr: '', exitCode: 0, truncated: false };
      }

      downloadAttempts += 1;
      const filePath = '/workspace/' + (downloadAttempts === 1 ? 'one.pdf' : 'two.pdf');
      return {
        stdout: 'OK|' + Buffer.from(filePath).toString('base64') + '|' + Buffer.from(content).toString('base64') + '\n',
        stderr: '',
        exitCode: 0,
        truncated: false,
      };
    },
    async close() {},
  };

  const files = await backend.downloadWorkspaceFiles();

  assert.equal(downloadAttempts, 2);
  assert.equal(files[0].error, null);
  assert.equal(files[1].path, '/workspace/two.pdf');
  assert.equal(files[1].content, null);
  assert.equal(files[1].error, 'invalid_path');
});

test('fromEnvironment uses code-defined docker image and fixed timeout', async () => {
  const backend = await DockerSandboxBackend.fromEnvironment(undefined, {
    SANDBOX_DOCKER_TIMEOUT_MS: '0',
  });

  assert.equal((backend as any).dockerImage, 'nikolaik/python-nodejs:python3.12-nodejs22-slim');
  assert.equal((backend as any).timeoutMs, 5 * 60 * 1000);
  await backend.close();
});

test('global sandbox leases share one backend and execute serially', async () => {
  const backendClass = DockerSandboxBackend as any;
  const originalFromEnvironment = backendClass.fromEnvironment;
  backendClass.globalSandboxEntry = undefined;
  backendClass.pendingGlobalSandboxClose = undefined;

  let starts = 0;
  let closes = 0;
  const selectedWorkspaces: string[] = [];
  const backend = {
    async start() {
      starts += 1;
    },
    async close() {
      closes += 1;
    },
    async useWorkspace(workspaceName: string) {
      selectedWorkspaces.push(workspaceName);
    },
  };

  backendClass.fromEnvironment = async () => backend;
  try {
    const firstLease = await DockerSandboxBackend.acquireGlobalSandbox('武松打虎剧本');
    const secondLeasePromise = DockerSandboxBackend.acquireGlobalSandbox('鲁智深倒拔垂杨柳');
    await Promise.resolve();

    assert.equal(starts, 1);
    assert.deepEqual(selectedWorkspaces, ['武松打虎剧本']);
    await firstLease.release();

    const secondLease = await secondLeasePromise;
    assert.equal(secondLease.backend, backend);
    assert.deepEqual(selectedWorkspaces, ['武松打虎剧本', '鲁智深倒拔垂杨柳']);
    await secondLease.release();

    await DockerSandboxBackend.closeGlobalSandbox();
    assert.equal(closes, 1);
  } finally {
    backendClass.fromEnvironment = originalFromEnvironment;
    backendClass.globalSandboxEntry = undefined;
    backendClass.pendingGlobalSandboxClose = undefined;
  }
});

test('isDockerUnavailableError 正确识别各类 Docker 未启动或未安装的错误信息', () => {
  // Windows 管道未找到或未启动
  assert.equal(isDockerUnavailableError('open //./pipe/docker_engine: The system cannot find the file specified.'), true);
  assert.equal(isDockerUnavailableError('open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.'), true);
  assert.equal(isDockerUnavailableError('In the default daemon configuration on Windows, the docker client must be run with elevated privileges to connect'), true);

  // Linux/macOS 守护进程套接字
  assert.equal(isDockerUnavailableError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'), true);
  assert.equal(isDockerUnavailableError('dial unix /var/run/docker.sock: connect: no such file or directory'), true);
  assert.equal(isDockerUnavailableError('dial unix /var/run/docker.sock: connect: connection refused'), true);

  // 通用 daemon 未运行及命令未找到
  assert.equal(isDockerUnavailableError('failed to connect to the docker API'), true);
  assert.equal(isDockerUnavailableError('error during connect: daemon is not running'), true);
  assert.equal(isDockerUnavailableError(new Error('spawn docker ENOENT')), true);

  // 正常运行或普通业务错误不应误判
  assert.equal(isDockerUnavailableError('file not found in container'), false);
  assert.equal(isDockerUnavailableError('syntax error in script'), false);
  assert.equal(isDockerUnavailableError(null), false);
  assert.equal(isDockerUnavailableError(undefined), false);
});
