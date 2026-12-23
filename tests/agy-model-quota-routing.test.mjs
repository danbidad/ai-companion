import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseAgyQuota } from '../src/adapters/agy/quota.mjs';
import { selectAccount } from '../src/core/account-router.mjs';
import { TASK_STATUS } from '../src/contracts.mjs';
import { createTask } from '../src/core/store.mjs';

const now = Date.now();
const resetAt = new Date(now + 24 * 60 * 60 * 1000).toISOString();
const accounts = { a: { authMode: 'isolated' }, b: { authMode: 'file' } };
const healthy = { fiveHour: 90, weekly: 90 };

async function makeHome(t) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-agy-model-quota-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

function group(name, windows) {
  const buckets = [];
  if (Object.hasOwn(windows, 'fiveHour')) {
    buckets.push({ window: '5h', remaining_fraction: windows.fiveHour / 100, reset_time: resetAt });
  }
  if (Object.hasOwn(windows, 'weekly')) {
    buckets.push({ window: 'weekly', remaining_fraction: windows.weekly / 100, reset_time: resetAt });
  }
  return { name, buckets };
}

// Use the same group labels and payload envelope returned by `agy usage --json`.
function usage({ claude = healthy, gemini = healthy } = {}) {
  const groups = [
    ...(claude ? [group('Claude and GPT models', claude)] : []),
    ...(gemini ? [group('Gemini Models', gemini)] : [])
  ];
  return parseAgyQuota({ status: 'SUCCESS', command: { data: { groups } } });
}

function adapter(rows) {
  return {
    capabilities: { multiAccount: true },
    quotaProvider: { readAccountUsage: ({ alias }) => rows[alias] }
  };
}

function selectAgy({ homeDir, rows, model, pool, quotaCost5h = 10, dryRun = true }) {
  return selectAccount({
    agentId: 'agy', model, adapter: adapter(rows), accounts, homeDir, now,
    pool, quotaCost5h, dryRun
  });
}

// The user's 2026-12-20 routing decision is that Opus/Sonnet consume the
// "Claude and GPT models" group; every other Agy model ID consumes "Gemini Models".
// The groups have deliberately opposing rankings so a global-minimum quota cannot pass.
test('routes Opus and Sonnet by Claude quota, and Gemini or other Agy IDs by Gemini quota', async t => {
  const homeDir = await makeHome(t);
  const rows = {
    a: usage({ claude: { fiveHour: 95, weekly: 95 }, gemini: { fiveHour: 10, weekly: 10 } }),
    b: usage({ claude: { fiveHour: 55, weekly: 55 }, gemini: { fiveHour: 85, weekly: 85 } })
  };

  for (const [model, expectedAccount] of [
    ['claude-opus-4-5', 'a'],
    ['opus-4-5', 'a'],
    ['claude-sonnet-4-5', 'a'],
    ['gemini-2.5-pro', 'b'],
    ['agy-special-model-v2', 'b']
  ]) {
    const result = await selectAgy({ homeDir, rows, model });
    assert.equal(result.account, expectedAccount, `${model} should use its matching Agy quota group`);
  }
});

// The user's routing decision requires both windows from the selected group.
// A candidate must be skipped when either window is depleted, missing, or its whole group is absent;
// the healthy account must win even when the other quota group has plenty of remaining usage.
test('requires both observed, non-exhausted windows in the model quota group', async t => {
  const modelGroups = [
    { name: 'Claude', model: 'claude-opus-4-5', key: 'claude' },
    { name: 'Gemini and other Agy models', model: 'agy-special-model-v2', key: 'gemini' }
  ];
  const blockedCases = [
    ['5h exhausted', { fiveHour: 0, weekly: 90 }],
    ['weekly exhausted', { fiveHour: 90, weekly: 0 }],
    ['5h missing', { weekly: 90 }],
    ['weekly missing', { fiveHour: 90 }]
  ];

  for (const modelGroup of modelGroups) {
    for (const [caseName, blockedWindows] of blockedCases) {
      await t.test(`${modelGroup.name}: ${caseName}`, async subtest => {
        const homeDir = await makeHome(subtest);
        const blocked = modelGroup.key === 'claude'
          ? usage({ claude: blockedWindows, gemini: healthy })
          : usage({ claude: healthy, gemini: blockedWindows });
        const rows = { a: blocked, b: usage() };
        const result = await selectAgy({ homeDir, rows, model: modelGroup.model });
        assert.equal(result.account, 'b');
      });
    }

    await t.test(`${modelGroup.name}: quota group missing`, async subtest => {
      const homeDir = await makeHome(subtest);
      const missing = modelGroup.key === 'claude'
        ? usage({ claude: null, gemini: healthy })
        : usage({ claude: healthy, gemini: null });
      const result = await selectAgy({ homeDir, rows: { a: missing, b: usage() }, model: modelGroup.model });
      assert.equal(result.account, 'b');
    });
  }
});

// Active-run estimates are shared only by models that consume the requested group:
// Opus/Sonnet share Claude, while Gemini and all other Agy model IDs share Gemini.
// The 30-second-old run contributes 75% of its cost; unrelated groups must contribute zero.
test('includes active estimates from the shared model group and excludes the other group', async t => {
  const cases = [
    { routeModel: 'claude-opus-4-5', runningModel: 'claude-sonnet-4-5', expected: 25 },
    { routeModel: 'claude-opus-4-5', runningModel: 'gemini-2.5-pro', expected: 10 },
    { routeModel: 'gemini-2.5-pro', runningModel: 'claude-sonnet-4-5', expected: 10 },
    { routeModel: 'agy-special-model-v2', runningModel: 'agy-other-model', expected: 25 },
    { routeModel: 'gemini-2.5-pro', runningModel: null, expected: 25 }
  ];

  for (const { routeModel, runningModel, expected } of cases) {
    await t.test(`${routeModel} route with ${runningModel ?? 'unrecorded-model'} run`, async subtest => {
      const homeDir = await makeHome(subtest);
      const startedAt = new Date(now - 30_000).toISOString();
      createTask({
        agent: 'agy', model: runningModel, account: 'a', quotaCost5h: 20,
        status: TASK_STATUS.RUNNING, startedAt
      }, 'active quota fixture', { homeDir });

      const result = await selectAgy({ homeDir, rows: { a: usage() }, model: routeModel, pool: 'a' });
      assert.equal(result.selection.fiveHourNeeded, expected);
      assert.equal(result.selection.weeklyNeeded, expected * (routeModel.startsWith('claude') ? 0.5 : 0.25));
    });
  }
});

// New reservations must retain their model so a later route charges only work sharing
// its quota group; reservations written before model recording remain conservative.
test('tracks pending reservation estimates by model group and keeps unrecorded picks conservative', async t => {
  const cases = [
    { reservedModel: 'claude-opus-4-5', routeModel: 'claude-sonnet-4-5', expected: 30 },
    { reservedModel: 'claude-opus-4-5', routeModel: 'gemini-2.5-pro', expected: 10 },
    { reservedModel: 'agy-special-model-v2', routeModel: 'claude-opus-4-5', expected: 10 },
    { reservedModel: 'agy-special-model-v2', routeModel: 'gemini-2.5-pro', expected: 30 },
    { reservedModel: undefined, routeModel: 'claude-opus-4-5', expected: 30 }
  ];

  for (const { reservedModel, routeModel, expected } of cases) {
    await t.test(`${reservedModel ?? 'unrecorded-model'} reservation seen by ${routeModel}`, async subtest => {
      const homeDir = await makeHome(subtest);
      await selectAgy({
        homeDir, rows: { a: usage() }, model: reservedModel, pool: 'a',
        quotaCost5h: 20, dryRun: false
      });
      const result = await selectAgy({ homeDir, rows: { a: usage() }, model: routeModel, pool: 'a' });
      assert.equal(result.selection.fiveHourNeeded, expected);
      assert.equal(result.selection.weeklyNeeded, expected * (routeModel.startsWith('claude') ? 0.5 : 0.25));
    });
  }
});
