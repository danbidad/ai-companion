import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  getConfigMeta,
  getDefaultConfig,
  initConfig,
  listRoles,
  loadConfig,
  resolveExecutionPlan,
  saveConfig,
  saveUserConfig,
  validateConfig
} from '../src/core/config.mjs';
import {
  appendEvent,
  createTask,
  gcTasks,
  indexPath,
  listTasks,
  readEvents,
  readResult,
  readTask,
  updateTaskMeta,
  writeResult
} from '../src/core/store.mjs';
import {
  loadSchema,
  resolveSchemaPath,
  validateStructuredOutput
} from '../src/core/schema-validator.mjs';
import { createWatchdog } from '../src/core/watchdog.mjs';
import { watchTasks } from '../src/core/watcher.mjs';
import { getAgentQuotaSummary, selectAccount } from '../src/core/account-router.mjs';
import { cancelTask, prepareNewTask, prepareResumeTask, runTaskWorker } from '../src/core/worker-runtime.mjs';
import { launchDetachedWorker } from '../src/core/detached-runner.mjs';
import { acquirePidLock, acquirePidLockSync } from '../src/utils/lock.mjs';
import { isProcessAlive, matchesCreationTime } from '../src/utils/process.mjs';
import { TASK_STATUS, WARNING_TYPES } from '../src/contracts.mjs';

async function makeHome(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'ai-companion-core-test-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

function assertSync(value, description) {
  assert.equal(typeof value?.then, 'undefined', `${description} must be synchronous`);
  return value;
}

// Delegated acceptance contract: config init/load/save are synchronous; role
// overlays may add roles and delete defaults with null; each explicit plan
// field outranks role, agent, and global defaults so callers can rely on CLI
// overrides without losing role defaults. Source: src/core/config.mjs contract.
test('config supports sync persistence, role merge/deletion, precedence, and validation', async t => {
  const homeDir = await makeHome(t);
  const initialized = assertSync(initConfig({ homeDir, importCodex: false }), 'initConfig');
  assert.equal(initialized.agents.codex.accounts && Object.keys(initialized.agents.codex.accounts).length, 0);
  assertSync(loadConfig({ homeDir }), 'loadConfig');

  const patch = {
    defaultAgent: 'global-agent',
    defaultModel: 'global-model',
    agents: {
      'agent-default': { defaultModel: 'agent-model', defaultEffort: 'low' }
    },
    roles: {
      custom: { agent: 'agent-default', model: 'role-model', effort: 'high', sandbox: 'read-only' },
      review: null
    }
  };
  assert.equal(assertSync(saveConfig(patch, { homeDir }), 'saveConfig'), patch);
  const config = assertSync(loadConfig({ homeDir }), 'loadConfig');

  assert.ok(config.roles.custom, 'custom role is merged into defaults');
  assert.equal(Object.hasOwn(config.roles, 'review'), false, 'null removes a built-in role');
  assert.ok(listRoles(config).some(role => role.name === 'custom'));
  assert.ok(!listRoles(config).some(role => role.name === 'review'));
  assert.equal(resolveExecutionPlan({ config, role: 'custom' }).model, 'role-model');
  assert.equal(resolveExecutionPlan({ config, role: 'custom', model: 'explicit-model' }).model, 'explicit-model');
  assert.equal(resolveExecutionPlan({ config, agent: 'agent-default' }).model, 'agent-model');
  assert.equal(resolveExecutionPlan({ config }).model, 'global-model');

  assert.throws(() => resolveExecutionPlan({ config, role: 'missing-role' }), /Unknown role/);
  assert.throws(() => resolveExecutionPlan({ config, effort: 'impossible' }), /Invalid effort/);
  assert.throws(() => resolveExecutionPlan({ config, sandbox: 'unrestricted' }), /Invalid sandbox/);
  assert.throws(() => resolveExecutionPlan({ config, account: 'one', pool: 'pool-a' }), /cannot be combined/);
});

// Regression contract: persisted user edits validate with useful field paths,
// and saving a full config writes tombstones for omitted defaults so merging
// the file on a later load does not restore deleted roles or accounts.
test('config validates field paths, reports metadata, and persists default deletions', async t => {
  const homeDir = await makeHome(t);
  // Point the legacy-default reader at this test's temp directory so config
  // metadata and account tombstones never read or change real user config.
  const legacyHome = path.join(homeDir, 'isolated-legacy-home');
  const legacyAccountsFile = path.join(legacyHome, '.agents', 'skills', 'codex-orchestrator', 'references', 'accounts.json');
  await mkdir(path.dirname(legacyAccountsFile), { recursive: true });
  await writeFile(legacyAccountsFile, JSON.stringify({ accounts: { fixture: { home: path.join(homeDir, 'account-fixture') } } }));
  const originalHomedir = os.homedir;
  os.homedir = () => legacyHome;
  t.after(() => { os.homedir = originalHomedir; });

  const beforeSave = getConfigMeta({ homeDir });
  assert.equal(beforeSave.exists, false);
  assert.equal(beforeSave.configPath, path.join(homeDir, 'config.json'));
  assert.ok(beforeSave.config.roles.explore);
  assert.ok(beforeSave.options.sandboxModes.includes('read-only'));

  for (const [candidate, fieldPath] of [
    [[], 'config'],
    [{ defaultSandbox: 'unrestricted' }, 'defaultSandbox'],
    [{ roles: { review: { effort: 'impossible' } } }, 'roles.review.effort'],
    [{ agents: { codex: { accounts: [] } } }, 'agents.codex.accounts'],
    [{ watchdog: { inactivityMs: -1 } }, 'watchdog.inactivityMs'],
    [{ watchdog: { inactivityMs: Number.MAX_SAFE_INTEGER + 1 } }, 'watchdog.inactivityMs'],
    [{ agents: { codex: { quotaCommand: '' } } }, 'agents.codex.quotaCommand'],
    [{ agents: { codex: { quotaCommand: [''] } } }, 'agents.codex.quotaCommand'],
    [{ customAdapters: { fixture: { type: 'cli', command: 'fixture', spawnCommand: 'forbidden' } } },
      'customAdapters.fixture.spawnCommand']
  ]) {
    assert.throws(() => validateConfig(candidate), error => {
      assert.ok(error instanceof TypeError);
      assert.ok(error.message.includes(fieldPath), `expected validation error to identify ${fieldPath}: ${error.message}`);
      return true;
    });
  }

  try {
    os.homedir = () => legacyHome;
    const defaults = getDefaultConfig();
    validateConfig(defaults);
    const nextConfig = structuredClone(defaults);
    nextConfig.roles.custom = { agent: 'codex', model: 'test-model', sandbox: 'read-only' };
    delete nextConfig.roles.review;
    delete nextConfig.agents.codex.accounts;
    nextConfig.customAdapters = { fixture: { type: 'cli', command: process.execPath, args: [] } };

    const saved = saveUserConfig(nextConfig, { homeDir });
    assert.ok(saved.roles.custom);
    assert.equal(Object.hasOwn(saved.roles, 'review'), false);
    assert.deepEqual(saved.agents.codex.accounts, {});
    assert.ok(saved.customAdapters.fixture);

    const persisted = JSON.parse(await readFile(path.join(homeDir, 'config.json'), 'utf8'));
    assert.equal(persisted.roles.review, null, 'omitted default roles are persisted as tombstones');
    assert.equal(persisted.agents.codex.accounts.fixture, null, 'omitted default accounts are persisted as tombstones');

    const reloaded = loadConfig({ homeDir });
    assert.equal(Object.hasOwn(reloaded.roles, 'review'), false);
    assert.deepEqual(reloaded.agents.codex.accounts, {});

    const afterSave = getConfigMeta({ homeDir });
    assert.equal(afterSave.exists, true);
    assert.equal(afterSave.configPath, beforeSave.configPath);
    assert.equal(Object.hasOwn(afterSave.config.roles, 'review'), false);
  } finally {
    os.homedir = originalHomedir;
  }
});

// Delegated acceptance contract: task mutations update the durable index,
// event cursors count UTF-8 bytes, summaries remain readable, recovery rebuilds
// a missing index, and GC marks dead active workers lost; these records drive
// monitoring and resume after process restarts. Source: src/core/store.mjs.
test('store persists task updates, byte offsets, result summaries, index recovery, and GC', async t => {
  const homeDir = await makeHome(t);
  const task = createTask({ agent: 'mock-agent', status: TASK_STATUS.RUNNING, phase: 'running', pid: 987654 }, 'prompt', { homeDir });
  assert.equal(readTask(task.taskId, { homeDir }).status, TASK_STATUS.RUNNING);

  const first = appendEvent(task.taskId, { type: 'activity', phase: 'planning', label: '초기 작업' }, { homeDir });
  const second = appendEvent(task.taskId, { type: 'progress.report', text: '[진행 2/3] 결과 확인' }, { homeDir });
  const firstPage = readEvents(task.taskId, { homeDir, fromOffset: 0, limit: 1 });
  assert.deepEqual(firstPage.events, [first]);
  assert.equal(firstPage.nextOffset, Buffer.byteLength(JSON.stringify(first) + '\n'));
  assert.ok(firstPage.nextOffset > JSON.stringify(first).length, 'offset counts encoded bytes for Korean text');
  const secondPage = readEvents(task.taskId, { homeDir, fromOffset: firstPage.nextOffset });
  assert.deepEqual(secondPage.events, [second]);
  assert.deepEqual(readTask(task.taskId, { homeDir }).progress, { current: 2, total: 3, label: '결과 확인' });

  updateTaskMeta(task.taskId, { lastMessage: '요약 업데이트', owner: 'owner-a' }, { homeDir });
  assert.equal(readTask(task.taskId, { homeDir }).lastMessage, '요약 업데이트');
  writeResult(task.taskId, { summary: '완료 요약', status: TASK_STATUS.RUNNING }, { homeDir });
  assert.equal(readResult(task.taskId, { homeDir }).summary, '완료 요약');
  assert.equal(listTasks({ homeDir }).length, 1);

  await unlink(indexPath(homeDir));
  assert.equal(listTasks({ homeDir })[0].taskId, task.taskId, 'missing index is reconstructed from task metadata');
  assert.match(await readFile(indexPath(homeDir), 'utf8'), new RegExp(task.taskId));

  const gc = await gcTasks({ homeDir, inspector: () => false });
  assert.equal(gc.closed.length, 1);
  assert.equal(gc.closed[0].status, TASK_STATUS.LOST);
  assert.equal(readTask(task.taskId, { homeDir }).status, TASK_STATUS.LOST);
});

// Delegated acceptance contract: the four bundled schema presets resolve to
// packaged files, fenced JSON is parsed before validation, and unsupported
// schemas fail clearly instead of silently accepting output. Source: assets/schemas/*.json.
test('schema validator resolves presets, accepts fenced JSON, and rejects invalid schema', async t => {
  const homeDir = await makeHome(t);
  for (const preset of ['code-change', 'investigate', 'test-run', 'review']) {
    const resolved = resolveSchemaPath(preset, homeDir, { homeDir });
    assert.equal(resolved.preset, preset);
    assert.equal(loadSchema(resolved.path).type, 'object');
  }

  const schemaPath = resolveSchemaPath('test-run', homeDir, { homeDir }).path;
  const schema = loadSchema(schemaPath);
  const value = {
    status: 'completed', summary: 'All checks passed.', test_files: ['tests/core.test.mjs'],
    product_files_untouched: true, test_results: [], blockers: []
  };
  const validated = validateStructuredOutput('```json\n' + JSON.stringify(value) + '\n```', schema);
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.parsed, value);
  assert.equal(validateStructuredOutput('{"status":"unknown"}', schema).valid, false);

  const invalidPath = path.join(homeDir, 'invalid.schema.json');
  await writeFile(invalidPath, JSON.stringify({ type: 'integerish' }));
  assert.throws(() => loadSchema(invalidPath), /Unsupported type integerish/);
});

// Delegated acceptance contract: watchdog thresholds are based on injected
// time and report/activity state, and callbacks receive warning/progress event
// envelopes with their specific warning types and parsed Korean markers.
test('watchdog emits inactivity, missing-report, no-report, and Korean progress envelopes', () => {
  let now = 0;
  const warnings = [];
  const progress = [];
  const watchdog = createWatchdog({
    taskId: 'tsk_watchdog',
    now: () => now,
    config: { inactivityMs: 10, initialReportMs: 20, noReportMs: 15, repeatMs: 100, exitGraceMs: -1 },
    onWarning: event => warnings.push(event),
    onProgress: event => progress.push(event)
  });

  now = 11;
  watchdog.check();
  assert.ok(warnings.some(event => event.warningType === WARNING_TYPES.WORKER_INACTIVITY));
  now = 20;
  watchdog.check();
  assert.ok(warnings.some(event => event.warningType === WARNING_TYPES.MISSING_INITIAL_REPORT));
  now = 21;
  const report = watchdog.report('[진행 1/3] 탐색');
  assert.equal(progress[0].type, 'progress.report');
  assert.equal(report.sequence, 1);
  assert.deepEqual(report.progress, { current: 1, total: 3, label: '탐색' });
  now = 37;
  watchdog.check();
  assert.ok(warnings.some(event => event.warningType === WARNING_TYPES.WORKER_NO_REPORT));
  assert.ok(warnings.every(event => event.type === 'warning' && event.taskId === 'tsk_watchdog'));
  watchdog.stop();
});

// Delegated acceptance contract: watch accepts multiple task IDs and returns
// aligned task/result arrays when `any` completes; wake-on-alert recognizes an
// initial report and warnings, then persists per-task byte cursors so a resumed
// watcher delivers neither alert twice. Source: src/core/watcher.mjs.
test('watcher handles multiple tasks, alerts, and resumes cursors without duplicates', async t => {
  const homeDir = await makeHome(t);
  const completed = createTask({ status: TASK_STATUS.COMPLETED, phase: 'completed', exitCode: 0, completedAt: new Date().toISOString() }, 'done', { homeDir });
  const active = createTask({ status: TASK_STATUS.STARTING, phase: 'starting' }, 'active', { homeDir });
  writeResult(completed.taskId, { taskId: completed.taskId, runNumber: 1, status: TASK_STATUS.COMPLETED, summary: 'done' }, { homeDir });

  const anyResult = await watchTasks({ taskIds: [active.taskId, completed.taskId], homeDir, any: true, timeoutMs: 100, pollIntervalMs: 1 });
  assert.equal(anyResult.status, TASK_STATUS.COMPLETED);
  assert.deepEqual(anyResult.tasks.map(task => task.taskId), [active.taskId, completed.taskId]);
  assert.equal(anyResult.results[1].summary, 'done');
  assert.equal(anyResult.results[0], null);

  const watcherKey = 'cursor-test';
  appendEvent(active.taskId, { type: 'progress.report', sequence: 1, text: '[진행 1/2] 시작' }, { homeDir });
  const initial = await watchTasks({ taskIds: [active.taskId], homeDir, wakeOnAlert: true, watcherKey, timeoutMs: 100, pollIntervalMs: 1, silenceTimeoutMs: 0 });
  assert.equal(initial.status, 'alert');
  assert.equal(initial.alerts[0].kind, 'initial_report');

  appendEvent(active.taskId, { type: 'warning', warningType: WARNING_TYPES.MISSING_INITIAL_REPORT, message: 'late start' }, { homeDir });
  const observed = [];
  const warning = await watchTasks({ taskIds: [active.taskId], homeDir, wakeOnAlert: true, watcherKey, timeoutMs: 100, pollIntervalMs: 1, silenceTimeoutMs: 0, onEvent: event => observed.push(event) });
  assert.equal(warning.status, 'alert');
  assert.equal(warning.alerts[0].kind, 'warning');
  assert.deepEqual(observed.map(event => event.warningType), [WARNING_TYPES.MISSING_INITIAL_REPORT]);

  const resumedEvents = [];
  const resumed = await watchTasks({ taskIds: [active.taskId], homeDir, wakeOnAlert: true, watcherKey, timeoutMs: 8, pollIntervalMs: 1, silenceTimeoutMs: 0, onEvent: event => resumedEvents.push(event) });
  assert.equal(resumed.status, 'timeout');
  assert.deepEqual(resumedEvents, []);
});

// Delegated acceptance contract: quota-aware routing chooses an account with
// enough headroom after active-task costs and picks reserved in the prior 60s;
// diagnostics expose those deductions, and exhaustion names remaining quota
// and the reset time. Source: src/core/account-router.mjs quota provider contract.
test('account router selects by remaining quota, accounts for work/reservations, and reports exhaustion', async t => {
  const homeDir = await makeHome(t);
  const now = 1_800_000_000_000;
  const hourReset = new Date(now + 60 * 60_000).toISOString();
  const weekReset = new Date(now + 2 * 60 * 60_000).toISOString();
  const accounts = { alpha: { home: path.join(homeDir, 'alpha') }, beta: { home: path.join(homeDir, 'beta') } };
  const config = { agents: { codex: { defaultQuotaCost5h: 10, weeklyPercentPerFull5h: 15 } } };
  const adapter = {
    quotaProvider: {
      async readServerUsageAsync({ cacheFile }) {
        assert.equal(cacheFile, null, 'router owns cache persistence');
        return null;
      },
      readAccountUsage({ alias }) {
        return { fiveHourRemaining: 50, weeklyRemaining: 50, fiveHourReset: hourReset, weeklyReset: weekReset, source: 'mock' };
      }
    }
  };
  const startedAt = new Date(now - 10_000).toISOString();
  createTask({ agent: 'codex', status: TASK_STATUS.RUNNING, account: 'alpha', quotaCost5h: 15, startedAt }, 'active reservation', { homeDir });
  await mkdir(path.join(homeDir, 'cache'), { recursive: true });
  await writeFile(path.join(homeDir, 'cache', 'recent-picks.json'), JSON.stringify([
    { agentId: 'codex', account: 'alpha', time: now - 30_000, quotaCost5h: 12, taskId: 'not-yet-started', runNumber: 1 },
    { agentId: 'codex', account: 'beta', time: now - 70_000, quotaCost5h: 40, taskId: 'expired', runNumber: 1 }
  ]));

  const options = { agentId: 'codex', adapter, accounts, config, homeDir, now: () => now };
  const summary = await getAgentQuotaSummary(options);
  const alpha = summary.accounts.find(item => item.account === 'alpha');
  const beta = summary.accounts.find(item => item.account === 'beta');
  assert.equal(alpha.runningTasks, 1);
  assert.equal(alpha.pendingPicks, 1, 'unmatched picks in the recent 60-second window reserve quota');
  assert.equal(alpha.fiveHourNeeded, 27, 'active task and recent pick costs are both deducted');
  assert.equal(alpha.headroom, 23);
  assert.equal(beta.pendingPicks, 0, 'picks older than 60 seconds have expired');

  const selected = await selectAccount({ ...options, quotaCost5h: 10 });
  assert.equal(selected.account, 'beta');
  assert.equal(selected.accountHome, accounts.beta.home);
  assert.equal(selected.selection.account, 'beta');

  const only = { only: { home: path.join(homeDir, 'only') } };
  const exhaustedAdapter = {
    quotaProvider: {
      async readServerUsageAsync() { return null; },
      readAccountUsage() {
        return { fiveHourRemaining: 5, weeklyRemaining: 2, fiveHourReset: hourReset, weeklyReset: weekReset, source: 'mock' };
      }
    }
  };
  await assert.rejects(
    selectAccount({
      agentId: 'exhausted-agent', adapter: exhaustedAdapter, accounts: only,
      config: { agents: { 'exhausted-agent': { defaultQuotaCost5h: 20, weeklyPercentPerFull5h: 15 } } },
      homeDir, now: () => now
    }),
    error => {
      assert.match(error.message, /only: 5h 5% remaining \(needs 20%\), weekly 2% remaining \(needs 3%\)/);
      assert.ok(error.message.includes(weekReset), 'diagnostic includes the earliest reset as ISO time');
      return true;
    }
  );
});

// Delegated acceptance contract: the worker executes only a registered mock
// adapter, retries invalid structured output once when it has a resumable
// session, persists the parsed result, and prepareResumeTask restores the task
// execution context and native session for the next run. Source: src/core/worker-runtime.mjs.
test('worker repairs invalid structured output once and resumes with saved execution context', async t => {
  const homeDir = await makeHome(t);
  const accountHome = path.join(homeDir, 'profiles', 'account-a');
  const plan = {
    agent: 'mock-agent', role: null, account: 'account-a', accountHome,
    model: 'mock-model', effort: 'high', sandbox: 'workspace-write', cwd: homeDir,
    schema: 'test-run', schemaPath: null, noProtocol: true, agentSessionId: null
  };
  const task = assertSync(prepareNewTask({ promptText: 'Run the isolated task.', plan, homeDir }), 'prepareNewTask');
  const calls = [];
  const structured = {
    status: 'completed', summary: 'Mock worker completed.', test_files: ['tests/core.test.mjs'],
    product_files_untouched: true, test_results: [], blockers: []
  };
  const adapter = {
    id: 'mock-agent',
    capabilities: { resume: true, multiAccount: false, structuredOutput: 'prompt-enforced', sandboxModes: ['workspace-write'], quotaAware: false },
    async execute(context) {
      calls.push(context);
      if (calls.length === 1) {
        context.emit({ type: 'progress.report', text: '[진행 1/2] 첫 응답 확인' });
        return { rawOutput: 'not JSON', exitCode: 0, sessionId: 'native-session-42' };
      }
      context.emit({ type: 'activity', phase: 'verifying', label: 'repair response' });
      return { rawOutput: JSON.stringify(structured), exitCode: 0, sessionId: 'native-session-42' };
    }
  };
  const result = await runTaskWorker(task.taskId, {
    homeDir,
    promptText: 'Run the isolated task.',
    registry: { get: id => id === adapter.id ? adapter : null },
    config: { watchdog: { inactivityMs: 60_000, initialReportMs: 60_000, noReportMs: 60_000, repeatMs: 60_000, exitGraceMs: -1 } }
  });

  assert.equal(calls.length, 2, 'invalid first output causes exactly one repair turn');
  assert.equal(calls[0].account, 'account-a');
  assert.equal(calls[0].accountHome, accountHome);
  assert.equal(calls[0].model, 'mock-model');
  assert.equal(calls[0].effort, 'high');
  assert.equal(calls[0].sandbox, 'workspace-write');
  assert.equal(calls[0].cwd, homeDir);
  assert.equal(calls[1].sessionId, 'native-session-42');
  assert.match(calls[1].prompt, /Repair the previous response/);
  assert.equal(result.status, TASK_STATUS.COMPLETED);
  assert.equal(result.repairAttempted, true);
  assert.deepEqual(result.structuredOutput, structured);
  assert.equal(readTask(task.taskId, { homeDir }).agentSessionId, 'native-session-42');

  const resumed = assertSync(prepareResumeTask(task.taskId, {
    promptText: 'Continue the isolated task.', homeDir, config: loadConfig({ homeDir })
  }), 'prepareResumeTask');
  assert.equal(resumed.runCount, 2);
  assert.equal(resumed.status, TASK_STATUS.STARTING);
  assert.equal(resumed.agent, 'mock-agent');
  assert.equal(resumed.account, 'account-a');
  assert.equal(resumed.accountHome, accountHome);
  assert.equal(resumed.model, 'mock-model');
  assert.equal(resumed.effort, 'high');
  assert.equal(resumed.sandbox, 'workspace-write');
  assert.equal(resumed.cwd, homeDir);
  assert.equal(resumed.schema, 'test-run');
  assert.ok(resumed.schemaPath.endsWith(path.join('schemas', 'test-run.schema.json')));
  assert.equal(resumed.agentSessionId, 'native-session-42');
});

// Delegated regression contract: detached launch must pass the worker protocol
// arguments, persist the child PID, and forward only filtered environment data;
// the fake bin prevents the test from requiring a real CLI or agent install.
test('detached runner launches a temporary fake worker and filters sensitive environment', async t => {
  const homeDir = await makeHome(t);
  const fakeBin = path.join(homeDir, 'fake worker.mjs');
  const markerPath = path.join(homeDir, 'worker-started.json');
  await writeFile(fakeBin, [
    "import fs from 'node:fs';",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.AI_COMPANION_HOME, hasApiKey: Object.hasOwn(process.env, 'API_KEY') }));`
  ].join('\n'));
  const task = createTask({ agent: 'fake-worker', status: TASK_STATUS.STARTING, cwd: homeDir }, 'fake prompt', { homeDir });

  const launched = await launchDetachedWorker({
    taskId: task.taskId, homeDir, binPath: fakeBin,
    env: { PATH: process.env.PATH ?? '', API_KEY: 'filtered-secret' }
  });
  assert.equal(launched.detached, true);
  assert.equal(launched.taskId, task.taskId);
  assert.ok(Number.isInteger(launched.pid) && launched.pid > 0);
  assert.equal(readTask(task.taskId, { homeDir }).pid, launched.pid);

  let marker;
  const deadline = Date.now() + 5_000;
  while (!marker && Date.now() < deadline) {
    try {
      marker = JSON.parse(await readFile(markerPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  assert.ok(marker, 'fake worker writes its marker before exiting');
  assert.deepEqual(marker.args, ['__worker', task.taskId, '--run', '1']);
  assert.equal(marker.home, homeDir);
  assert.equal(marker.hasApiKey, false);
});

// Delegated regression contract: PID locks must reject a concurrent owner and
// release idempotently, while process identity helpers reject invalid PIDs and
// distinguish mismatched creation stamps; task cancellation must persist a
// terminal result/event even when no child process is running.
test('PID lock, identity, and cancellation helpers keep task state consistent', async t => {
  const homeDir = await makeHome(t);
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(matchesCreationTime('creation-a', 'creation-a'), true);
  assert.equal(matchesCreationTime('creation-a', 'creation-b'), false);

  const lockPath = path.join(homeDir, 'cache', 'task.lock');
  const release = await acquirePidLock(lockPath, 100);
  assert.equal(typeof release, 'function');
  assert.equal(await acquirePidLock(lockPath, 0), null, 'a live owner prevents a second lock');
  release();
  release();
  const releaseSync = acquirePidLockSync(lockPath, 0);
  assert.equal(typeof releaseSync, 'function', 'released lock can be reacquired synchronously');
  releaseSync();

  const task = createTask({ status: TASK_STATUS.RUNNING, phase: 'running', pid: null }, 'cancel me', { homeDir });
  const cancelled = cancelTask(task.taskId, { homeDir, reason: 'test cancellation' });
  assert.equal(cancelled.status, TASK_STATUS.CANCELLED);
  assert.equal(readResult(task.taskId, { homeDir }).status, TASK_STATUS.CANCELLED);
  assert.equal(readEvents(task.taskId, { homeDir }).events.at(-1).type, 'task.cancelled');
});
