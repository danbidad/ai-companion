import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { APP_NAME, APP_VERSION, EVENT_TYPES, TASK_STATUS } from '../src/contracts.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';
import { recentEvents } from '../src/monitor/data.mjs';
import { browserLaunchCommand, startWebServer } from '../src/monitor/web-server.mjs';
import { renderTuiFrame } from '../src/monitor/tui.mjs';

const HOME_DIR = 'C:\\ai-companion-test-home';
const startedAt = '2026-04-05T10:00:00.000Z';

async function makeWebHome(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'ai-companion-web-test-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

function makeTask(taskId, overrides = {}) {
  return {
    taskId,
    status: TASK_STATUS.RUNNING,
    agent: 'codex',
    role: 'reviewer',
    account: null,
    model: 'gpt-6.2-sol',
    effort: 'medium',
    sandbox: 'workspace-write',
    cwd: 'C:\\workspace',
    owner: null,
    phase: 'investigating',
    lastMessage: null,
    progress: null,
    warningCount: 0,
    lastWarning: null,
    createdAt: startedAt,
    updatedAt: startedAt,
    startedAt,
    completedAt: null,
    exitCode: null,
    errorMessage: null,
    runCount: 1,
    runs: [],
    ...overrides
  };
}

function makeStore({ tasks = [], events = {}, results = {} } = {}) {
  const taskMap = new Map(tasks.map(task => [task.taskId ?? task.id, structuredClone(task)]));
  const eventMap = new Map(Object.entries(events).map(([id, values]) => [id, values.map(event => ({ ...event }))]));
  const resultMap = new Map(Object.entries(results));
  const calls = { listTasks: [], readTask: [], readEvents: [], readResult: [] };

  const store = {
    async listTasks(options = {}) {
      calls.listTasks.push(options);
      let matches = [...taskMap.values()].filter(task =>
        (options.status === undefined || task.status === options.status) &&
        (options.agent === undefined || task.agent === options.agent) &&
        (options.cwd === undefined || task.cwd === options.cwd) &&
        (!options.runningOnly || ![TASK_STATUS.COMPLETED, TASK_STATUS.FAILED,
          TASK_STATUS.CANCELLED, TASK_STATUS.LOST].includes(task.status)));
      if (options.limit !== undefined) matches = matches.slice(0, options.limit);
      return matches;
    },
    async readTask(taskId, options) {
      calls.readTask.push({ taskId, options });
      return taskMap.get(taskId) ?? null;
    },
    async readEvents(taskId, options) {
      calls.readEvents.push({ taskId, options });
      return [...(eventMap.get(taskId) ?? [])];
    },
    async readResult(taskId, options) {
      calls.readResult.push({ taskId, options });
      return resultMap.get(taskId) ?? null;
    }
  };

  return { store, taskMap, eventMap, resultMap, calls };
}

async function withWeb(fixture, callback, overrides = {}) {
  const web = await startWebServer({
    homeDir: HOME_DIR,
    store: fixture.store,
    port: 0,
    eventPollMs: 15,
    cancelTask: async () => false,
    getRoles: async () => [],
    getAgents: async () => [],
    getQuota: async () => [],
    ...overrides
  });
  try {
    return await callback(web);
  } finally {
    await web.close();
  }
}

function toolResult(response) {
  assert.equal(response?.jsonrpc, '2.0');
  assert.ok(response.result?.content?.[0]?.text);
  return {
    value: JSON.parse(response.result.content[0].text),
    isError: response.result.isError === true
  };
}

function makeMcpFixture() {
  const calls = {
    resolveExecutionPlan: [],
    prepareNewTask: [],
    prepareResumeTask: [],
    launch: [],
    watch: [],
    cancel: []
  };
  const roles = [{ name: 'reviewer', description: 'Review changes.' }];
  const config = { source: 'test-config' };
  const store = makeStore().store;
  const server = createMcpServer({
    homeDir: HOME_DIR,
    config,
    store,
    owner: 'owner-test',
    resolveExecutionPlan: async ({ config: actualConfig, ...overrides }) => {
      calls.resolveExecutionPlan.push({ config: actualConfig, overrides });
      return {
        agent: 'codex', role: 'reviewer', model: 'gpt-test', effort: 'high', sandbox: 'workspace-write',
        ...overrides
      };
    },
    prepareNewTask: async input => {
      calls.prepareNewTask.push(input);
      return {
        task: makeTask('task-new', {
          status: TASK_STATUS.STARTING,
          agent: input.plan.agent,
          role: input.plan.role,
          model: input.plan.model,
          effort: input.plan.effort,
          sandbox: input.plan.sandbox
        }),
        runNumber: 1
      };
    },
    prepareResumeTask: async (taskId, input) => {
      calls.prepareResumeTask.push({ taskId, input });
      return { task: makeTask(taskId, { status: TASK_STATUS.STARTING, runCount: 2 }), runNumber: 2 };
    },
    launchDetachedWorker: async options => {
      calls.launch.push(options);
      return { pid: 700 + calls.launch.length, status: TASK_STATUS.RUNNING };
    },
    watchTasks: async options => {
      calls.watch.push(options);
      return { wakeReason: 'progress', taskIds: options.taskIds };
    },
    cancelTask: async (taskId, options) => {
      calls.cancel.push({ taskId, options });
      return { cancelled: true, taskId };
    },
    getRoles: async () => roles
  });
  return { server, calls, roles, config };
}

async function readSseEvents(reader, count, timeoutMs = 2_000) {
  const decoder = new TextDecoder();
  const events = [];
  let buffered = '';
  while (events.length < count) {
    const separator = /\r?\n\r?\n/.exec(buffered);
    if (separator) {
      const frame = buffered.slice(0, separator.index);
      buffered = buffered.slice(separator.index + separator[0].length);
      let name;
      const data = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith('event:')) name = line.slice('event:'.length).trim();
        else if (line.startsWith('data:')) data.push(line.slice('data:'.length).trimStart());
      }
      if (name && data.length) events.push({ type: name, data: JSON.parse(data.join('\n')) });
      continue;
    }

    let timer;
    try {
      const result = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} SSE events.`)), timeoutMs);
        })
      ]);
      if (result.done) throw new Error('The SSE stream closed before all expected events arrived.');
      buffered += decoder.decode(result.value, { stream: true });
    } finally {
      clearTimeout(timer);
    }
  }
  return events;
}

// Contract (user request: TUI render states): the frame must summarize running, completed, and warning tasks while preserving Korean progress markers shown to local operators.
test('TUI frame renders running, warning, completed, and Korean progress states', () => {
  const running = makeTask('task-running', {
    progress: { current: 2, total: 5, label: '테스트 실행' },
    warningCount: 1,
    lastWarning: 'worker inactivity'
  });
  const completed = makeTask('task-completed', {
    status: TASK_STATUS.COMPLETED,
    phase: TASK_STATUS.COMPLETED,
    completedAt: '2026-04-05T10:00:06.000Z'
  });

  const frame = renderTuiFrame({
    tasks: [running, completed],
    width: 180,
    height: 14,
    now: Date.parse('2026-04-05T10:00:08.000Z')
  });

  assert.match(frame, /실행 중 1/);
  assert.match(frame, /완료 1/);
  assert.match(frame, /경고 1/);
  assert.match(frame, /task-running running/);
  assert.match(frame, /✓ .* completed/);
  assert.match(frame, /⚠/);
  assert.match(frame, /\[진행 2\/5\] 테스트 실행/);
});

// Contract (user request: TUI timeline and result view): Enter switches the selected task pane between recent event text and its stored result payload.
test('TUI date scope keeps old active tasks and can show all history', () => {
  const tasks = [makeTask('task-active'), makeTask('task-old', { status: TASK_STATUS.COMPLETED })];
  const now = new Date(2026, 11, 17, 12).getTime();
  const recent = renderTuiFrame({ tasks, now });
  assert.match(recent, /\[2d\]/);
  assert.match(recent, /task-active running/);
  assert.doesNotMatch(recent, /task-old/);
  const all = renderTuiFrame({ tasks, now, days: null });
  assert.match(all, /\[all\]/);
  assert.match(all, /task-old completed/);
});

test('TUI frame shows event timeline and structured result details', () => {
  const task = makeTask('task-view');
  const events = [
    { timestamp: '10:00:01', type: EVENT_TYPES.ACTIVITY, label: '파일 조사' },
    { timestamp: '10:00:02', type: EVENT_TYPES.PROGRESS_REPORT, text: '[진행 1/2] 분석' }
  ];
  const timeline = renderTuiFrame({ tasks: [task], events, width: 140, height: 18 });
  assert.match(timeline, /Events  task-view/);
  assert.match(timeline, /activity  파일 조사/);
  assert.match(timeline, /progress\.report  \[진행 1\/2\] 분석/);

  const result = renderTuiFrame({
    tasks: [task],
    showDetail: true,
    result: { reportStatus: 'completed', reportSummary: '완료 결과', rawOutput: '---\nstatus: completed\nsummary: 완료 결과\n---\n상세 본문' },
    width: 140,
    height: 18
  });
  assert.match(result, /Result  task-view/);
  assert.match(result, /summary: 완료 결과/);
  assert.match(result, /상세 본문/);
});

// Contract (user request: web root and health): GET / serves the dashboard with injected shared constants, and /api/health reports the package identity and version.
test('web dashboard root and health expose the page and APP constants', async () => {
  const fixture = makeStore();
  await withWeb(fixture, async web => {
    const pageResponse = await fetch(`${web.url}/`);
    assert.equal(pageResponse.status, 200);
    assert.match(pageResponse.headers.get('content-type'), /text\/html/);
    const html = await pageResponse.text();
    assert.match(html, /<html lang="ko"/);
    assert.ok(html.includes(APP_NAME));
    assert.ok(html.includes(JSON.stringify(TASK_STATUS)));
    assert.ok(html.includes(JSON.stringify(EVENT_TYPES)));
    assert.doesNotMatch(html, /__(?:APP_NAME|TASK_STATUSES|EVENT_TYPES)__/);
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(script);
    new Function(script);
    assert.doesNotMatch(script, /settings-default-agent/);
    assert.ok(script.includes("roleAgent.id = 'settings-role-agent'"));
    assert.doesNotMatch(script, /settings-agent-role-picker/);
    assert.doesNotMatch(script, /settings-add-agent-role/);
    assert.ok(script.includes("table = node('table', undefined, 'roles-table')"));
    assert.ok(script.includes('재위임 금지'));
    assert.ok(script.includes('agentInfo().get(selectedAgent)?.defaultAccount'));
    assert.ok(script.includes('/api/models/refresh'));

    const healthResponse = await fetch(`${web.url}/api/health`);
    assert.equal(healthResponse.status, 200);
    assert.deepEqual(await healthResponse.json(), { ok: true, app: APP_NAME, version: APP_VERSION });
  });
});

test('browserLaunchCommand selects cmd.exe start on win32 and native launchers elsewhere', () => {
  const url = 'http://127.0.0.1:47821';
  assert.deepEqual(browserLaunchCommand(url, 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }), [
    'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'start', '', url]
  ]);
  assert.deepEqual(browserLaunchCommand(url, 'win32', {}), ['cmd.exe', ['/d', '/c', 'start', '', url]]);
  assert.deepEqual(browserLaunchCommand(url, 'darwin', {}), ['open', [url]]);
  assert.deepEqual(browserLaunchCommand(url, 'linux', {}), ['xdg-open', [url]]);
});

test('web models routes return cached catalog and refresh on POST', async () => {
  const cached = { path: 'C:\\tmp\\models.json', exists: true, updatedAt: '2026-12-09T00:00:00.000Z', agents: { codex: { models: [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] } } };
  const refreshCalls = [];
  await withWeb(makeStore(), async web => {
    const initial = await fetch(`${web.url}/api/models`);
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), cached);

    const crossSite = await fetch(`${web.url}/api/models/refresh`, {
      method: 'POST', headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(crossSite.status, 403);

    const refreshed = await fetch(`${web.url}/api/models/refresh`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex' })
    });
    assert.equal(refreshed.status, 200);
    assert.equal((await refreshed.json()).updatedAt, '2026-12-09T01:00:00.000Z');
    assert.deepEqual(refreshCalls, ['codex']);
  }, {
    getModels: async () => cached,
    refreshModels: async agent => {
      refreshCalls.push(agent);
      return { ...cached, updatedAt: '2026-12-09T01:00:00.000Z' };
    }
  });
});

test('web connection test probes unsaved ACP and CLI settings without saving them', async t => {
  const homeDir = await makeWebHome(t);
  const fixture = path.join(homeDir, 'acp.mjs');
  await writeFile(fixture, `import readline from 'node:readline';
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method !== 'initialize') process.exit(1);
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }));
    }`);
  const web = await startWebServer({ homeDir, port: 0 });
  try {
    const testConnection = (definition, origin = web.url) => fetch(`${web.url}/api/agents/test-connection`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: definition.id, definition })
    });
    const cli = { id: 'test-cli', type: 'cli', command: process.execPath };
    const acp = { id: 'test-acp', type: 'acp', command: process.execPath, args: [fixture], accountHomeEnv: 'FIXTURE_HOME' };
    assert.equal((await testConnection(acp, 'http://other.example')).status, 403);
    assert.equal((await testConnection({ ...acp, spawnCommand: 'invalid' })).status, 400);
    assert.equal((await (await testConnection(cli)).json()).available, true);
    const connected = await (await testConnection(acp)).json();
    assert.equal(connected.available, true);
    assert.equal(connected.capabilities.multiAccount, true);
    assert.equal((await (await testConnection({ ...acp, args: ['--version'] })).json()).available, false);
    assert.equal(loadConfig({ homeDir }).customAdapters, undefined);
  } finally {
    await web.close();
  }
});

// Contract (user request: task list filters): status, agent, and limit query filters must reach the store; invalid filters return 400 and limit zero returns an empty list.
test('web task list applies filters and rejects invalid query values', async () => {
  const fixture = makeStore({ tasks: [
    makeTask('task-a'),
    makeTask('task-b', { agent: 'claude' }),
    makeTask('task-c', { status: TASK_STATUS.COMPLETED })
  ] });
  await withWeb(fixture, async web => {
    const response = await fetch(`${web.url}/api/tasks?status=running&agent=codex&limit=1&role=reviewer&account=worker-a&days=2&query=WORKER`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { tasks: [fixture.taskMap.get('task-a')] });
    assert.deepEqual(fixture.calls.listTasks.at(-1), {
      homeDir: HOME_DIR,
      status: TASK_STATUS.RUNNING,
      agent: 'codex',
      role: 'reviewer',
      account: 'worker-a',
      days: 2,
      query: 'WORKER',
      limit: 1
    });

    const empty = await fetch(`${web.url}/api/tasks?limit=0`);
    assert.deepEqual(await empty.json(), { tasks: [] });
    const invalid = await fetch(`${web.url}/api/tasks?status=unknown`);
    assert.equal(invalid.status, 400);
  });
});

// Contract (user request: task detail and missing IDs): a known task returns its timeline and result, an absent valid ID returns 404, and malformed IDs are rejected.
test('web task detail returns timeline and result and handles absent IDs', async () => {
  const task = makeTask('task-detail');
  const timeline = [{ type: EVENT_TYPES.ACTIVITY, label: 'inspect' }];
  const result = { structuredOutput: { ok: true } };
  const fixture = makeStore({ tasks: [task], events: { 'task-detail': timeline }, results: { 'task-detail': result } });
  await withWeb(fixture, async web => {
    const response = await fetch(`${web.url}/api/tasks/task-detail`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { task, events: timeline, result });

    const absent = await fetch(`${web.url}/api/tasks/task-absent`);
    assert.equal(absent.status, 404);
    assert.match((await absent.json()).error, /Task not found/);

    const malformed = await fetch(`${web.url}/api/tasks/bad%20id`);
    assert.equal(malformed.status, 400);
  });
});

// Contract (user request: cancellation): running tasks pass the dashboard reason to the injected cancellation function; terminal tasks report no cancellation and do not call it.
test('web cancellation delegates running tasks and leaves terminal tasks alone', async () => {
  const fixture = makeStore({ tasks: [
    makeTask('task-running'),
    makeTask('task-done', { status: TASK_STATUS.COMPLETED })
  ] });
  const cancelCalls = [];
  await withWeb(fixture, async web => {
    const cancelled = await fetch(`${web.url}/api/tasks/task-running/cancel`, { method: 'POST' });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).cancelled, true);
    assert.deepEqual(cancelCalls, [{
      taskId: 'task-running',
      options: { homeDir: HOME_DIR, reason: 'Cancelled from web dashboard' }
    }]);

    const terminal = await fetch(`${web.url}/api/tasks/task-done/cancel`, { method: 'POST' });
    assert.equal(terminal.status, 200);
    assert.equal((await terminal.json()).cancelled, false);
    assert.equal(cancelCalls.length, 1);
  }, {
    cancelTask: async (taskId, options) => {
      cancelCalls.push({ taskId, options });
      const task = { ...fixture.taskMap.get(taskId), status: TASK_STATUS.CANCELLED };
      fixture.taskMap.set(taskId, task);
      return { cancelled: true, task };
    }
  });
});

// Contract (user request: role, agent, and quota routes): injected services supply each route response, and the quota agent filter is forwarded.
test('web roles, agents, and quota routes use injected services', async () => {
  const fixture = makeStore();
  const roles = [{ name: 'reviewer' }];
  const agents = [{ id: 'codex', available: true }];
  const quotaCalls = [];
  await withWeb(fixture, async web => {
    assert.deepEqual(await (await fetch(`${web.url}/api/roles`)).json(), { roles });
    assert.deepEqual(await (await fetch(`${web.url}/api/agents`)).json(), { agents });
    assert.deepEqual(await (await fetch(`${web.url}/api/quota?agent=codex`)).json(), {
      quotas: [{ agent: 'codex', remaining: 42 }]
    });
    assert.deepEqual(quotaCalls, ['codex']);
  }, {
    getRoles: async () => roles,
    getAgents: async () => agents,
    getQuota: async agent => {
      quotaCalls.push(agent);
      return [{ agent, remaining: 42 }];
    }
  });
});

// Contract (user request: web config API): metadata is readable, valid config
// saves and reset return fresh metadata, malformed/invalid bodies and cross-site
// writes are rejected, and the body limit is enforced at 256 KiB.
test('web config routes get metadata, save, reject invalid requests, and reset to defaults', async t => {
  const homeDir = await makeWebHome(t);
  const isolatedUserHome = path.join(homeDir, 'isolated-user-home');
  await mkdir(isolatedUserHome, { recursive: true });
  const originalHomedir = os.homedir;
  os.homedir = () => isolatedUserHome;
  let web;
  try {
    web = await startWebServer({ homeDir, store: makeStore().store, port: 0 });
    const metadataResponse = await fetch(`${web.url}/api/config`);
    assert.equal(metadataResponse.status, 200);
    const metadata = await metadataResponse.json();
    assert.equal(metadata.exists, false);
    assert.equal(metadata.configPath, path.join(homeDir, 'config.json'));
    assert.ok(metadata.config.roles.explore);
    assert.deepEqual(metadata.options.accountPriorities, [1, 2, 3, 4, 5]);
    assert.equal(metadata.options.defaultAccountPriority, 3);

    const candidate = structuredClone(metadata.config);
    assert.equal(metadata.options.validEfforts.includes('ultra'), false);
    candidate.roles.dashboard_test = { agent: 'codex', model: 'web-model', effort: 'low', sandbox: 'read-only' };
    candidate.agents.codex.accounts = {
      paused: { home: path.join(homeDir, 'paused'), enabled: false, priority: 1 },
      legacy: path.join(homeDir, 'legacy'),
      backup: { home: path.join(homeDir, 'backup'), priority: 5, minFiveHourQuota: 10, minWeeklyQuota: 12.5 }
    };
    candidate.customAdapters = {
      dashboard_fixture: { type: 'cli', displayName: 'Dashboard fixture', command: 'missing-test-command', args: [] }
    };
    const validationResponse = await fetch(`${web.url}/api/config/validate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: candidate })
    });
    assert.equal(validationResponse.status, 200);
    assert.deepEqual(await validationResponse.json(), { ok: true });

    const savedResponse = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: candidate })
    });
    assert.equal(savedResponse.status, 200);
    const saved = await savedResponse.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.config.roles.dashboard_test.model, 'web-model');
    assert.deepEqual(saved.config.agents.codex.accounts, candidate.agents.codex.accounts);
    const reloaded = await (await fetch(`${web.url}/api/config`)).json();
    assert.deepEqual(reloaded.config.agents.codex.accounts, candidate.agents.codex.accounts);
    assert.equal(saved.config.customAdapters.dashboard_fixture.displayName, 'Dashboard fixture');
    assert.equal(saved.exists, true);

    const malformed = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{'
    });
    assert.equal(malformed.status, 400);
    assert.match((await malformed.json()).error, /Invalid JSON/);

    const invalid = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { roles: { normal: { sandbox: 'not-a-sandbox' } } } })
    });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /roles\.normal\.sandbox/);

    const crossSite = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ config: candidate })
    });
    assert.equal(crossSite.status, 403);

    const oversized = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { payload: 'x'.repeat(256 * 1024) } })
    });
    assert.equal(oversized.status, 413);

    const resetResponse = await fetch(`${web.url}/api/config/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(resetResponse.status, 200);
    const reset = await resetResponse.json();
    assert.equal(reset.ok, true);
    assert.equal(Object.hasOwn(reset.config.roles, 'dashboard_test'), false);
    assert.equal(Object.hasOwn(reset.config, 'customAdapters'), false);
    assert.deepEqual(loadConfig({ homeDir }).agents.codex.accounts, {});
    const persisted = JSON.parse(await readFile(path.join(homeDir, 'config.json'), 'utf8'));
    const persistedRoles = JSON.parse(await readFile(path.join(homeDir, 'roles.json'), 'utf8'));
    const persistedAccounts = JSON.parse(await readFile(path.join(homeDir, 'accounts.json'), 'utf8'));
    assert.equal(Object.hasOwn(persisted, 'roles'), false, 'roles are not persisted inside config.json');
    assert.equal(Object.hasOwn(persistedRoles, 'dashboard_test'), false, 'reset removes custom roles from roles.json');
    assert.ok(persistedRoles.explore, 'reset restores default roles in roles.json');
    assert.equal(Object.hasOwn(persisted.agents.codex, 'accounts'), false, 'accounts are not persisted inside config.json');
    assert.deepEqual(persistedAccounts, { codex: {} }, 'reset persists empty accounts.json');
  } finally {
    await web?.close();
    os.homedir = originalHomedir;
  }
});

// Contract (user request: config cache invalidation): after priming both routes,
// a save makes a newly added role and declarative adapter visible on their next
// requests; an empty PATH keeps version checks from launching installed CLIs.
test('web config save invalidates primed role and agent registry data', async t => {
  const homeDir = await makeWebHome(t);
  const isolatedUserHome = path.join(homeDir, 'isolated-user-home');
  const emptyPath = path.join(homeDir, 'empty-path');
  await mkdir(isolatedUserHome, { recursive: true });
  await mkdir(emptyPath, { recursive: true });
  const originalHomedir = os.homedir;
  const originalPath = process.env.PATH;
  os.homedir = () => isolatedUserHome;
  process.env.PATH = emptyPath;
  let web;
  try {
    web = await startWebServer({ homeDir, store: makeStore().store, port: 0 });
    const initialRoles = await (await fetch(`${web.url}/api/roles`)).json();
    assert.equal(initialRoles.roles.some(role => role.name === 'fresh_role'), false);
    const initialAgents = await (await fetch(`${web.url}/api/agents`)).json();
    assert.equal(initialAgents.agents.some(agent => agent.id === 'fresh_adapter'), false);

    const initialMeta = await (await fetch(`${web.url}/api/config`)).json();
    const candidate = structuredClone(initialMeta.config);
    candidate.roles.fresh_role = { agent: 'codex', model: 'cache-test-model', sandbox: 'read-only' };
    candidate.agents.claude.accounts = {
      quota_fixture: { home: path.join(homeDir, 'claude-profile-fixture') }
    };
    candidate.customAdapters = {
      fresh_adapter: { type: 'cli', displayName: 'Fresh adapter', command: 'missing-test-command', args: [] }
    };
    const saved = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: candidate })
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).ok, true);

    const updatedRoles = await (await fetch(`${web.url}/api/roles`)).json();
    assert.ok(updatedRoles.roles.some(role => role.name === 'fresh_role' && role.model === 'cache-test-model'));
    const updatedAgents = await (await fetch(`${web.url}/api/agents`)).json();
    const freshAdapter = updatedAgents.agents.find(agent => agent.id === 'fresh_adapter');
    assert.equal(freshAdapter.displayName, 'Fresh adapter');
    assert.equal(freshAdapter.available, false, 'the adapter is present even though the intentionally missing executable is unavailable');

    const quotaResponse = await fetch(`${web.url}/api/quota?agent=claude`);
    assert.equal(quotaResponse.status, 200);
    const quota = await quotaResponse.json();
    assert.deepEqual(quota.quotas[0].accounts.map(account => account.account), ['quota_fixture'],
      'the newly configured non-Codex account appears without invoking a Codex quota command');

    // When a default logged-in profile exists, /api/agents and /api/quota expose it even without explicit registration.
    const defaultClaudeHome = path.join(isolatedUserHome, '.claude');
    const defaultAgyHome = path.join(isolatedUserHome, '.gemini', 'antigravity-cli');
    const defaultCommandCodeHome = path.join(isolatedUserHome, '.commandcode');
    await mkdir(defaultClaudeHome, { recursive: true });
    await mkdir(defaultAgyHome, { recursive: true });
    await mkdir(defaultCommandCodeHome, { recursive: true });
    const agentsWithDefault = await (await fetch(`${web.url}/api/agents`)).json();
    const claudeInfo = agentsWithDefault.agents.find(agent => agent.id === 'claude');
    assert.deepEqual(claudeInfo.defaultAccount, { alias: 'default', home: defaultClaudeHome });
    const agyInfo = agentsWithDefault.agents.find(entry => entry.id === 'agy');
    assert.equal(agyInfo.capabilities.multiAccount, true);
    assert.deepEqual(agyInfo.defaultAccount, { alias: 'default', home: defaultAgyHome, authMode: 'unified' });
    const commandCodeInfo = agentsWithDefault.agents.find(entry => entry.id === 'command-code');
    assert.equal(commandCodeInfo.capabilities.multiAccount, false);
    assert.deepEqual(commandCodeInfo.defaultAccount, { alias: 'default', home: defaultCommandCodeHome, readOnly: true });

    const registeredHome = path.join(homeDir, 'registered-claude-home');
    await symlink(defaultClaudeHome, registeredHome, process.platform === 'win32' ? 'junction' : 'dir');
    candidate.agents.claude.accounts.registered = { home: registeredHome, enabled: false };
    const savedWithDefault = await fetch(`${web.url}/api/config`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: candidate })
    });
    assert.equal(savedWithDefault.status, 200);
    const agentsWithRegistration = await (await fetch(`${web.url}/api/agents`)).json();
    const registeredClaude = agentsWithRegistration.agents.find(agent => agent.id === 'claude');
    assert.deepEqual(registeredClaude.defaultAccount.matchingHomes, [registeredHome]);
    const registeredQuota = await (await fetch(`${web.url}/api/quota?agent=claude`)).json();
    assert.deepEqual(registeredQuota.quotas[0].accounts.map(account => account.account), ['quota_fixture']);
    await rm(registeredHome);
    await rm(defaultClaudeHome, { recursive: true, force: true });

    const reset = await fetch(`${web.url}/api/config/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
    });
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).ok, true);
    const resetRoles = await (await fetch(`${web.url}/api/roles`)).json();
    assert.equal(resetRoles.roles.some(role => role.name === 'fresh_role'), false);
    const resetAgents = await (await fetch(`${web.url}/api/agents`)).json();
    assert.equal(resetAgents.agents.some(agent => agent.id === 'fresh_adapter'), false);
    const resetQuota = await (await fetch(`${web.url}/api/quota?agent=claude`)).json();
    assert.equal(resetQuota.quotas[0].accounts.some(account => account.account === 'quota_fixture'), false);
  } finally {
    await web?.close();
    os.homedir = originalHomedir;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

// Contract (user request: /api/events): clients receive an initial snapshot, then changed task metadata and newly appended task events as distinct SSE messages.
test('web event stream sends snapshot, task diffs, and task event pushes', async () => {
  const initialEvent = { type: EVENT_TYPES.TASK_STARTED, taskId: 'task-stream' };
  const fixture = makeStore({
    tasks: [makeTask('task-stream')],
    events: { 'task-stream': [initialEvent] }
  });
  const web = await startWebServer({
    homeDir: HOME_DIR,
    store: fixture.store,
    port: 0,
    eventPollMs: 15
  });
  const controller = new AbortController();
  let reader;
  try {
    const response = await fetch(`${web.url}/api/events`, { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    reader = response.body.getReader();

    const [snapshot] = await readSseEvents(reader, 1);
    assert.equal(snapshot.type, 'snapshot');
    assert.deepEqual(snapshot.data.tasks, [fixture.taskMap.get('task-stream')]);

    const changed = {
      ...fixture.taskMap.get('task-stream'),
      lastMessage: '작업 완료',
      status: TASK_STATUS.COMPLETED,
      completedAt: '2026-04-05T10:01:00.000Z'
    };
    fixture.taskMap.set('task-stream', changed);
    const pushedEvent = { type: EVENT_TYPES.PROGRESS_REPORT, taskId: 'task-stream', text: '[진행 2/2] 완료' };
    fixture.eventMap.get('task-stream').push(pushedEvent);

    const updates = await readSseEvents(reader, 2);
    const taskUpdate = updates.find(event => event.type === 'tasks');
    const eventUpdate = updates.find(event => event.type === 'task_event');
    assert.deepEqual(taskUpdate?.data, { tasks: [changed], removed: [] });
    assert.deepEqual(eventUpdate?.data, { taskId: 'task-stream', event: pushedEvent });
  } finally {
    controller.abort();
    if (reader) await reader.cancel().catch(() => {});
    await web.close();
  }
});

// Contract (user request: MCP initialize and tools/list): initialize negotiates protocol 2024-11-05 and advertises the ten supported task and monitor tools.
test('MCP initialize and tools/list expose protocol version and all ten tools', async () => {
  const { server } = makeMcpFixture();
  const initialized = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.deepEqual(initialized.result, {
    protocolVersion: '2024-11-05',
    capabilities: { tools: {} },
    serverInfo: { name: APP_NAME, version: APP_VERSION }
  });

  const listed = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools = listed.result.tools;
  assert.deepEqual(tools.map(item => item.name), [
    'run_task', 'resume_task', 'wait_events', 'list_tasks', 'get_task', 'get_result',
    'cancel_task', 'list_roles', 'list_agents', 'get_quota'
  ]);
  assert.equal(tools.length, 10);
  const runTaskProps = tools.find(item => item.name === 'run_task').inputSchema.properties;
  assert.equal(runTaskProps.exclude.type, 'string');
  const waitEvents = tools.find(item => item.name === 'wait_events').inputSchema.properties;
  assert.equal(waitEvents.any.default, true);
  assert.equal(waitEvents.wakeOnAlert.default, true);
  assert.equal(waitEvents.silenceTimeoutSec.default, 600);
  assert.equal(waitEvents.timeoutSec.default, 0);
  for (const item of tools) {
    assert.ok(item.description?.trim(), `missing description for tool ${item.name}`);
    for (const [propName, prop] of Object.entries(item.inputSchema.properties)) {
      assert.ok(prop.description?.trim(), `missing description for ${item.name}.${propName}`);
    }
  }
});

// Contract (user request: MCP run_task and resume_task): injected planner, runtime preparers, and detached launcher receive the request and return task IDs and launch status.
test('MCP run_task and resume_task use flat injected core dependencies', async () => {
  const { server, calls } = makeMcpFixture();
  const runResponse = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'run_task', arguments: { prompt: 'Implement the feature', role: 'reviewer', model: 'gpt-test', exclude: 'acc1' } }
  });
  const run = toolResult(runResponse);
  assert.equal(run.isError, false);
  assert.deepEqual(run.value, {
    taskId: 'task-new',
    agent: 'codex',
    role: 'reviewer',
    model: 'gpt-test',
    effort: 'high',
    sandbox: 'workspace-write',
    pid: 701,
    status: TASK_STATUS.RUNNING
  });
  assert.deepEqual(calls.resolveExecutionPlan[0], {
    config: { source: 'test-config' },
    overrides: { role: 'reviewer', model: 'gpt-test', exclude: 'acc1' }
  });
  assert.equal(calls.prepareNewTask[0].promptText, 'Implement the feature');
  assert.equal(calls.prepareNewTask[0].homeDir, HOME_DIR);
  assert.equal(calls.prepareNewTask[0].owner, 'owner-test');
  assert.deepEqual(calls.launch[0], { taskId: 'task-new', runNumber: 1, homeDir: HOME_DIR });

  const resumeResponse = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'resume_task', arguments: { taskId: 'task-prior', effort: 'medium' } }
  });
  const resumed = toolResult(resumeResponse);
  assert.equal(resumed.isError, false);
  assert.deepEqual(resumed.value, {
    taskId: 'task-prior', runNumber: 2, pid: 702, status: TASK_STATUS.RUNNING
  });
  assert.deepEqual(calls.prepareResumeTask[0], {
    taskId: 'task-prior',
    input: {
      overrides: { effort: 'medium' },
      homeDir: HOME_DIR,
      config: { source: 'test-config' }
    }
  });
  assert.deepEqual(calls.launch[1], { taskId: 'task-prior', runNumber: 2, homeDir: HOME_DIR });
});

// Contract (user request: wait_events): multiple task IDs are forwarded together, documented defaults become millisecond values, and the caller's abort signal reaches the watcher.
test('MCP wait_events forwards multiple IDs, defaults, and abort signal', async () => {
  const { server, calls } = makeMcpFixture();
  const signal = new AbortController().signal;
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'wait_events', arguments: { taskIds: ['task-a', 'task-b'] } }
  }, { signal });
  const result = toolResult(response);
  assert.equal(result.isError, false);
  assert.deepEqual(result.value, { wakeReason: 'progress', taskIds: ['task-a', 'task-b'] });
  const { watcherKey, ...watchOptions } = calls.watch[0];
  assert.match(watcherKey, /^mcp-[0-9a-f-]+$/);
  assert.deepEqual(watchOptions, {
    taskIds: ['task-a', 'task-b'],
    any: true,
    wakeOnAlert: true,
    homeDir: HOME_DIR,
    silenceTimeoutMs: 600_000,
    timeoutMs: 0,
    signal
  });
});

// Contract (user request: MCP cancel_task and list_roles): these tools delegate through their injected services and preserve the returned values.
test('MCP cancel_task and list_roles delegate to injected services', async () => {
  const { server, calls, roles } = makeMcpFixture();
  const cancel = toolResult(await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'cancel_task', arguments: { taskId: 'task-a', reason: 'operator request' } }
  }));
  assert.equal(cancel.isError, false);
  assert.deepEqual(cancel.value, { cancelled: true, taskId: 'task-a' });
  assert.deepEqual(calls.cancel, [{
    taskId: 'task-a',
    options: { homeDir: HOME_DIR, reason: 'operator request' }
  }]);

  const listedRoles = toolResult(await server.handleMessage({
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_roles', arguments: {} }
  }));
  assert.equal(listedRoles.isError, false);
  assert.deepEqual(listedRoles.value, { roles });
});

// Contract (user request: MCP errors): malformed requests and unknown methods return JSON-RPC errors; invalid tool arguments return a tool error without running the handler.
test('MCP list_tasks forwards date and search filters and validates days', async () => {
  const fixture = makeStore();
  const server = createMcpServer({ homeDir: HOME_DIR, store: fixture.store });
  const list = async args => toolResult(await server.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tasks', arguments: args }
  }));
  const filters = { agent: 'agy', role: 'reviewer', account: 'worker-a', days: 2, query: 'WORKER' };
  assert.equal((await list(filters)).isError, false);
  assert.deepEqual(fixture.calls.listTasks, [{ homeDir: HOME_DIR, ...filters }]);
  assert.equal((await list({ days: 0 })).isError, true);
  assert.equal(fixture.calls.listTasks.length, 1);
});

test('MCP reports protocol errors and invalid tool arguments', async () => {
  const { server, calls } = makeMcpFixture();
  const unknownMethod = await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'missing/method' });
  assert.equal(unknownMethod.error.code, -32601);

  const unknownTool = await server.handleMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} }
  });
  assert.equal(unknownTool.error.code, -32602);

  const invalidArgument = toolResult(await server.handleMessage({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'run_task', arguments: { prompt: '   ' } }
  }));
  assert.equal(invalidArgument.isError, true);
  assert.deepEqual(invalidArgument.value, { error: 'Invalid argument: prompt' });
  assert.equal(calls.prepareNewTask.length, 0);
});

// Contract (user request: MCP stdio framing): a Content-Length request may arrive in fragments and must produce a byte-counted framed JSON-RPC response.
test('MCP stdio accepts fragmented Content-Length frames and frames its reply', async () => {
  const input = new PassThrough();
  const writes = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      writes.push(Buffer.from(chunk));
      callback();
    }
  });
  const server = createMcpServer({ input, output, homeDir: HOME_DIR, store: makeStore().store });
  const serving = server.start();
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: {} });
  const request = Buffer.from(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
  input.write(request.subarray(0, 9));
  input.end(request.subarray(9));
  await serving;

  const wire = Buffer.concat(writes);
  const headerEnd = wire.indexOf('\r\n\r\n');
  assert.notEqual(headerEnd, -1);
  const header = wire.subarray(0, headerEnd).toString('ascii');
  const match = /^Content-Length: (\d+)$/i.exec(header);
  assert.ok(match);
  const body = wire.subarray(headerEnd + 4);
  assert.equal(body.length, Number(match[1]));
  const response = JSON.parse(body.toString('utf8'));
  assert.equal(response.id, 11);
  assert.equal(response.result.protocolVersion, '2024-11-05');
});

// Contract (user request: primary NDJSON framing): notifications produce no response, malformed JSON produces a parse error, and later newline-delimited requests still receive replies.
test('MCP stdio keeps NDJSON notifications silent and continues after parse errors', async () => {
  const input = new PassThrough();
  const writes = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      writes.push(Buffer.from(chunk));
      callback();
    }
  });
  const server = createMcpServer({ input, output, homeDir: HOME_DIR, store: makeStore().store });
  const serving = server.start();
  input.end([
    '{broken json',
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' })
  ].join('\n') + '\n');
  await serving;

  const lines = Buffer.concat(writes).toString('utf8').trimEnd().split('\n');
  assert.equal(lines.length, 2, 'the notification must not add a response line');
  const replies = lines.map(line => JSON.parse(line));
  const parseError = replies.find(reply => reply.error?.code === -32700);
  const pingReply = replies.find(reply => reply.id === 12);
  assert.deepEqual(parseError, {
    jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' }
  });
  assert.deepEqual(pingReply, { jsonrpc: '2.0', id: 12, result: {} });
});

test('POST /api/agents/open-shell launches an account shell with resolved environment', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-open-shell-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const launched = [];
  const web = await startWebServer({
    homeDir,
    port: 0,
    openAccountShell: async options => { launched.push(options); }
  });
  t.after(() => web.close());

  const res = await fetch(`${web.url}/api/agents/open-shell`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.url },
    body: JSON.stringify({ agent: 'agy', alias: 'work', authMode: 'isolated' })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.agent, 'agy');
  assert.equal(body.alias, 'work');
  assert.equal(launched.length, 1);
  assert.equal(launched[0].agentId, 'agy');
  assert.equal(launched[0].alias, 'work');
  assert.equal(body.authMode, 'isolated');
  assert.deepEqual(launched[0].env, { AGY_UNIFIED_LOGIN: 'false' });
  assert.deepEqual(launched[0].unset, ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH']);

  const invalidMode = await fetch(`${web.url}/api/agents/open-shell`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.url },
    body: JSON.stringify({ agent: 'agy', alias: 'work', authMode: 'invalid' })
  });
  assert.equal(invalidMode.status, 400);

  const unsupported = await fetch(`${web.url}/api/agents/open-shell`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.url },
    body: JSON.stringify({ agent: 'command-code', alias: 'work', authMode: 'isolated' })
  });
  assert.equal(unsupported.status, 400);
});

// Contract: event lists hide tool details by default (CLI/MCP), while the web
// dashboard opts in to a one-line summary naming the tool and any subagent details.
test('recentEvents adds tool summaries only when the dashboard opts in', async () => {
  const events = [
    { type: EVENT_TYPES.TOOL_START, taskId: 'tsk_1', timestamp: startedAt, run: 1,
      tool: 'invoke_subagent', toolCallId: 'agy-session:17',
      input: { subagents: [{ type_name: 'research', role: 'Core Researcher' }] } },
    { type: EVENT_TYPES.PROGRESS_REPORT, taskId: 'tsk_1', timestamp: startedAt, run: 1, text: '조사 중' }
  ];
  const store = { readEvents: async () => ({ events }) };

  const plain = await recentEvents(store, 'tsk_1', { homeDir: HOME_DIR });
  assert.equal(plain[0].tool, 'invoke_subagent');
  assert.equal(plain[0].summary, undefined);
  assert.equal(Object.hasOwn(plain[0], 'input'), false);

  const summarized = await recentEvents(store, 'tsk_1', { homeDir: HOME_DIR, summarize: true });
  assert.equal(summarized[0].summary, 'invoke_subagent · research · Core Researcher');
  assert.equal(Object.hasOwn(summarized[0], 'input'), false, 'raw tool input is never exposed');
  assert.equal(summarized[1].text, '조사 중');
});
