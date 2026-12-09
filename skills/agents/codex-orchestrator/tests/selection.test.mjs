import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { accountUsage, accountDirName, lastRateLimits, latestRollouts, pickAccount, readServerUsage, readServerUsageAsync } from '../scripts/companion.mjs';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FUTURE_RESET = NOW + DAY;
const DATA_DIR_PARENT = path.join('codex-orchestrator', 'companion');

function makeFixture(t, aliases = ['sample']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orchestrator-selection-'));
  const accounts = Object.fromEntries(aliases.map(alias => {
    const home = path.join(root, 'home-' + alias);
    fs.mkdirSync(home, { recursive: true });
    return [alias, home];
  }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    accounts,
    aliases,
    picksFile: path.join(root, 'records', 'recent-picks.json'),
    lockFile: path.join(root, 'records', 'recent-picks.lock')
  };
}

function makePools(fixture, windows = {}) {
  const pools = {};
  for (const alias of fixture.aliases) {
    const value = windows[alias];
    if (value === null) continue;
    const window = value ?? {};
    pools['codex/' + alias + '/codex_5h'] = {
      remaining_percent: window.five ?? 100,
      resets_at: (window.fiveReset ?? FUTURE_RESET) / 1000
    };
    pools['codex/' + alias + '/codex_weekly'] = {
      remaining_percent: window.weekly ?? 100,
      resets_at: (window.weeklyReset ?? FUTURE_RESET) / 1000
    };
  }
  return pools;
}

function scanFor(fixture, results = {}, calls = []) {
  const aliasesByHome = new Map(Object.entries(fixture.accounts).map(([alias, home]) => [accountDirName(home), alias]));
  return async ({ dataDir, close }) => {
    assert.equal(path.basename(path.dirname(path.dirname(dataDir))), path.basename(path.dirname(DATA_DIR_PARENT)));
    assert.equal(path.basename(path.dirname(dataDir)), path.basename(DATA_DIR_PARENT));
    const homeName = path.basename(dataDir);
    const alias = aliasesByHome.get(homeName);
    assert.ok(alias, 'selection scan must receive an existing temporary account home');
    calls.push({ alias, dataDir, close });
    const result = results[alias];
    if (result instanceof Error) throw result;
    if (typeof result === 'function') return result({ alias, dataDir, close });
    return result ?? { tasks: [], closed: [] };
  };
}

async function select(fixture, options = {}) {
  const warnings = options.warnings ?? [];
  const config = {
    dryRun: options.dryRun ?? true,
    picksFile: options.picksFile ?? fixture.picksFile,
    readUsage: options.readUsage ?? (async () => options.pools ?? makePools(fixture, options.windows)),
    scan: options.scan ?? scanFor(fixture, options.scanResults, options.scanCalls),
    closeDeadJobs: options.closeDeadJobs,
    now: options.now ?? (() => options.timestamp ?? NOW),
    warn: options.warn ?? (message => warnings.push(message))
  };
  if (options.acquireLock !== undefined) config.acquireLock = options.acquireLock;
  return pickAccount(options.targets ?? fixture.aliases, fixture.accounts, options.tier ?? 'hard', config);
}

function writePicks(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function writeRollout(home, { primaryUsed, secondaryUsed, primaryReset, secondaryReset }) {
  const dir = path.join(home, 'sessions', '2026');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-selection.jsonl');
  const row = {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: primaryUsed, resets_at: primaryReset / 1000 },
        secondary: { used_percent: secondaryUsed, resets_at: secondaryReset / 1000 }
      }
    }
  };
  fs.writeFileSync(file, JSON.stringify(row) + '\n');
  return file;
}

function hardTask(startedAt = NOW - 120_000) {
  return { model: 'gpt-6.1-sol', startedAt: new Date(startedAt).toISOString() };
}

test('accountUsage returns 100 percent when server and rollout reset times are past', t => {
  const fixture = makeFixture(t, ['server', 'rollout']);
  const past = NOW - HOUR;
  const serverPools = makePools(fixture, {
    server: { five: 17, weekly: 23, fiveReset: past, weeklyReset: past }
  });
  const server = accountUsage('server', fixture.accounts.server, serverPools, NOW);
  assert.equal(server.source, 'server');
  assert.equal(server.fiveHourRemaining, 100);
  assert.equal(server.weeklyRemaining, 100);

  writeRollout(fixture.accounts.rollout, {
    primaryUsed: 92, secondaryUsed: 99, primaryReset: past, secondaryReset: past
  });
  const rollout = accountUsage('rollout', fixture.accounts.rollout, {}, NOW);
  assert.equal(rollout.source, 'rollout');
  assert.equal(rollout.fiveHourRemaining, 100);
  assert.equal(rollout.weeklyRemaining, 100);
});

test('readServerUsage warns once about a nonzero SSH status while keeping valid pools', () => {
  const warnings = [];
  const pools = { 'codex/sample/codex_5h': { remaining_percent: 45 } };
  let invocation;
  const result = readServerUsage({
    warn: warning => warnings.push(warning),
    run: (...args) => {
      invocation = args;
      return { status: 255, signal: null, stderr: 'connection refused\n', stdout: JSON.stringify({ pools }) };
    }
  });

  assert.deepEqual(result, pools);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'usage_lookup_failed');
  assert.equal(warnings[0].source, 'server');
  assert.match(warnings[0].reason, /SSH 종료 코드 255/);
  assert.match(warnings[0].reason, /connection refused/);
  assert.doesNotMatch(warnings[0].reason, /[\r\n]/);
  assert.equal(invocation[0], process.platform === 'win32' ? 'C:/Windows/System32/OpenSSH/ssh.exe' : 'ssh');
  assert.ok(invocation[1].includes('main2'));
});

test('readServerUsage combines process and invalid JSON failures into one callback warning', () => {
  const warnings = [];
  const result = readServerUsage({
    warn: warning => warnings.push(warning),
    run: () => ({ error: Object.assign(new Error('spawn ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGKILL', stdout: '{invalid json' })
  });

  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'usage_lookup_failed');
  assert.equal(warnings[0].source, 'server');
  assert.match(warnings[0].reason, /spawn ETIMEDOUT/);
  assert.ok(warnings[0].reason.length > 'spawn ETIMEDOUT'.length);
});

test('readServerUsage reports a response without an object-valued pools field', () => {
  const warnings = [];
  const result = readServerUsage({
    warn: warning => warnings.push(warning),
    run: () => ({ status: 0, stdout: JSON.stringify({ pools: [] }) })
  });

  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'usage_lookup_failed');
  assert.match(warnings[0].reason, /유효한 pools 객체/);
});

// Valid server usage is cached for its TTL, avoiding repeated SSH work during nearby selections.
test('readServerUsageAsync serves a fresh successful cache without invoking the command again', async t => {
  const fixture = makeFixture(t);
  const cacheFile = path.join(fixture.root, 'usage-cache.json');
  const pools = { 'codex/sample/codex_5h': { remaining_percent: 73 } };
  let calls = 0;
  const options = {
    cacheFile, now: () => NOW,
    run: async () => { calls++; return { status: 0, stdout: JSON.stringify({ pools }) }; }
  };
  assert.deepEqual(await readServerUsageAsync(options), pools);
  assert.deepEqual(await readServerUsageAsync(options), pools);
  assert.equal(calls, 1);
});

// Failed lookups use a short negative cache so repeated selection attempts do not keep blocking on an unreachable server.
test('readServerUsageAsync caches lookup failures negatively and marks cached warnings', async t => {
  const fixture = makeFixture(t);
  const warnings = [];
  let calls = 0;
  const options = {
    cacheFile: path.join(fixture.root, 'usage-cache.json'), now: () => NOW,
    warn: warning => warnings.push(warning), negativeTtlMs: 15_000,
    run: async () => { calls++; return { status: 255, stderr: 'connection refused', stdout: '' }; }
  };
  assert.equal(await readServerUsageAsync(options), null);
  assert.equal(await readServerUsageAsync(options), null);
  assert.equal(calls, 1);
  assert.equal(warnings.length, 2);
  assert.equal(warnings[1].cached, true);
});

function tokenCount(rateLimits) {
  return JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: rateLimits } });
}

function validRateLimits(primaryUsed = 20, secondaryUsed = 40) {
  return {
    primary: { used_percent: primaryUsed, resets_at: FUTURE_RESET / 1000 },
    secondary: { used_percent: secondaryUsed, resets_at: FUTURE_RESET / 1000 }
  };
}

// A newest null usage event must not hide an earlier complete quota snapshot in the same rollout.
test('lastRateLimits skips a newest token count with null limits', t => {
  const fixture = makeFixture(t);
  const file = path.join(fixture.root, 'rollout.jsonl');
  const older = validRateLimits(33, 55);
  fs.writeFileSync(file, `${tokenCount(older)}\n${tokenCount(null)}\n`);
  assert.deepEqual(lastRateLimits(file), older);
});

// Rollouts are searched newest date directory first, including nested date folders and shallow session files.
test('latestRollouts prioritizes descending date folders and supports shallow files', t => {
  const fixture = makeFixture(t);
  const sessions = path.join(fixture.accounts.sample, 'sessions');
  const make = (relative, mtime) => {
    const file = path.join(sessions, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}\n');
    fs.utimesSync(file, new Date(mtime), new Date(mtime));
    return file;
  };
  const newestFiles = Array.from({ length: 5 }, (_, index) => make(
    path.join('2026', '12', '09', `rollout-new-${index}.jsonl`), NOW - (index + 1) * HOUR
  ));
  const oldDate = make(path.join('2026', '01', '01', 'rollout-old.jsonl'), NOW - DAY);
  const shallow = make(path.join('2026', 'rollout-shallow.jsonl'), NOW - 2 * DAY);
  const newestRollouts = latestRollouts(fixture.accounts.sample, 5);
  assert.deepEqual(newestRollouts, newestFiles);
  assert.ok(!newestRollouts.includes(oldDate));
  assert.ok(latestRollouts(fixture.accounts.sample, 10).includes(shallow));
});

test('accountUsage marks missing usage and reset times as unknown', t => {
  const fixture = makeFixture(t);
  const warnings = [];
  assert.deepEqual(accountUsage('sample', fixture.accounts.sample, null, NOW, warnings), {
    account: 'sample',
    fiveHourRemaining: 100,
    weeklyRemaining: 100,
    fiveHourReset: null,
    weeklyReset: null,
    source: 'unknown'
  });
  assert.deepEqual(warnings, [{
    type: 'usage_fallback', account: 'sample', source: 'unknown',
    reason: '서버 사용량 응답 없음; 로컬 세션 기록 없음',
    assumedFiveHourRemaining: 100, assumedWeeklyRemaining: 100
  }]);
});

test('accountUsage reports the rollout source and why server usage was unavailable', t => {
  const fixture = makeFixture(t);
  writeRollout(fixture.accounts.sample, {
    primaryUsed: 20, secondaryUsed: 35, primaryReset: FUTURE_RESET, secondaryReset: FUTURE_RESET
  });
  const warnings = [];

  const result = accountUsage('sample', fixture.accounts.sample, null, NOW, warnings);

  assert.equal(result.source, 'rollout');
  assert.equal(result.fiveHourRemaining, 80);
  assert.equal(result.weeklyRemaining, 65);
  assert.deepEqual(warnings, [{
    type: 'usage_fallback', account: 'sample', source: 'rollout', reason: '서버 사용량 응답 없음'
  }]);
});

for (const scenario of [
  { running: 0, remaining: 20 },
  { running: 1, remaining: 40 },
  { running: 2, remaining: 60 }
]) {
  test('hard tier needs exactly ' + scenario.remaining + '% with ' + scenario.running + ' running hard task(s)', async t => {
    const fixture = makeFixture(t);
    const tasks = Array.from({ length: scenario.running }, (_, index) => hardTask(NOW - 120_000 - index * 1000));
    const result = await select(fixture, {
      windows: { sample: { five: scenario.remaining, weekly: 100 } },
      scanResults: { sample: { tasks, closed: [] } }
    });
    assert.equal(result.account, 'sample');
    assert.equal(result.selection.runningTasks, scenario.running);
    await assert.rejects(select(fixture, {
      windows: { sample: { five: scenario.remaining - 1, weekly: 100 } },
      scanResults: { sample: { tasks, closed: [] } }
    }), /5시간 잔여 부족/);
  });
}

test('mixed running models and pending tiers use their expected 5-hour estimates', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, {
    sample: [
      { time: NOW - 30_000, tier: 'normal' },
      { time: NOW - 20_000, tier: 'light' }
    ]
  });
  const tasks = [
    { model: 'gpt-6.1-sol', startedAt: new Date(NOW - 120_000).toISOString() },
    { model: 'gpt-6.1-terra', startedAt: new Date(NOW - 121_000).toISOString() },
    { model: 'gpt-6-luna', startedAt: new Date(NOW - 122_000).toISOString() }
  ];
  const result = await select(fixture, {
    tier: 'normal',
    windows: { sample: { five: 60, weekly: 80 } },
    scanResults: { sample: { tasks, closed: [] } }
  });
  assert.equal(result.selection.runningTasks, 3);
  assert.equal(result.selection.pendingPicks, 2);

  await assert.rejects(select(fixture, {
    tier: 'normal',
    windows: { sample: { five: 59.99, weekly: 80 } },
    scanResults: { sample: { tasks, closed: [] } }
  }), /필요 60%/);
});

test('unknown and null running models each count as hard tasks', async t => {
  const fixture = makeFixture(t);
  const tasks = [
    { model: 'future-model', startedAt: new Date(NOW - 120_000).toISOString() },
    { model: null, startedAt: new Date(NOW - 121_000).toISOString() }
  ];
  const result = await select(fixture, {
    windows: { sample: { five: 60, weekly: 50 } },
    scanResults: { sample: { tasks, closed: [] } }
  });
  assert.equal(result.selection.runningTasks, 2);
  await assert.rejects(select(fixture, {
    windows: { sample: { five: 59.99, weekly: 50 } },
    scanResults: { sample: { tasks, closed: [] } }
  }), /필요 60%/);
});

test('new hard, normal, and light tasks use 20, 10, and 5 percent estimates and return the selection contract', async t => {
  for (const { tier, estimate } of [
    { tier: 'hard', estimate: 20 },
    { tier: 'normal', estimate: 10 },
    { tier: 'light', estimate: 5 }
  ]) {
    const fixture = makeFixture(t);
    const result = await select(fixture, {
      tier,
      windows: { sample: { five: estimate, weekly: 100 } }
    });
    assert.deepEqual(result.selection, {
      account: 'sample',
      fiveHourRemaining: estimate,
      weeklyRemaining: 100,
      source: 'server',
      runningTasks: 0,
      pendingPicks: 0
    });
    await assert.rejects(select(fixture, {
      tier,
      windows: { sample: { five: estimate - 1, weekly: 100 } }
    }), new RegExp('필요 ' + estimate + '%'));
  }
});

test('a hard task can use exactly 3 percent of weekly quota', async t => {
  const fixture = makeFixture(t);
  const accepted = await select(fixture, { windows: { sample: { five: 20.99, weekly: 3 } } });
  assert.equal(accepted.account, 'sample');
  await assert.rejects(select(fixture, { windows: { sample: { five: 19.99, weekly: 100 } } }), /필요 20%/);
  await assert.rejects(select(fixture, { windows: { sample: { five: 100, weekly: 2.99 } } }), /주간 잔여 부족/);
  await assert.rejects(select(fixture, { windows: { sample: { five: 100, weekly: 1 } } }), /주간 잔여 부족/);
  const light = await select(fixture, { tier: 'light', windows: { sample: { five: 100, weekly: 0.75 } } });
  assert.equal(light.account, 'sample');
});

test('a fractional weekly threshold allows equality for local usage records', async t => {
  const fixture = makeFixture(t);
  writeRollout(fixture.accounts.sample, {
    primaryUsed: 0, secondaryUsed: 98.5, primaryReset: FUTURE_RESET, secondaryReset: FUTURE_RESET
  });
  const result = await select(fixture, {
    tier: 'normal',
    windows: { sample: null }
  });
  assert.equal(result.account, 'sample');
  assert.equal(result.selection.source, 'rollout');
});

test('weekly 8 percent covers two hard tasks including running and pending reservations', async t => {
  const fixture = makeFixture(t);
  const options = {
    dryRun: false,
    windows: { sample: { five: 100, weekly: 8 } },
    scanResults: { sample: { tasks: [hardTask()], closed: [] } }
  };
  const result = await select(fixture, options);
  assert.equal(result.selection.runningTasks, 1);
  assert.equal(result.selection.pendingPicks, 0);
  await assert.rejects(select(fixture, options), /주간 8% \(필요 9%\).*주간 잔여 부족/);
  const record = JSON.parse(fs.readFileSync(fixture.picksFile, 'utf8'));
  assert.equal(record.sample.length, 1);
});

test('weekly score uses a one-hour minimum for resets closer than one hour', async t => {
  const fixture = makeFixture(t, ['short', 'long']);
  const result = await select(fixture, {
    targets: ['short', 'long'],
    windows: {
      short: { five: 100, weekly: 20, weeklyReset: NOW + HOUR / 4 },
      long: { five: 100, weekly: 30, weeklyReset: NOW + HOUR * 1.25 }
    }
  });
  assert.equal(result.account, 'long');
});

test('weekly score ranks a 60 percent account resetting in 2 hours above 90 percent in 4 hours', async t => {
  const fixture = makeFixture(t, ['largeLater', 'smallerSooner']);
  const result = await select(fixture, {
    targets: ['largeLater', 'smallerSooner'],
    windows: {
      largeLater: { five: 100, weekly: 90, weeklyReset: NOW + 4 * HOUR },
      smallerSooner: { five: 100, weekly: 60, weeklyReset: NOW + 2 * HOUR }
    }
  });
  assert.equal(result.account, 'smallerSooner');
});

test('weekly score subtracts 15 percent of running and pending tier estimates', async t => {
  const fixture = makeFixture(t, ['reserved', 'clear']);
  writePicks(fixture.picksFile, { reserved: [{ time: NOW - 1000, tier: 'normal' }] });
  const result = await select(fixture, {
    targets: ['reserved', 'clear'],
    windows: {
      reserved: { five: 100, weekly: 12, weeklyReset: NOW + HOUR },
      clear: { five: 100, weekly: 5, weeklyReset: NOW + HOUR }
    },
    scanResults: {
      reserved: {
        tasks: [
          { model: 'gpt-6.1-sol', startedAt: new Date(NOW - 120_000).toISOString() },
          { model: 'gpt-6.1-terra', startedAt: new Date(NOW - 121_000).toISOString() },
          { model: 'gpt-6-luna', startedAt: new Date(NOW - 122_000).toISOString() }
        ],
        closed: []
      }
    }
  });
  assert.equal(result.account, 'reserved');
  assert.equal(result.selection.pendingPicks, 1);
});

test('known usage at the weekly eligibility threshold ranks above unknown usage despite lower 5-hour headroom', async t => {
  const fixture = makeFixture(t, ['unknown', 'known']);
  const result = await select(fixture, {
    targets: ['unknown', 'known'],
    windows: {
      unknown: null,
      known: { five: 40, weekly: 6 }
    },
    scanResults: {
      known: { tasks: [hardTask()], closed: [] }
    }
  });
  assert.equal(result.account, 'known');
  assert.equal(result.selection.source, 'server');
  assert.equal(result.selection.runningTasks, 1);
});

test('known usage with a reset ranks above unknown usage whose reset is unavailable', async t => {
  const fixture = makeFixture(t, ['unknown', 'known']);
  const result = await select(fixture, {
    targets: ['unknown', 'known'],
    windows: {
      unknown: null,
      known: { five: 100, weekly: 3, weeklyReset: NOW + DAY * 30 }
    }
  });
  assert.equal(result.account, 'known');
  assert.equal(result.selection.source, 'server');
});

test('unknown accounts rank by 5-hour headroom and then alias', async t => {
  const fixture = makeFixture(t, ['aardvark-busy', 'zeta', 'alpha']);
  const windows = { 'aardvark-busy': null, zeta: null, alpha: null };
  const scanResults = {
    'aardvark-busy': { tasks: [hardTask()], closed: [] }
  };
  assert.equal((await select(fixture, {
    targets: ['aardvark-busy', 'zeta', 'alpha'],
    windows,
    scanResults
  })).account, 'alpha');
  assert.equal((await select(fixture, {
    targets: ['zeta', 'alpha'],
    windows
  })).account, 'alpha');
});

test('equal weekly scores prefer greater 5-hour headroom, then alias order', async t => {
  const fixture = makeFixture(t, ['zeta', 'alpha', 'rich']);
  const windows = {
    zeta: { five: 70, weekly: 50, weeklyReset: NOW + DAY },
    alpha: { five: 70, weekly: 50, weeklyReset: NOW + DAY },
    rich: { five: 80, weekly: 50, weeklyReset: NOW + DAY }
  };
  assert.equal((await select(fixture, { targets: ['zeta', 'alpha', 'rich'], windows })).account, 'rich');
  assert.equal((await select(fixture, { targets: ['zeta', 'alpha'], windows })).account, 'alpha');
});

test('5-hour tiebreak uses floor remaining minus running and pending commitments', async t => {
  const fixture = makeFixture(t, ['rawHigh', 'headroomHigh']);
  writePicks(fixture.picksFile, {
    rawHigh: Array.from({ length: 10 }, (_, index) => ({ time: NOW - 1000 - index, tier: 'light' }))
  });
  const result = await select(fixture, {
    targets: ['rawHigh', 'headroomHigh'],
    windows: {
      rawHigh: { five: 90, weekly: 100, weeklyReset: NOW + DAY },
      headroomHigh: { five: 80, weekly: 92.5, weeklyReset: NOW + DAY }
    }
  });
  assert.equal(result.account, 'headroomHigh');
});

// An explicit task tier represents its reservation even when a historical model field suggests another tier.
test('running task tier takes precedence over its model when reserving quota', async t => {
  const fixture = makeFixture(t, ['tier-first']);
  const result = await select(fixture, {
    scanResults: {
      'tier-first': { tasks: [{ ...hardTask(), tier: 'normal' }], closed: [] }
    },
    windows: { 'tier-first': { five: 30, weekly: 10 } }
  });
  assert.equal(result.account, 'tier-first');
  assert.equal(result.selection.runningTasks, 1);
});

test('recent pick records at 59,999 ms remain while records at 60,000 ms expire', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, {
    sample: [
      { time: NOW - 60_000, tier: 'hard' },
      { time: NOW - 59_999, tier: 'normal' }
    ]
  });
  const result = await select(fixture, { windows: { sample: { five: 100, weekly: 100 } } });
  assert.equal(result.selection.pendingPicks, 1);
});

test('legacy numeric recent-pick records are ignored', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, { sample: [NOW - 1000, NOW - 2000] });
  const result = await select(fixture);
  assert.equal(result.selection.pendingPicks, 0);
});

test('legacy scalar recent-pick records are ignored', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, { sample: NOW - 1000 });
  const result = await select(fixture);
  assert.equal(result.selection.pendingPicks, 0);
});

test('writing a new pick removes expired records and preserves recent records', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, {
    sample: [
      { time: NOW - 60_000, tier: 'hard' },
      { time: NOW - 59_999, tier: 'normal' }
    ]
  });
  const result = await select(fixture, {
    tier: 'light',
    dryRun: false,
    acquireLock: async () => () => {},
    windows: { sample: { five: 100, weekly: 100 } }
  });
  assert.equal(result.selection.pendingPicks, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(fixture.picksFile, 'utf8')).sample, [
    { time: NOW - 59_999, tier: 'normal' },
    { time: NOW, tier: 'light' }
  ]);
});

test('one running task absorbs at most one pick and uses the inclusive five-second start boundary', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, {
    sample: [
      { time: NOW, tier: 'hard' },
      { time: NOW + 1000, tier: 'light' }
    ]
  });
  const result = await select(fixture, {
    windows: { sample: { five: 100, weekly: 100 } },
    scanResults: { sample: { tasks: [hardTask(NOW - 5000)], closed: [] } }
  });
  assert.equal(result.selection.runningTasks, 1);
  assert.equal(result.selection.pendingPicks, 1);
});

test('a running task started one millisecond before the absorption boundary does not consume a pick', async t => {
  const fixture = makeFixture(t);
  writePicks(fixture.picksFile, { sample: [{ time: NOW, tier: 'light' }] });
  const result = await select(fixture, {
    scanResults: { sample: { tasks: [hardTask(NOW - 5001)], closed: [] } }
  });
  assert.equal(result.selection.pendingPicks, 1);
});

test('absorbed records stay stored so one running task cannot absorb a newer reservation later', async t => {
  const fixture = makeFixture(t);
  const noTasks = { sample: { tasks: [], closed: [] } };
  await select(fixture, {
    tier: 'light',
    dryRun: false,
    timestamp: NOW,
    acquireLock: async () => () => {},
    scanResults: noTasks,
    windows: { sample: { five: 100, weekly: 100 } }
  });
  const running = { sample: { tasks: [hardTask(NOW)], closed: [] } };
  const absorbed = await select(fixture, {
    tier: 'light',
    dryRun: false,
    timestamp: NOW + 1000,
    acquireLock: async () => () => {},
    scanResults: running,
    windows: { sample: { five: 100, weekly: 100 } }
  });
  assert.equal(absorbed.selection.pendingPicks, 0);
  const firstStored = JSON.parse(fs.readFileSync(fixture.picksFile, 'utf8')).sample;
  assert.equal(firstStored.length, 2);
  assert.equal(firstStored[0].time, NOW);

  const next = await select(fixture, {
    tier: 'light',
    dryRun: false,
    timestamp: NOW + 2000,
    acquireLock: async () => () => {},
    scanResults: running,
    windows: { sample: { five: 100, weekly: 100 } }
  });
  assert.equal(next.selection.pendingPicks, 1);
});

test('dry-run leaves pick and lock files unchanged and scans with close false', async t => {
  const fixture = makeFixture(t);
  fs.mkdirSync(path.dirname(fixture.picksFile), { recursive: true });
  const picks = JSON.stringify({ sample: [{ time: NOW - 1000, tier: 'light' }] });
  fs.writeFileSync(fixture.picksFile, picks);
  fs.writeFileSync(fixture.lockFile, 'existing lock owner');
  const beforeLock = fs.readFileSync(fixture.lockFile, 'utf8');
  const calls = [];
  let lockCalls = 0;
  const result = await select(fixture, {
    dryRun: true,
    scan: scanFor(fixture, {}, calls),
    acquireLock: async () => { lockCalls++; throw new Error('dry-run must not lock'); }
  });
  assert.equal(result.account, 'sample');
  assert.equal(fs.readFileSync(fixture.picksFile, 'utf8'), picks);
  assert.equal(fs.readFileSync(fixture.lockFile, 'utf8'), beforeLock);
  assert.equal(lockCalls, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].close, false);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.picksFile)).sort(), ['recent-picks.json', 'recent-picks.lock']);
});

test('readUsage and rollout usage are evaluated before lock acquisition', async t => {
  const fixture = makeFixture(t);
  const home = fixture.accounts.sample;
  const rollout = writeRollout(home, {
    primaryUsed: 20,
    secondaryUsed: 40,
    primaryReset: FUTURE_RESET,
    secondaryReset: FUTURE_RESET
  });
  const events = [];
  let releaseUsage;
  const usageGate = new Promise(resolve => { releaseUsage = resolve; });
  const config = {
    dryRun: false,
    picksFile: fixture.picksFile,
    now: () => NOW,
    warn: () => {},
    readUsage: async () => {
      events.push('usage-start');
      await usageGate;
      events.push('usage-end');
      return {};
    },
    scan: scanFor(fixture),
    acquireLock: async () => {
      events.push('lock');
      writeRollout(home, {
        primaryUsed: 80,
        secondaryUsed: 90,
        primaryReset: FUTURE_RESET,
        secondaryReset: FUTURE_RESET
      });
      return () => events.push('release');
    }
  };
  const pending = pickAccount(['sample'], fixture.accounts, 'hard', config);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['usage-start']);
  releaseUsage();
  const result = await pending;
  assert.deepEqual(events, ['usage-start', 'usage-end', 'lock', 'release']);
  assert.equal(result.selection.source, 'rollout');
  assert.equal(result.selection.fiveHourRemaining, 80);
  assert.equal(result.selection.weeklyRemaining, 60);
  assert.ok(fs.existsSync(rollout));
});

test('successful selection carries readUsage and fallback warnings from every candidate', async t => {
  const fixture = makeFixture(t, ['rollout', 'unknown']);
  writeRollout(fixture.accounts.rollout, {
    primaryUsed: 20, secondaryUsed: 30, primaryReset: FUTURE_RESET, secondaryReset: FUTURE_RESET
  });
  let usageCalls = 0;
  const result = await select(fixture, {
    targets: ['rollout', 'unknown'],
    readUsage: async ({ warn }) => {
      usageCalls++;
      warn({ type: 'usage_lookup_failed', source: 'server', reason: 'synthetic SSH timeout' });
      return null;
    }
  });

  assert.equal(usageCalls, 1);
  assert.equal(result.account, 'rollout');
  assert.deepEqual(result.selection.warnings.map(({ type, account, source }) => [type, account ?? null, source]), [
    ['usage_lookup_failed', null, 'server'],
    ['usage_fallback', 'rollout', 'rollout'],
    ['usage_fallback', 'unknown', 'unknown']
  ]);
  assert.match(result.selection.warnings[1].reason, /서버 사용량 응답 없음/);
  assert.match(result.selection.warnings[2].reason, /로컬 세션 기록 없음/);
  assert.equal(result.selection.warnings[2].assumedFiveHourRemaining, 100);
  assert.equal(result.selection.warnings[2].assumedWeeklyRemaining, 100);
});

test('no-candidate error includes thrown usage lookup and every account fallback reason', async t => {
  const fixture = makeFixture(t, ['one', 'two']);
  const runningTasks = Array.from({ length: 6 }, (_, index) => hardTask(NOW - 120_000 - index * 1000));

  await assert.rejects(select(fixture, {
    targets: ['one', 'two'],
    readUsage: async () => { throw new Error('synthetic SSH timeout'); },
    scanResults: {
      one: { tasks: runningTasks, closed: [] },
      two: { tasks: runningTasks, closed: [] }
    }
  }), error => {
    assert.match(error.message, /사용 가능한 계정이 없어요/);
    assert.match(error.message, /server \(server\): synthetic SSH timeout/);
    assert.match(error.message, /one \(unknown\): 서버 사용량 응답 없음; 로컬 세션 기록 없음/);
    assert.match(error.message, /two \(unknown\): 서버 사용량 응답 없음; 로컬 세션 기록 없음/);
    return true;
  });
});

test('candidate scans start in parallel and default to close false during non-dry-run selection', async t => {
  const fixture = makeFixture(t, ['one', 'two', 'three']);
  const calls = [];
  let releaseScans;
  const scanGate = new Promise(resolve => { releaseScans = resolve; });
  const scan = async ({ dataDir, close }) => {
    assert.equal(path.basename(path.dirname(path.dirname(dataDir))), path.basename(path.dirname(DATA_DIR_PARENT)));
    assert.equal(path.basename(path.dirname(dataDir)), path.basename(DATA_DIR_PARENT));
    const homeName = path.basename(dataDir);
    const alias = [...Object.entries(fixture.accounts)].find(([, home]) => accountDirName(home) === homeName)?.[0];
    calls.push({ alias, close });
    await scanGate;
    return { tasks: [], closed: [] };
  };
  const pending = select(fixture, {
    dryRun: false,
    scan,
    acquireLock: async () => () => {}
  });
  await new Promise(resolve => setImmediate(resolve));
  const startedBeforeRelease = calls.map(call => call.alias).sort();
  releaseScans();
  await pending;
  assert.deepEqual(startedBeforeRelease, ['one', 'three', 'two']);
  assert.ok(calls.every(call => call.close === false));
});

test('scan failure warns, substitutes zero running tasks, and still selects', async t => {
  const fixture = makeFixture(t);
  const warnings = [];
  const result = await select(fixture, {
    warnings,
    scanResults: { sample: new Error('broken\nscan') },
    windows: { sample: { five: 20, weekly: 100 } }
  });
  assert.equal(result.selection.runningTasks, 0);
  assert.ok(warnings.some(message => message.includes('집계 실패(sample): broken scan')));
});

test('closed task results produce a warning', async t => {
  const fixture = makeFixture(t);
  const warnings = [];
  const calls = [];
  await select(fixture, {
    dryRun: false,
    closeDeadJobs: true,
    warnings,
    scan: scanFor(fixture, { sample: { tasks: [], closed: [{ jobId: 'stale-job' }] } }, calls),
    acquireLock: async () => () => {}
  });
  assert.equal(calls[0].close, true);
  assert.ok(warnings.some(message => message.includes('비정상 종료 job 정리 sample: stale-job')));
});

test('lock timeout warns and continues to record a selection', async t => {
  const fixture = makeFixture(t);
  const warnings = [];
  let lockArgs;
  const result = await select(fixture, {
    dryRun: false,
    warnings,
    acquireLock: async (...args) => { lockArgs = args; return null; }
  });
  assert.equal(result.account, 'sample');
  assert.equal(lockArgs[0], fixture.lockFile);
  assert.equal(lockArgs[1], 30_000);
  assert.ok(warnings.some(message => message.includes('선택 락 대기 초과')));
  assert.equal(JSON.parse(fs.readFileSync(fixture.picksFile, 'utf8')).sample.length, 1);
});

test('lock release runs when no candidate is available', async t => {
  const fixture = makeFixture(t);
  let releases = 0;
  await assert.rejects(select(fixture, {
    dryRun: false,
    windows: { sample: { five: 100, weekly: 0 } },
    acquireLock: async () => () => { releases++; }
  }), /사용 가능한 계정이 없어요/);
  assert.equal(releases, 1);
});

test('real selection lock prevents concurrent hard picks from oversubscribing one account', async t => {
  const fixture = makeFixture(t);
  const options = {
    dryRun: false,
    tier: 'hard',
    windows: { sample: { five: 20, weekly: 100 } }
  };
  const results = await Promise.allSettled([select(fixture, options), select(fixture, options)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const rejection = results.find(result => result.status === 'rejected');
  assert.match(rejection.reason.message, /필요 40%/);
  const record = JSON.parse(fs.readFileSync(fixture.picksFile, 'utf8'));
  assert.equal(record.sample.length, 1);
  assert.equal(fs.existsSync(fixture.lockFile), false);
});

test('no eligible candidates report displayed quotas, source, reasons, and earliest window', async t => {
  const fixture = makeFixture(t, ['fiveShort', 'weeklyShort']);
  await assert.rejects(select(fixture, {
    targets: ['fiveShort', 'weeklyShort'],
    windows: {
      fiveShort: { five: 19.5, weekly: 50, fiveReset: NOW + HOUR, weeklyReset: NOW + 3 * HOUR },
      weeklyShort: { five: 90, weekly: 2.99, fiveReset: NOW + 2 * HOUR, weeklyReset: NOW + HOUR / 2 }
    }
  }), error => {
    assert.match(error.message, /fiveShort: 5시간 19\.5% \(필요 20%\), 주간 50% \(필요 3%\) \(server\)/);
    assert.match(error.message, /5시간 잔여 부족/);
    assert.match(error.message, /weeklyShort: 5시간 90% \(필요 20%\), 주간 2\.99% \(필요 3%\) \(server\)/);
    assert.match(error.message, /주간 잔여 부족/);
    assert.match(error.message, /가장 빨리 풀리는 창: weeklyShort 주간/);
    return true;
  });
});

test('an empty candidate list reports that there is no target account', async t => {
  const fixture = makeFixture(t);
  await assert.rejects(select(fixture, { targets: [] }), /균등 분할 대상 계정이 없어요/);
});
