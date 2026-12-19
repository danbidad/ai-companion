import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { getAgentQuotaSummary, selectAccount } from '../src/core/account-router.mjs';
import { getDefaultConfig, resolveExecutionPlan, saveUserConfig } from '../src/core/config.mjs';
import { createTask, readTask } from '../src/core/store.mjs';
import { cancelTask, prepareResumeTask, runTaskWorker } from '../src/core/worker-runtime.mjs';

const hour = 3_600_000;
const accounts = { a: { home: 'a' }, b: { home: 'b' } };

async function makeHome(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-routing-test-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('selects by weekly score after subtracting the new run cost', async t => {
  const homeDir = await makeHome(t);
  const now = Date.now();
  const adapter = { quotaProvider: { readAccountUsage: ({ alias }) => ({
    fiveHourRemaining: 100, weeklyRemaining: alias === 'a' ? 10 : 19,
    weeklyReset: now + (alias === 'a' ? hour : 2 * hour)
  }) } };
  const result = await selectAccount({ agentId: 'mock', adapter, accounts, homeDir, now, quotaCost5h: 20 });
  assert.equal(result.account, 'b');
  assert.equal(result.selection.score, 8);
});

test('concurrent processes see previous reservations before choosing an account', async t => {
  const homeDir = await makeHome(t);
  const router = new URL('../src/core/account-router.mjs', import.meta.url).href;
  const code = `
    import { selectAccount } from ${JSON.stringify(router)};
    const now = Number(process.argv[2]);
    const result = await selectAccount({ agentId: 'mock', homeDir: process.argv[1], now,
      accounts: ${JSON.stringify(accounts)}, quotaCost5h: 20,
      adapter: { quotaProvider: { readAccountUsage: ({ alias }) => ({
        fiveHourRemaining: 90, weeklyRemaining: alias === 'a' ? 80 : 79,
        weeklyReset: now + ${hour}
      }) } } });
    console.log(result.account);
  `;
  const run = promisify(execFile);
  const now = String(Date.now());
  const results = await Promise.all(Array.from({ length: 2 }, () =>
    run(process.execPath, ['--input-type=module', '--eval', code, homeDir, now])));
  assert.deepEqual(results.map(({ stdout }) => stdout.trim()).sort(), ['a', 'b']);
});

test('keeps an early completion through resume and expires its estimate at two minutes', async t => {
  const homeDir = await makeHome(t);
  const task = createTask({ agent: 'codex', model: 'gpt-test', effort: 'medium', account: 'a', quotaCost5h: 20, noProtocol: true }, 'test', { homeDir });
  const config = { agents: { codex: { accounts } } };
  let serverReads = 0;
  let failServer = false;
  let locked = false;
  const adapter = { quotaProvider: {
    async readServerUsageAsync() {
      assert.equal(locked, false);
      serverReads++;
      if (failServer) throw new Error('offline');
      return {};
    },
    readAccountUsage: () => ({ fiveHourRemaining: 90, weeklyRemaining: 80 })
  }, async execute() {
    const run = readTask(task.taskId, { homeDir }).runs[0];
    assert.ok(run.quotaStartedAt);
    const running = await getAgentQuotaSummary({ agentId: 'codex', adapter, accounts, homeDir, config,
      now: Date.parse(run.quotaStartedAt) + 120_000 });
    assert.equal(running.accounts[0].runningTasks, 1);
    assert.equal(running.accounts[0].fiveHourNeeded, 0);
    return { exitCode: 0, rawOutput: 'done' };
  } };
  const result = await runTaskWorker(task.taskId, { homeDir, config, registry: { get: () => adapter } });
  assert.equal(result.status, 'completed');
  const started = Date.parse(readTask(task.taskId, { homeDir }).runs[0].quotaStartedAt);
  prepareResumeTask(task.taskId, { homeDir, config, overrides: { account: 'b' } });
  const options = { agentId: 'codex', adapter, accounts, homeDir, config };
  for (const [elapsed, remaining] of [[0, 20], [30_000, 15], [60_000, 10], [120_000, 0]]) {
    const summary = await getAgentQuotaSummary({ ...options, now: started + elapsed });
    assert.equal(summary.accounts[0].fiveHourNeeded, remaining);
    assert.equal(summary.accounts[0].weeklyNeeded, remaining * 0.15);
    assert.equal(summary.accounts[1].fiveHourNeeded, 20);
  }
  await selectAccount({ ...options, now: started + 119_999, quotaCost5h: 0 });
  const before = serverReads;
  failServer = true;
  let now = started + 119_999;
  const after = await selectAccount({ ...options, pool: 'a', now: () => now, quotaCost5h: 0,
    acquireLock: async () => {
      assert.equal(locked, false);
      locked = true;
      now = started + 120_000;
      return () => { locked = false; };
    } });
  assert.equal(serverReads, before + 1);
  assert.equal(after.selection.fiveHourNeeded, 0);
});

test('releases a reserved run that is cancelled before execution', async t => {
  const homeDir = await makeHome(t);
  const task = createTask({ agent: 'mock', quotaCost5h: 20 }, 'test', { homeDir });
  const options = { agentId: 'mock', accounts, homeDir, now: Date.now(),
    adapter: { quotaProvider: { readAccountUsage: () => ({ fiveHourRemaining: 90, weeklyRemaining: 80 }) } } };
  await selectAccount({ ...options, quotaCost5h: 20, taskId: task.taskId, runNumber: 1 });
  const before = await getAgentQuotaSummary(options);
  assert.equal(before.accounts[0].fiveHourNeeded, 20);
  cancelTask(task.taskId, { homeDir });
  const after = await getAgentQuotaSummary(options);
  assert.equal(after.accounts[0].fiveHourNeeded, 0);
});

// Exclusive accounts must be skipped during automatic routing regardless of quota,
// while remaining selectable when pinned explicitly (allowExclusive) or listed in pool/summary.
test('exclusive accounts are excluded from auto-routing but allowed when pinned or summarized', async t => {
  const homeDir = await makeHome(t);
  const now = Date.now();
  const mixed = {
    arch: { home: 'arch', exclusive: true },
    worker: { home: 'worker' }
  };
  const adapter = {
    capabilities: { multiAccount: true },
    quotaProvider: {
      readAccountUsage: ({ alias }) => ({
        fiveHourRemaining: alias === 'arch' ? 100 : 60,
        weeklyRemaining: alias === 'arch' ? 100 : 50,
        weeklyReset: now + 2 * hour
      })
    }
  };

  // Auto-routing skips the exclusive account even though it has higher quota.
  const autoPick = await selectAccount({ agentId: 'codex', adapter, accounts: mixed, homeDir, now, quotaCost5h: 10 });
  assert.equal(autoPick.account, 'worker');

  // Explicit single-account pinning allows the exclusive account.
  const pinnedPick = await selectAccount({
    agentId: 'codex', adapter, accounts: { arch: mixed.arch }, homeDir, now, quotaCost5h: 10, allowExclusive: true
  });
  assert.equal(pinnedPick.account, 'arch');

  // Quota summary still reports exclusive accounts alongside normal ones.
  const summary = await getAgentQuotaSummary({ agentId: 'codex', adapter, accounts: mixed, homeDir, now });
  assert.deepEqual(summary.accounts.map(item => item.account).sort(), ['arch', 'worker']);

  // Exclusive flag works identically for non-codex agents such as agy (Gemini).
  const agyAccounts = {
    'agy-arch': { authMode: 'isolated', exclusive: true },
    'agy-worker': { authMode: 'file' }
  };
  const agyPick = await selectAccount({ agentId: 'agy', adapter, accounts: agyAccounts, homeDir, now, quotaCost5h: 10 });
  assert.equal(agyPick.account, 'agy-worker');
});

// Role-level pinned account should survive save/load for any agent and not conflict
// with --exclude-orchestrator or agent defaultExclude, while explicit CLI conflicts still throw.
test('role pinned account works across agents and does not conflict with excludeOrchestrator', async t => {
  const homeDir = await makeHome(t);
  const config = getDefaultConfig();
  config.agents.agy.accounts = {
    'gem-arch': { authMode: 'isolated', exclusive: true },
    'gem-work': { authMode: 'file' }
  };
  config.agents.agy.defaultExclude = ['gem-arch'];
  config.roles.architect = {
    ...config.roles.architect,
    agent: 'agy',
    account: 'gem-arch'
  };

  const loaded = saveUserConfig(config, { homeDir });
  assert.equal(loaded.roles.architect.account, 'gem-arch');
  assert.equal(loaded.agents.agy.accounts['gem-arch'].exclusive, true);

  // Role pinned account wins cleanly even when --exclude-orchestrator is passed.
  const plan = resolveExecutionPlan({ config: loaded, role: 'architect', excludeOrchestrator: true });
  assert.equal(plan.agent, 'agy');
  assert.equal(plan.account, 'gem-arch');
  assert.equal(plan.excludeOrchestrator, false);
  assert.equal(plan.exclude, null);

  // Explicit CLI --account combined with --exclude-orchestrator still throws.
  assert.throws(
    () => resolveExecutionPlan({ config: loaded, role: 'implement', account: 'gem-arch', excludeOrchestrator: true }),
    /--account cannot be combined/
  );
});