import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  accountsPath,
  getConfigMeta,
  getDefaultConfig,
  initConfig,
  listRoles,
  loadAccounts,
  loadConfig,
  loadRoles,
  resolveExecutionPlan,
  rolesPath,
  saveAccounts,
  saveConfig,
  saveRoles,
  saveUserConfig,
  validateAccounts,
  validateConfig,
  validateRoles
} from '../src/core/config.mjs';
import { listRoleOverrideAgents, resolveExecutionPlanAsync } from '../src/core/execution-plan.mjs';
import {
  discoverAgentModels,
  getModelsCatalog,
  loadModels,
  modelsPath,
  parseAgentModelsOutput,
  refreshModelsCatalog
} from '../src/core/models.mjs';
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
import { getAgentQuotaSummary, resolveEffectiveAccounts, selectAccount } from '../src/core/account-router.mjs';
import { cancelTask, prepareNewTask, prepareResumeTask, runTaskWorker } from '../src/core/worker-runtime.mjs';
import { launchDetachedWorker } from '../src/core/detached-runner.mjs';
import { acquirePidLock, acquirePidLockSync } from '../src/utils/lock.mjs';
import { isProcessAlive, matchesCreationTime } from '../src/utils/process.mjs';
import { TASK_STATUS, VALID_EFFORTS, WARNING_TYPES } from '../src/contracts.mjs';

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
  assert.equal(Object.hasOwn(initialized.roles, 'test'), false);
  const testPlan = resolveExecutionPlan({ config: initialized, role: 'create-test' });
  assert.equal(testPlan.agent, 'codex');
  assert.equal(testPlan.model, 'gpt-6-luna');
  assert.equal(testPlan.effort, 'max');
  assert.equal(testPlan.schema, 'test-run');
  assert.match(testPlan.instructions, /새 테스트를 작성/);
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
  assert.throws(() => resolveExecutionPlan({ config, account: 'one', exclude: 'two' }), /cannot be combined/);
  assert.equal(resolveExecutionPlan({ config, exclude: 'one,two' }).exclude, 'one,two');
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
    const persistedRoles = JSON.parse(await readFile(rolesPath(homeDir), 'utf8'));
    const persistedAccounts = JSON.parse(await readFile(accountsPath(homeDir), 'utf8'));
    assert.equal(Object.hasOwn(persisted, 'roles'), false, 'roles are stored separately in roles.json');
    assert.ok(persistedRoles.custom, 'roles.json persists added roles');
    assert.equal(Object.hasOwn(persistedRoles, 'review'), false, 'roles.json persists the authoritative role map without deleted defaults');
    assert.equal(Object.hasOwn(persisted.agents.codex, 'accounts'), false, 'accounts are stored separately in accounts.json');
    assert.deepEqual(persistedAccounts, { codex: {} }, 'accounts.json persists the authoritative account map');

    const reloaded = loadConfig({ homeDir });
    assert.equal(Object.hasOwn(reloaded.roles, 'review'), false);
    assert.deepEqual(reloaded.agents.codex.accounts, {});

    saveRoles({ direct_role: { agent: 'codex', model: 'direct-model', effort: 'medium', sandbox: 'read-only' } }, { homeDir });
    assert.deepEqual(loadRoles({ homeDir }), {
      direct_role: { agent: 'codex', model: 'direct-model', effort: 'medium', sandbox: 'read-only' }
    });
    assert.equal(loadConfig({ homeDir }).roles.direct_role.model, 'direct-model');
    assert.equal(Object.hasOwn(loadConfig({ homeDir }).roles, 'custom'), false);
    assert.throws(() => validateRoles({ bad: { effort: 'impossible' } }), /roles\.bad\.effort/);
    saveRoles(nextConfig.roles, { homeDir });

    saveAccounts({ codex: { direct: path.join(homeDir, 'codex-direct') } }, { homeDir });
    assert.deepEqual(loadAccounts({ homeDir }), { codex: { direct: path.join(homeDir, 'codex-direct') } });
    assert.equal(loadConfig({ homeDir }).agents.codex.accounts.direct, path.join(homeDir, 'codex-direct'));
    assert.throws(() => validateAccounts({ codex: { bad: { home: 123 } } }), /accounts\.codex\.bad\.home/);
    for (const priority of [0, 6, 2.5, '1', null]) {
      assert.throws(() => validateAccounts({ codex: { bad: { home: 'profile', priority } } }), /accounts\.codex\.bad\.priority/);
    }
    for (const minimum of [-1, 101, '10', null]) {
      assert.throws(() => validateAccounts({ codex: { bad: { home: 'profile', minFiveHourQuota: minimum } } }),
        /accounts\.codex\.bad\.minFiveHourQuota/);
    }
    saveAccounts({ codex: {} }, { homeDir });

    const afterSave = getConfigMeta({ homeDir });
    assert.equal(afterSave.exists, true);
    assert.equal(afterSave.rolesExists, true);
    assert.equal(afterSave.configPath, beforeSave.configPath);
    assert.equal(afterSave.rolesPath, rolesPath(homeDir));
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
  const assignedTask = createTask(
    { agent: 'codex', status: TASK_STATUS.RUNNING, account: 'alpha', quotaCost5h: 15, startedAt },
    'active reservation', { homeDir }
  );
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

  const prioritized = {
    ...options, dryRun: true,
    accounts: { alpha: { ...accounts.alpha, priority: 2 }, beta: accounts.beta.home }
  };
  assert.equal((await selectAccount(prioritized)).account, 'alpha');
  assert.equal((await selectAccount({ ...prioritized, quotaCost5h: 25 })).account, 'beta');
  assert.equal((await selectAccount({ ...prioritized, adapter: {} })).account, 'alpha');
  assert.equal((await selectAccount({ ...prioritized, pool: 'beta' })).account, 'beta');

  const reserved = {
    ...options, dryRun: true,
    accounts: { alpha: { ...accounts.alpha, priority: 1, minFiveHourQuota: 13 }, beta: accounts.beta.home }
  };
  assert.equal((await selectAccount(reserved)).account, 'alpha', '10% cost leaves exactly the 13% reserve');
  reserved.accounts.alpha.minFiveHourQuota = 14;
  assert.equal((await selectAccount(reserved)).account, 'beta', 'active and pending costs count against the adjusted budget');
  reserved.accounts.alpha.minFiveHourQuota = 0;
  reserved.accounts.alpha.minWeeklyQuota = 45;
  assert.equal((await selectAccount(reserved)).account, 'beta', 'either quota window can block selection');
  const reserveSummary = (await getAgentQuotaSummary(reserved)).accounts[0];
  assert.equal(reserveSummary.weeklyRemaining, 50, 'reported quota remains the measured amount');
  assert.ok(Math.abs(reserveSummary.availableWeekly - 0.95) < 1e-9);
  const picksPath = path.join(homeDir, 'cache', 'recent-picks.json');
  const picksBefore = await readFile(picksPath, 'utf8');
  const assigned = await selectAccount({
    ...options, accounts: { alpha: { ...accounts.alpha, minFiveHourQuota: 13 } },
    taskId: assignedTask.taskId, runNumber: assignedTask.runCount, quotaCost5h: 25
  });
  assert.equal(assigned.account, 'alpha', 'the current task is charged once against its exact budget');
  assert.equal(await readFile(picksPath, 'utf8'), picksBefore, 'already assigned tasks need no additional pending pick');
  await assert.rejects(selectAccount({ ...reserved, adapter: {}, pool: 'alpha' }), /weekly remaining unknown.*reserve 45%/);
  const unknown = {
    quotaProvider: { readAccountUsage: () => ({ fiveHourRemaining: 100, weeklyRemaining: 100, source: 'unknown' }) }
  };
  await assert.rejects(selectAccount({ ...reserved, adapter: unknown, pool: 'alpha' }), /weekly remaining unknown.*reserve 45%/);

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

test('account router includes and selects the default logged-in account when unregistered', async t => {
  const homeDir = await makeHome(t);
  const fakeUserHome = path.join(homeDir, 'user-home');
  const defaultCodexHome = path.join(fakeUserHome, '.codex');
  const defaultAgyHome = path.join(fakeUserHome, '.gemini', 'antigravity-cli');
  const defaultCommandCodeHome = path.join(fakeUserHome, '.commandcode');
  await mkdir(defaultCodexHome, { recursive: true });
  await mkdir(defaultAgyHome, { recursive: true });
  await mkdir(defaultCommandCodeHome, { recursive: true });

  const originalHomedir = os.homedir;
  const originalCodexHome = process.env.CODEX_HOME;
  os.homedir = () => fakeUserHome;
  delete process.env.CODEX_HOME;
  t.after(() => {
    os.homedir = originalHomedir;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  });

  const adapter = {
    capabilities: { multiAccount: true, quotaAware: true },
    quotaProvider: {
      async readServerUsageAsync({ accounts }) {
        assert.equal(accounts.default.home, defaultCodexHome);
        return {
          'codex/default/codex_5h': { remaining_percent: 82, resets_at: 4_000_000_000 },
          'codex/default/codex_weekly': { remaining_percent: 64, resets_at: 4_000_000_000 }
        };
      },
      readAccountUsage({ alias, serverPools }) {
        const five = serverPools[`codex/${alias}/codex_5h`];
        const week = serverPools[`codex/${alias}/codex_weekly`];
        return {
          account: alias,
          fiveHourRemaining: five.remaining_percent,
          weeklyRemaining: week.remaining_percent,
          fiveHourReset: five.resets_at,
          weeklyReset: week.resets_at,
          source: 'codex-rpc'
        };
      }
    }
  };

  const config = { agents: { codex: { accounts: {} } } };
  const resolved = resolveEffectiveAccounts({ agentId: 'codex', adapter, config });
  assert.deepEqual(Object.keys(resolved), ['default']);
  assert.equal(resolved.default.home, defaultCodexHome);

  const summary = await getAgentQuotaSummary({ agentId: 'codex', adapter, config, homeDir, now: () => 1_800_000_000_000 });
  assert.equal(summary.accounts.length, 1);
  assert.equal(summary.accounts[0].account, 'default');
  assert.equal(summary.accounts[0].fiveHourRemaining, 82);
  assert.equal(summary.accounts[0].weeklyRemaining, 64);

  const selected = await selectAccount({ agentId: 'codex', adapter, config, homeDir, now: () => 1_800_000_000_000 });
  assert.equal(selected.account, 'default');
  assert.equal(selected.accountHome, defaultCodexHome);

  const alreadyNamed = resolveEffectiveAccounts({
    agentId: 'codex', adapter, config: { agents: { codex: { accounts: { main: defaultCodexHome } } } }
  });
  assert.deepEqual(Object.keys(alreadyNamed), ['main']);

  const disabled = resolveEffectiveAccounts({
    agentId: 'codex', adapter,
    config: { agents: { codex: { accounts: { main: { home: defaultCodexHome, enabled: false } } } } }
  });
  assert.deepEqual(disabled, {}, 'the disabled default profile is not re-added under an automatic alias');

  for (const [agentId, home] of [['agy', defaultAgyHome], ['command-code', defaultCommandCodeHome]]) {
    const accounts = resolveEffectiveAccounts({ agentId, adapter: { capabilities: { multiAccount: false } } });
    assert.deepEqual(accounts, { default: { home, isDefault: true } });
  }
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
    homeDir, config: loadConfig({ homeDir })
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

test('models catalog parses CLI outputs, caches once in models.json, and refreshes on demand', async t => {
  assert.deepEqual(parseAgentModelsOutput('agy', 'gemini-4-neon-high\tGemini 4 Neon (High)\n\n'), [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }
  ]);
  assert.deepEqual(parseAgentModelsOutput('command-code', [
    'Available models  ·  2 models',
    'Open Source',
    'deepseek/deepseek-v4-pro                hybrid-attention',
    'claude-sonnet-5-5                       best combo',
    'Docs:  https://commandcode.ai/docs/reference/cli/models'
  ].join('\n')), [
    { id: 'deepseek/deepseek-v4-pro', name: 'deepseek/deepseek-v4-pro' },
    { id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' }
  ]);
  assert.deepEqual(parseAgentModelsOutput('opencode', 'anthropic/claude-sonnet\nopenai/gpt-5\n'), [
    { id: 'anthropic/claude-sonnet', name: 'anthropic/claude-sonnet' },
    { id: 'openai/gpt-5', name: 'openai/gpt-5' }
  ]);

  const homeDir = await makeHome(t);
  const config = {
    defaultAgent: 'codex',
    agents: { codex: { defaultModel: 'gpt-6.2-sol' }, claude: { defaultModel: null } },
    roles: { review: { agent: 'claude', model: 'opus' } }
  };
  let calls = 0;
  const discover = async ({ agentId }) => {
    calls++;
    return {
      source: 'mock',
      updatedAt: '2026-12-09T00:00:00.000Z',
      models: agentId === 'codex' ? [{ id: 'gpt-6-luna', name: 'GPT-6-Luna' }] : [{ id: 'opus', name: 'Opus' }]
    };
  };

  const first = await getModelsCatalog({ homeDir, config, discover });
  assert.equal(first.path, modelsPath(homeDir));
  assert.equal(first.exists, true);
  assert.equal(calls, 2);
  assert.deepEqual(first.agents.codex.models, [{ id: 'gpt-6-luna', name: 'GPT-6-Luna' }]);
  assert.ok(loadModels({ homeDir }));

  const second = await getModelsCatalog({ homeDir, config, discover });
  assert.equal(calls, 2, 'subsequent getModelsCatalog reads models.json without rediscovering');
  assert.deepEqual(second.agents, first.agents);

  const refreshed = await refreshModelsCatalog({
    homeDir,
    config,
    agentId: 'codex',
    discover: async ({ agentId }) => {
      calls++;
      return { source: 'mock-refresh', updatedAt: '2026-12-09T01:00:00.000Z', models: [{ id: `${agentId}-fresh`, name: 'Fresh' }] };
    }
  });
  assert.equal(calls, 3);
  assert.deepEqual(refreshed.agents.codex.models, [{ id: 'codex-fresh', name: 'Fresh' }]);
  assert.deepEqual(refreshed.agents.claude.models, [{ id: 'opus', name: 'Opus' }]);
});

test('effort levels exclude ultra and per-agent role overrides resolve and persist cleanly', async t => {
  assert.equal(VALID_EFFORTS.includes('ultra'), false);
  const homeDir = await makeHome(t);
  const meta = getConfigMeta({ homeDir });
  assert.equal(meta.options.validEfforts.includes('ultra'), false);

  assert.throws(() => validateConfig({ roles: { review: { effort: 'ultra' } } }), /roles\.review\.effort/);
  assert.throws(() => validateConfig({ agents: { codex: { defaultEffort: 'ultra' } } }), /agents\.codex\.defaultEffort/);
  assert.throws(() => validateConfig({ agents: { codex: { roles: { review: { effort: 'ultra' } } } } }),
    /agents\.codex\.roles\.review\.effort/);
  assert.throws(() => validateConfig({ agents: { codex: { roles: { review: { sandbox: 'bad' } } } } }),
    /agents\.codex\.roles\.review\.sandbox/);

  const config = structuredClone(getDefaultConfig());
  config.agents.codex.defaultModel = 'gpt-6.2-sol';
  config.agents.codex.defaultEffort = 'medium';
  config.agents.codex.roles = {
    review: { model: 'gpt-6.1-terra', effort: 'xhigh', instructions: 'Codex review override' },
    explore: { model: null, effort: null, schema: null }
  };
  validateConfig(config);

  const saved = saveUserConfig(config, { homeDir });
  assert.deepEqual(saved.agents.codex.roles, config.agents.codex.roles);

  const defaultReview = resolveExecutionPlan({ config: saved, role: 'review' });
  assert.equal(defaultReview.agent, 'claude');
  assert.equal(defaultReview.model, 'opus');
  assert.equal(defaultReview.effort, 'high');
  assert.equal(defaultReview.sandbox, 'read-only');
  assert.equal(defaultReview.schema, 'review');

  const codexReview = resolveExecutionPlan({ config: saved, role: 'review', agent: 'codex' });
  assert.equal(codexReview.agent, 'codex');
  assert.equal(codexReview.model, 'gpt-6.1-terra');
  assert.equal(codexReview.effort, 'xhigh');
  assert.equal(codexReview.sandbox, 'read-only');
  assert.equal(codexReview.schema, 'review');
  assert.equal(codexReview.instructions, 'Codex review override');

  const cliExplicit = resolveExecutionPlan({ config: saved, role: 'review', agent: 'codex', model: 'cli-model', effort: 'low' });
  assert.equal(cliExplicit.model, 'cli-model');
  assert.equal(cliExplicit.effort, 'low');

  const codexExplore = resolveExecutionPlan({ config: saved, role: 'explore' });
  assert.equal(codexExplore.agent, 'codex');
  assert.equal(codexExplore.model, 'gpt-6.2-sol');
  assert.equal(codexExplore.effort, 'medium');
  assert.equal(codexExplore.schema, null);

  assert.throws(() => resolveExecutionPlan({ config: saved, effort: 'ultra' }), /Invalid effort/);

  const discovered = await discoverAgentModels({
    agentId: 'codex',
    config: saved,
    adapter: { listModels: async () => [] }
  });
  assert.ok(discovered.models.some(entry => entry.id === 'gpt-6.1-terra'));
});

test('role invocation resolves primary, override fallback on unavailable or exhausted primary, explicit override, and default model rules', async t => {
  const homeDir = await makeHome(t);
  const config = {
    defaultAgent: 'codex',
    defaultSandbox: 'read-only',
    roles: {
      explore: {
        agent: 'codex',
        model: 'gpt-6-luna',
        effort: 'medium',
        sandbox: 'read-only',
        schema: 'investigate',
        quotaCost5h: 10
      },
      flexible: {
        agent: 'codex',
        model: null,
        effort: 'low',
        sandbox: 'read-only'
      },
      unoverridden: {
        agent: 'codex',
        model: 'gpt-6.2-sol',
        sandbox: 'workspace-write'
      }
    },
    agents: {
      codex: {
        defaultModel: 'gpt-6.2-sol',
        accounts: { workerA: { home: path.join(homeDir, 'codex-a') } }
      },
      claude: {
        defaultModel: 'sonnet',
        roles: {
          explore: { model: 'haiku', effort: 'low', instructions: 'Claude explore' },
          flexible: { model: null },
          unoverridden: null
        }
      },
      agy: {
        defaultModel: 'gemini-pro',
        roles: {
          explore: { model: 'gemini-flash', effort: 'high' }
        }
      }
    }
  };

  let codexAvailable = true;
  let claudeAvailable = true;
  let agyAvailable = true;
  let codexFiveHourRemaining = 50;

  const registry = new Map([
    ['codex', {
      id: 'codex',
      capabilities: { multiAccount: true, quotaAware: true },
      checkAvailability: async () => ({ available: codexAvailable }),
      quotaProvider: {
        readServerUsageAsync: async () => null,
        readAccountUsage: ({ alias }) => ({
          account: alias,
          fiveHourRemaining: codexFiveHourRemaining,
          weeklyRemaining: 80,
          fiveHourReset: Date.now() + 3600_000,
          weeklyReset: Date.now() + 86_400_000,
          source: 'mock'
        })
      }
    }],
    ['claude', {
      id: 'claude',
      capabilities: { multiAccount: true, quotaAware: false },
      checkAvailability: async () => ({ available: claudeAvailable })
    }],
    ['agy', {
      id: 'agy',
      capabilities: { multiAccount: false, quotaAware: false },
      checkAvailability: async () => ({ available: agyAvailable })
    }]
  ]);

  assert.deepEqual(listRoleOverrideAgents(config, 'explore', 'codex'), ['claude', 'agy']);
  assert.deepEqual(listRoleOverrideAgents(config, 'unoverridden', 'codex'), []);

  // Rule 1: calling role without agent uses primary agent and its role settings when available and with quota.
  const rule1 = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore' });
  assert.equal(rule1.agent, 'codex');
  assert.equal(rule1.model, 'gpt-6-luna');
  assert.equal(rule1.effort, 'medium');

  // Rule 2a: primary agent unavailable -> falls back to first available agent that overrides the role.
  codexAvailable = false;
  const rule2Unavailable = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore' });
  assert.equal(rule2Unavailable.agent, 'claude');
  assert.equal(rule2Unavailable.model, 'haiku');
  assert.equal(rule2Unavailable.effort, 'low');
  assert.equal(rule2Unavailable.instructions, 'Claude explore');
  assert.equal(rule2Unavailable.sandbox, 'read-only');

  // Rule 2a chained: if first override agent is also unavailable, falls back to the next override agent.
  claudeAvailable = false;
  const rule2Chained = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore' });
  assert.equal(rule2Chained.agent, 'agy');
  assert.equal(rule2Chained.model, 'gemini-flash');
  assert.equal(rule2Chained.effort, 'high');

  // Rule 2b: primary agent available but out of quota -> falls back to overriding agent.
  codexAvailable = true;
  claudeAvailable = true;
  codexFiveHourRemaining = 5; // less than quotaCost5h: 10
  const rule2NoQuota = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore' });
  assert.equal(rule2NoQuota.agent, 'claude');
  assert.equal(rule2NoQuota.model, 'haiku');

  // Rule 2 with no other overriding agent -> keeps primary agent plan.
  const noFallback = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'unoverridden' });
  assert.equal(noFallback.agent, 'codex');
  assert.equal(noFallback.model, 'gpt-6.2-sol');

  // Rule 3: calling role with an explicit agent that has an override uses its override and does not reroute.
  const rule3 = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore', agent: 'agy' });
  assert.equal(rule3.agent, 'agy');
  assert.equal(rule3.model, 'gemini-flash');
  const rule3ExplicitPrimary = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'explore', agent: 'codex' });
  assert.equal(rule3ExplicitPrimary.agent, 'codex');

  // Rule 4: calling role with explicit agent without an override uses agent.defaultModel when role uses default model.
  const rule4 = await resolveExecutionPlanAsync({ config, registry, homeDir, role: 'flexible', agent: 'agy' });
  assert.equal(rule4.agent, 'agy');
  assert.equal(rule4.model, 'gemini-pro');
  assert.equal(rule4.effort, 'low');

  // Rule 4 when agent has no defaultModel: resolves to null.
  const noDefaultConfig = structuredClone(config);
  noDefaultConfig.agents.agy.defaultModel = null;
  const rule4NoDefault = await resolveExecutionPlanAsync({ config: noDefaultConfig, registry, homeDir, role: 'flexible', agent: 'agy' });
  assert.equal(rule4NoDefault.agent, 'agy');
  assert.equal(rule4NoDefault.model, null);
});

// Contract (user request: --exclude): account router filters out explicitly excluded aliases
// (string or array, alone or combined with pool), rejects unknown excluded aliases, and reports
// no available accounts when exclusions remove every candidate.
test('account router filters disabled and excluded accounts and validates unknown aliases', async t => {
  const homeDir = await makeHome(t);
  const now = Date.parse('2026-04-05T12:00:00Z');
  const hourReset = '2026-04-05T15:00:00.000Z';
  const weekReset = '2026-04-10T12:00:00.000Z';
  const accounts = {
    alpha: { home: path.join(homeDir, 'alpha') },
    beta: { home: path.join(homeDir, 'beta') },
    gamma: { home: path.join(homeDir, 'gamma') }
  };
  const usageByAlias = {
    alpha: { fiveHourRemaining: 95, weeklyRemaining: 95, fiveHourReset: hourReset, weeklyReset: weekReset, source: 'mock' },
    beta: { fiveHourRemaining: 70, weeklyRemaining: 70, fiveHourReset: hourReset, weeklyReset: weekReset, source: 'mock' },
    gamma: { fiveHourRemaining: 40, weeklyRemaining: 40, fiveHourReset: hourReset, weeklyReset: weekReset, source: 'mock' }
  };
  const adapter = {
    quotaProvider: {
      async readServerUsageAsync() { return null; },
      readAccountUsage({ alias }) { return usageByAlias[alias]; }
    }
  };
  const config = { agents: { codex: { accounts, defaultQuotaCost5h: 10, weeklyPercentPerFull5h: 15 } } };
  const base = { agentId: 'codex', adapter, accounts, config, homeDir, now: () => now, dryRun: true };

  // Without exclude, highest-quota account alpha is selected.
  assert.equal((await selectAccount(base)).account, 'alpha');

  // Comma-separated string excludes alpha -> selects beta.
  assert.equal((await selectAccount({ ...base, exclude: 'alpha' })).account, 'beta');

  // Comma-separated list and array exclude alpha & beta -> selects gamma.
  assert.equal((await selectAccount({ ...base, exclude: 'alpha, beta' })).account, 'gamma');
  assert.equal((await selectAccount({ ...base, exclude: ['alpha', 'beta'] })).account, 'gamma');

  // Combined with pool: pool alpha,beta minus alpha -> selects beta.
  assert.equal((await selectAccount({ ...base, pool: 'alpha,beta', exclude: 'alpha' })).account, 'beta');

  // Empty array in config does not exclude anything.
  assert.equal((await selectAccount({ ...base, exclude: [] })).account, 'alpha');

  // Unknown excluded account throws a clear error instead of silently ignoring a typo.
  await assert.rejects(
    selectAccount({ ...base, exclude: 'missing' }),
    /Invalid excluded account\. Available accounts: alpha, beta, gamma/
  );

  // Excluding every candidate fails with No available accounts.
  await assert.rejects(
    selectAccount({ ...base, pool: 'alpha', exclude: 'alpha' }),
    /No available accounts\./
  );

  accounts.alpha.enabled = false;
  accounts.alpha.priority = 1;
  config.agents.codex.pools = { team: ['alpha', 'gamma'] };
  assert.equal((await selectAccount(base)).account, 'beta');
  assert.equal((await selectAccount({ ...base, pool: 'alpha,beta' })).account, 'beta');
  assert.equal((await selectAccount({ ...base, pool: 'team' })).account, 'gamma');
  assert.equal((await selectAccount({ ...base, exclude: 'alpha' })).account, 'beta');
  await assert.rejects(selectAccount({ ...base, pool: 'alpha' }), /No available accounts\./);
  await assert.rejects(selectAccount({ ...base, pool: 'alpha,missing' }), /Invalid account pool\./);
});
