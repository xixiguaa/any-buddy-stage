import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistryService } from './tool-registry-service.js';
import type { AppSettings, Task, AgentRun, ModelConfig } from '../../shared/types.js';

function createAppServiceMock() {
  return {
    getTaskContext() {
      return null;
    },
    getAgentRun() {
      return null;
    },
    listApprovals() {
      return [];
    },
    listAgentEvents() {
      return [];
    },
    listTaskWorkspaces() {
      return [];
    },
    listAgentRunsByTask() {
      return [];
    },
  };
}

function createToolContext(settingsOverrides: Partial<AppSettings> = {}, taskTitle = 'search') {
  const task: Task = {
    id: 'task-1',
    title: taskTitle,
    mode: 'ask',
    modelId: 'model-1',
    expertIds: [],
    permissionMode: 'default',
    connectorIds: [],
    skillIds: [],
    status: 'running',
    unreadEventCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const run: AgentRun = {
    id: 'run-1',
    taskId: task.id,
    workspaceIds: [],
    agentId: 'agent-1',
    agentName: 'Main Agent',
    kind: 'main',
    status: 'running',
    graphThreadId: 'thread-1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const settings: AppSettings = {
    networkEnabled: true,
    webSearchEnabled: true,
    jinaApiKey: 'jina-mock-key-12345',
    maxConcurrentRuns: 1,
    ...settingsOverrides,
  };
  return { task, run, model: null as ModelConfig | null, settings };
}

test('web_search performs Jina search with API key and applies filters', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('web_search');
  assert.ok(tool);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.equal(url, 'https://s.jina.ai/openai');
    assert.equal(init?.method, 'GET');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers['Authorization'], 'Bearer jina-mock-key-12345');
    assert.equal(headers['Accept'], 'application/json');

    return new Response(JSON.stringify({
      code: 200,
      status: 20000,
      data: [
        {
          title: 'OpenAI API',
          url: 'https://openai.com/index/openai-api/',
          content: 'Official API overview and documentation.',
          publishedTime: '2026-07-10T00:00:00Z',
        },
        {
          title: 'OpenAI Docs',
          url: 'https://platform.openai.com/docs/overview',
          content: 'Platform developer docs.',
        },
        {
          title: 'Unmatched result',
          url: 'https://other-site.com/post',
          content: 'Other post content.',
        },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const result = await tool.execute(createToolContext({}, 'openai'), {
      query: 'openai',
      domains: ['openai.com', 'platform.openai.com'],
      maxResults: 2,
    });

    assert.equal(result.data.enabled, true);
    assert.equal(result.data.provider, 'jina');
    assert.equal((result.data.results as Array<unknown>).length, 2);
    assert.deepEqual(
      (result.data.results as Array<{ url: string }>).map(item => item.url),
      [
        'https://openai.com/index/openai-api/',
        'https://platform.openai.com/docs/overview',
      ],
    );
    assert.equal((result.data.audit as { filteredCount: number }).filteredCount, 1);
    assert.equal((result.data.results as Array<{ sourceTime: string | null }>)[0].sourceTime, '2026-07-10T00:00:00Z');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('web_search performs Jina search in keyless mode when key is not configured', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('web_search');
  assert.ok(tool);

  const prevEnv = process.env.JINA_API_KEY;
  delete process.env.JINA_API_KEY;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.equal(url, 'https://s.jina.ai/openai');
    assert.equal(init?.method, 'GET');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers['Authorization'], undefined);

    return new Response(JSON.stringify({
      code: 200,
      data: [
        {
          title: 'OpenAI Website',
          url: 'https://openai.com',
          content: 'OpenAI is an AI research organization.',
        },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const result = await tool.execute(createToolContext({
      jinaApiKey: undefined,
      tavilyApiKey: undefined,
    }, 'openai'), {
      query: 'openai',
    });

    assert.equal(result.data.enabled, true);
    assert.equal(result.data.provider, 'jina');
    assert.equal((result.data.results as Array<{ url: string }>).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevEnv) {
      process.env.JINA_API_KEY = prevEnv;
    }
  }
});

test('web_search returns disabled result when network search is off', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('web_search');
  assert.ok(tool);

  const result = await tool.execute(createToolContext({
    networkEnabled: false,
    webSearchEnabled: false,
  }, 'search'), {
    query: 'openai',
  });

  assert.equal(result.data.enabled, false);
  assert.equal(result.data.reason, 'network_disabled');
});

test('web_search handles Jina API errors gracefully', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('web_search');
  assert.ok(tool);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return new Response('Rate limit exceeded', { status: 429, statusText: 'Too Many Requests' });
  };

  try {
    const result = await tool.execute(createToolContext({}, 'openai'), {
      query: 'openai',
    });

    assert.equal(result.data.enabled, true);
    assert.equal(result.data.provider, 'jina');
    assert.deepEqual(result.data.results, []);
    assert.match(result.summary, /Jina 联网搜索失败/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('read_web_page fetches webpage content and converts to markdown via Jina Reader', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('read_web_page');
  assert.ok(tool);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    assert.equal(url, 'https://r.jina.ai/https://example.com/docs');
    assert.equal(init?.method, 'GET');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    assert.equal(headers['Authorization'], 'Bearer jina-mock-key-12345');
    assert.equal(headers['Accept'], 'application/json');

    return new Response(JSON.stringify({
      code: 200,
      status: 20000,
      data: {
        title: 'Example Documentation',
        url: 'https://example.com/docs',
        content: '# Example Documentation\n\nThis is the documentation body.',
        description: 'Documentation page description',
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    const result = await tool.execute(createToolContext({}, 'read docs'), {
      url: 'https://example.com/docs',
    });

    assert.equal(result.data.enabled, true);
    assert.equal(result.data.provider, 'jina_reader');
    assert.equal(result.data.title, 'Example Documentation');
    assert.equal(result.data.content, '# Example Documentation\n\nThis is the documentation body.');
    assert.match(result.summary, /成功抓取网页/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('read_web_page rejects invalid URL input', async () => {
  const registry = new ToolRegistryService(createAppServiceMock() as never);
  const tool = registry.getTool('read_web_page');
  assert.ok(tool);

  const result = await tool.execute(createToolContext({}, 'read invalid'), {
    url: 'not-a-url',
  });

  assert.equal(result.data.enabled, false);
  assert.equal(result.data.reason, 'invalid_url');
});

