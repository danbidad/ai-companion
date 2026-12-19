import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { BIN_PATH } from '../src/contracts.mjs';
import { initConfig, listRoles, loadConfig, saveUserConfig } from '../src/core/config.mjs';
import { resolveExecutionPlanAsync } from '../src/core/execution-plan.mjs';
import { createTask, listTasks, readTask } from '../src/core/store.mjs';
import { prepareNewTask } from '../src/core/worker-runtime.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';

const execFileAsync = promisify(execFile);
const hour = 3_600_000;
const sandboxModes = ['read-only', 'workspace-write', 'danger'];

async function makeHome(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-role-candidates-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

function makeAdapter(id, { available = true, usage } = {}) {
  const adapter = {
    id,
    displayName: id,
    kind: 'plugin',
    capabilities: {
      streaming: false,
      resume: false,
      multiAccount: Boolean(usage),
      quotaAware: Boolean(usage),
      structuredOutput: 'prompt-enforced',
      sandboxModes
    },
    async checkAvailability() { return { available }; },
    async execute() { return { rawOutput: 'fixture', exitCode: 0 }; }
  };
  if (usage) {
    adapter.quotaProvider = {
      readAccountUsage: ({ alias, now }) => usage[alias]
        ? { source: 'local', ...usage[alias], fiveHourReset: now + hour, weeklyReset: now + 24 * hour }
        : null
    };
  }
  return adapter;
}

function makeRegistry(adapters) {
  const byId = new Map(adapters.map(adapter => [adapter.id, adapter]));
  return { get: id => byId.get(id) ?? null };
}

function makeRoutingConfig(role, agentIds = []) {
  return {
    defaultAgent: role.agent,
    defaultSandbox: 'read-only',
    defaultEffort: 'medium',
    roles: { [role.name]: role },
    agents: Object.fromEntries(agentIds.map(id => [id, { accounts: {} }]))
  };
}

async function runCli(homeDir, args) {
  const { stdout } = await execFileAsync(process.execPath, [BIN_PATH, ...args], {
    cwd: path.dirname(BIN_PATH),
    env: { ...process.env, AI_COMPANION_HOME: homeDir },
    timeout: 30_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

// Contract (delegated role-candidate decision): a candidate supplies its agent,
// model, effort, sandbox and quota cost, while absent quota observations rotate
// from the last actually assigned ordered candidate, including Main.
test('unobserved quota rotates from the last assignment; dry-run and explicit-agent preparation do not advance it', async t => {
  const homeDir = await makeHome(t);
  const role = {
    name: 'route', agent: 'main-agent', model: 'main-model', effort: 'high', sandbox: 'read-only', quotaCost5h: 8,
    candidates: [
      { id: 'first', agent: 'first-agent', model: 'first-model', effort: 'low', sandbox: 'workspace-write', quotaCost5h: 13 },
      { id: 'second', agent: 'second-agent', model: 'second-model', effort: 'medium', sandbox: 'danger', quotaCost5h: 21 }
    ]
  };
  const config = makeRoutingConfig(role, ['main-agent', 'first-agent', 'second-agent']);
  const registry = makeRegistry(['main-agent', 'first-agent', 'second-agent'].map(id => makeAdapter(id)));
  createTask({ role: role.name, roleSelection: { role: role.name, candidateId: 'first', sequence: 12 } }, 'prior assignment', { homeDir });

  const options = { config, registry, homeDir, role: role.name };
  const preview = await resolveExecutionPlanAsync(options);
  assert.equal(preview.roleSelection.candidateId, 'second');
  assert.equal(preview.roleSelection.sequence, 13);
  assert.equal(preview.agent, 'second-agent');
  assert.equal(preview.model, 'second-model');
  assert.equal(preview.effort, 'medium');
  assert.equal(preview.sandbox, 'danger');
  assert.equal(preview.quotaCost5h, 21);
  assert.equal(listTasks({ homeDir }).length, 1, 'a preview must not save an assignment');

  const explicit = await resolveExecutionPlanAsync({
    ...options,
    agent: 'second-agent',
    prepare: plan => prepareNewTask({ promptText: 'explicit agent', plan, homeDir })
  });
  assert.equal(explicit.agent, 'second-agent');
  assert.equal(Object.hasOwn(explicit, 'roleSelection'), false, 'an explicit agent bypasses rotation metadata');

  const next = await resolveExecutionPlanAsync(options);
  assert.equal(next.roleSelection.candidateId, 'second');
  assert.equal(next.roleSelection.sequence, 13, 'dry-run and explicit-agent requests leave the next turn unchanged');
});

// Contract (delegated role-candidate decision): candidates with confirmed quota
// are compared by their observed headroom even when rotation would try another
// candidate first; unavailable agents and confirmed exhaustion are excluded.
test('observed quota overrides turn order and unavailable or exhausted candidates are skipped', async t => {
  const homeDir = await makeHome(t);
  const role = {
    name: 'quota-route', agent: 'quota-main', model: 'main-model', effort: 'high', sandbox: 'read-only', quotaCost5h: 9,
    candidates: [
      { id: 'sub', agent: 'quota-sub', model: 'sub-model', effort: 'low', sandbox: 'workspace-write', quotaCost5h: 24 },
      { id: 'offline', agent: 'missing-agent', model: 'offline-model', effort: 'medium', sandbox: 'danger', quotaCost5h: 5 }
    ]
  };
  const config = makeRoutingConfig(role, ['quota-main', 'quota-sub']);
  config.agents['quota-main'].accounts = { only: { home: path.join(homeDir, 'main-profile') } };
  config.agents['quota-sub'].accounts = { only: { home: path.join(homeDir, 'sub-profile') } };
  const adapters = [
    makeAdapter('quota-main', { usage: { only: { fiveHourRemaining: 91, weeklyRemaining: 92 } } }),
    makeAdapter('quota-sub', { usage: { only: { fiveHourRemaining: 88, weeklyRemaining: 28 } } })
  ];
  const registry = makeRegistry(adapters);
  createTask({ role: role.name, roleSelection: { role: role.name, candidateId: 'main', sequence: 4 } }, 'last Main assignment', { homeDir });

  const quotaPreferred = await resolveExecutionPlanAsync({ config, registry, homeDir, role: role.name });
  assert.equal(quotaPreferred.roleSelection.candidateId, 'main', 'better observed quota wins over the next round-robin turn');
  assert.equal(quotaPreferred.roleSelection.reason, 'quota');
  assert.equal(quotaPreferred.agent, 'quota-main');
  assert.equal(quotaPreferred.quotaCost5h, 9);
  assert.equal(quotaPreferred.selection.fiveHourNeeded, 9, 'quota probing uses the selected Main cost');

  const filteredHome = await makeHome(t);
  const filteredRole = {
    name: 'filtered-route', agent: 'unregistered-main', model: 'main', effort: 'high', sandbox: 'read-only', quotaCost5h: 5,
    candidates: [
      { id: 'exhausted', agent: 'exhausted-agent', model: 'exhausted', effort: 'low', sandbox: 'read-only', quotaCost5h: 20 },
      { id: 'unavailable', agent: 'unregistered-sub', model: 'missing', effort: 'low', sandbox: 'read-only', quotaCost5h: 5 },
      { id: 'usable', agent: 'usable-agent', model: 'usable-model', effort: 'medium', sandbox: 'workspace-write', quotaCost5h: 17 }
    ]
  };
  const filteredConfig = makeRoutingConfig(filteredRole, ['exhausted-agent', 'usable-agent']);
  filteredConfig.agents['exhausted-agent'].accounts = { only: { home: path.join(filteredHome, 'exhausted-profile') } };
  const filteredRegistry = makeRegistry([
    makeAdapter('exhausted-agent', { usage: { only: { fiveHourRemaining: 2, weeklyRemaining: 80 } } }),
    makeAdapter('usable-agent')
  ]);
  createTask({ role: filteredRole.name, roleSelection: { role: filteredRole.name, candidateId: 'main', sequence: 1 } }, 'last Main assignment', { homeDir: filteredHome });

  const fallback = await resolveExecutionPlanAsync({
    config: filteredConfig, registry: filteredRegistry, homeDir: filteredHome, role: filteredRole.name
  });
  assert.equal(fallback.roleSelection.candidateId, 'usable');
  assert.equal(fallback.roleSelection.reason, 'round_robin');
  assert.equal(fallback.agent, 'usable-agent');
  assert.equal(fallback.model, 'usable-model');
  assert.equal(fallback.quotaCost5h, 17);
});

test('sequential routing probes Main first and advances only when earlier agents cannot take the run', async t => {
  const homeDir = await makeHome(t);
  const role = {
    name: 'priority-route', agent: 'main-agent', model: 'main-model', effort: 'medium', sandbox: 'read-only', routingMode: 'sequential', quotaCost5h: 0,
    candidates: [
      { id: 'first', agent: 'first-agent', model: 'first-model', effort: 'medium', sandbox: 'read-only', quotaCost5h: 5 },
      { id: 'second', agent: 'second-agent', model: 'second-model', effort: 'medium', sandbox: 'read-only', quotaCost5h: 5 }
    ]
  };
  const ids = ['main-agent', 'first-agent', 'second-agent'];
  const config = makeRoutingConfig(role, ids);
  for (const id of ids) config.agents[id].accounts = { only: { home: path.join(homeDir, id) } };
  const mainUsage = { fiveHourRemaining: 10, weeklyRemaining: 50 };
  const firstUsage = { fiveHourRemaining: 60, weeklyRemaining: 80 };
  const registry = makeRegistry([
    makeAdapter(ids[0], { usage: { only: mainUsage } }),
    makeAdapter(ids[1], { usage: { only: firstUsage } }),
    makeAdapter(ids[2])
  ]);
  const probes = [];
  const options = { config, registry, homeDir, role: role.name, checkAvailability(adapter) {
    probes.push(adapter.id);
    return adapter.checkAvailability();
  } };
  createTask({ role: role.name, roleSelection: { role: role.name, candidateId: 'main', sequence: 4 } }, 'seed history', { homeDir });

  const main = await resolveExecutionPlanAsync(options);
  assert.equal(main.roleSelection.candidateId, 'main');
  assert.equal(main.roleSelection.reason, 'sequential');
  assert.deepEqual(probes.splice(0), ids.slice(0, 1));

  mainUsage.fiveHourRemaining = 0;
  assert.equal((await resolveExecutionPlanAsync(options)).roleSelection.candidateId, 'first');
  assert.deepEqual(probes.splice(0), ids.slice(0, 2));

  firstUsage.weeklyRemaining = 0;
  assert.equal((await resolveExecutionPlanAsync(options)).roleSelection.candidateId, 'second');
  assert.deepEqual(probes.splice(0), ids);

  delete mainUsage.fiveHourRemaining;
  delete mainUsage.weeklyRemaining;
  assert.equal((await resolveExecutionPlanAsync(options)).roleSelection.candidateId, 'main');
  assert.deepEqual(probes, ids.slice(0, 1));
});

test('a saved Main position is used for sequential priority and round-robin turns', async t => {
  const homeDir = await makeHome(t);
  const role = {
    name: 'reordered-route', agent: 'main-agent', model: 'main-model', effort: 'medium', sandbox: 'read-only',
    routingMode: 'sequential', mainPosition: 1,
    candidates: [
      { id: 'first', agent: 'first-agent', model: 'first-model', effort: 'medium', sandbox: 'read-only' },
      { id: 'second', agent: 'second-agent', model: 'second-model', effort: 'medium', sandbox: 'read-only' }
    ]
  };
  const ids = ['main-agent', 'first-agent', 'second-agent'];
  saveUserConfig(makeRoutingConfig(role, ids), { homeDir });
  const config = loadConfig({ homeDir });
  assert.equal(config.roles[role.name].mainPosition, 1);

  const unavailable = new Set();
  const options = {
    config, homeDir, role: role.name, registry: makeRegistry(ids.map(id => makeAdapter(id))),
    checkAvailability: (_, id) => ({ available: !unavailable.has(id) })
  };
  const first = await resolveExecutionPlanAsync(options);
  assert.equal(first.roleSelection.candidateId, 'first');
  assert.equal(first.roleSelection.position, 0);
  assert.equal(first.model, 'first-model');

  unavailable.add('first-agent');
  const main = await resolveExecutionPlanAsync(options);
  assert.equal(main.roleSelection.candidateId, 'main');
  assert.equal(main.roleSelection.position, 1);
  assert.equal(main.model, 'main-model');

  unavailable.clear();
  config.roles[role.name].routingMode = 'distribution';
  const prepare = () => resolveExecutionPlanAsync({
    ...options,
    prepare: plan => prepareNewTask({ promptText: 'reordered request', plan, homeDir })
  });
  for (const expected of ['first', 'main', 'second', 'first']) {
    assert.equal((await prepare()).roleSelection.candidateId, expected);
  }
});

// Simultaneous requests must re-read saved assignments under the role lock.
test('concurrent preparations persist unique sequential candidate turns', async t => {
  const homeDir = await makeHome(t);
  const role = {
    name: 'concurrent-route', agent: 'main-agent', model: 'main-model', effort: 'high', sandbox: 'read-only', quotaCost5h: 5,
    candidates: [
      { id: 'sub-a', agent: 'agent-a', model: 'model-a', effort: 'medium', sandbox: 'workspace-write', quotaCost5h: 7 },
      { id: 'sub-b', agent: 'agent-b', model: 'model-b', effort: 'low', sandbox: 'danger', quotaCost5h: 11 }
    ]
  };
  const config = makeRoutingConfig(role, ['main-agent', 'agent-a', 'agent-b']);
  const registry = makeRegistry(['main-agent', 'agent-a', 'agent-b'].map(id => makeAdapter(id)));
  const prepare = () => resolveExecutionPlanAsync({
    config, registry, homeDir, role: role.name,
    prepare: plan => prepareNewTask({ promptText: 'concurrent request', plan, homeDir })
  });

  await Promise.all(Array.from({ length: 5 }, prepare));
  const assignments = listTasks({ homeDir }).map(task => task.roleSelection)
    .sort((a, b) => a.sequence - b.sequence);
  assert.deepEqual(assignments.map(item => item.sequence), [1, 2, 3, 4, 5]);
  assert.deepEqual(assignments.map(item => item.candidateId), ['main', 'sub-a', 'sub-b', 'main', 'sub-a']);
  assert.ok(assignments.every(item => item.reason === 'round_robin'));
});

// Contract (delegated role-candidate decision): saving roleOrder preserves its
// requested name order and retains pre-existing roles. New CLI and MCP requests
// apply the selected candidate's fields; dry-run, explicit-agent and resume do
// not consume a turn.
test('CLI dry-run, explicit-agent, resume and MCP requests preserve candidate assignments and fields', async t => {
  const homeDir = await makeHome(t);
  initConfig({ homeDir });
  const worker = path.join(homeDir, 'mock-agent.mjs');
  await writeFile(worker, [
    'for await (const chunk of process.stdin) { void chunk; }',
    "process.stdout.write('mock completed\\n');"
  ].join('\n'));

  const config = loadConfig({ homeDir });
  const oldRoles = Object.keys(config.roles);
  const roleName = 'routing-fixture';
  const workspace = path.join(homeDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  config.roleOrder = [roleName, 'implement'];
  config.customAdapters = {
    'routing-main': {
      type: 'cli', command: process.execPath, args: [worker], promptViaStdin: true,
      sandboxModes, versionArgs: ['--version']
    },
    'routing-sub': {
      type: 'cli', command: process.execPath, args: [worker], promptViaStdin: true,
      sandboxModes, versionArgs: ['--version']
    }
  };
  config.agents['routing-main'] = { defaultModel: 'agent-main-default', defaultEffort: 'high', accounts: {} };
  config.agents['routing-sub'] = { defaultModel: 'agent-sub-default', defaultEffort: 'medium', accounts: {} };
  config.roles[roleName] = {
    description: 'Temporary role-candidate test role.', agent: 'routing-main', model: 'model-main',
    effort: 'low', sandbox: 'read-only', quotaCost5h: 7,
    candidates: [{
      id: 'sub', agent: 'routing-sub', model: 'model-sub', effort: 'medium', sandbox: 'workspace-write', quotaCost5h: 23
    }]
  };
  const saved = saveUserConfig(config, { homeDir });
  assert.deepEqual(saved.roleOrder, [roleName, 'implement']);
  assert.deepEqual(listRoles(saved).map(role => role.name).slice(0, 2), [roleName, 'implement']);
  assert.ok(oldRoles.every(name => Object.hasOwn(saved.roles, name)), 'saving order retains every existing role');

  const dryRun = await runCli(homeDir, [
    'run', '--role', roleName, '--cwd', workspace, '--dry-run', '--json', 'preview only'
  ]);
  assert.deepEqual([
    dryRun.plan.agent, dryRun.plan.model, dryRun.plan.effort, dryRun.plan.sandbox, dryRun.plan.quotaCost5h,
    dryRun.plan.roleSelection.candidateId
  ], ['routing-main', 'model-main', 'low', 'read-only', 7, 'main']);
  assert.equal(listTasks({ homeDir }).length, 0, 'CLI dry-run does not create an assignment record');

  const explicitRun = await runCli(homeDir, [
    'run', '--role', roleName, '--agent', 'routing-sub', '--cwd', workspace,
    '--no-protocol', '--json', 'explicit agent'
  ]);
  const explicitTask = readTask(explicitRun.task.taskId, { homeDir });
  assert.equal(explicitTask.agent, 'routing-sub');
  assert.equal(Object.hasOwn(explicitTask, 'roleSelection'), false, 'explicit agent does not use role rotation');

  const mainRun = await runCli(homeDir, [
    'run', '--role', roleName, '--cwd', workspace, '--no-protocol', '--json', 'select Main'
  ]);
  const mainTask = readTask(mainRun.task.taskId, { homeDir });
  assert.deepEqual([
    mainTask.agent, mainTask.model, mainTask.effort, mainTask.sandbox, mainTask.quotaCost5h,
    mainTask.roleSelection.candidateId, mainTask.roleSelection.sequence
  ], ['routing-main', 'model-main', 'low', 'read-only', 7, 'main', 1]);

  const resumed = await runCli(homeDir, ['resume', mainTask.taskId, '--json']);
  assert.equal(resumed.task.runCount, 2);
  assert.equal(resumed.task.roleSelection.candidateId, 'main');
  assert.equal(resumed.task.roleSelection.sequence, 1, 'resume keeps the original assignment turn');

  const launched = [];
  const mcp = createMcpServer({
    homeDir,
    launchDetachedWorker: async options => {
      launched.push(options);
      return { pid: 12345, status: 'starting' };
    }
  });
  const response = await mcp.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'run_task', arguments: { prompt: 'select ordered Sub', role: roleName, cwd: workspace, noProtocol: true } }
  });
  assert.equal(response.error, undefined);
  const mcpRun = JSON.parse(response.result.content[0].text);
  const mcpTask = readTask(mcpRun.taskId, { homeDir });
  assert.deepEqual([
    mcpRun.agent, mcpRun.model, mcpRun.effort, mcpRun.sandbox,
    mcpTask.quotaCost5h, mcpTask.roleSelection.candidateId, mcpTask.roleSelection.sequence
  ], ['routing-sub', 'model-sub', 'medium', 'workspace-write', 23, 'sub', 2]);
  assert.equal(launched.length, 1);
  assert.deepEqual(launched[0], { taskId: mcpRun.taskId, runNumber: 1, homeDir });
});
