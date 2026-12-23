import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { createAgyAdapter } from '../src/adapters/agy/index.mjs';
import { ORIGINAL_HOME_ENV } from '../src/adapters/agy/home.mjs';
import {
  AGY_AUTH_MODES,
  DEFAULT_AGY_AUTH_MODE,
  buildAgyExecutionEnv,
  createAgyQuotaProvider,
  detectCurrentAgyAuthMode,
  isValidAgyAuthMode,
  normalizeAgyAuthMode,
  parseAgyLoginStatus,
  resolveAgyAccountEnv,
  resolveAgyAccountUnset
} from '../src/adapters/agy/quota.mjs';
import { renderAccountsTable } from '../src/cli/format.mjs';
import { windowsAgyShellScript } from '../src/cli/shell.mjs';
import { BIN_PATH } from '../src/contracts.mjs';
import {
  accountAuthModeFor,
  accountIdentityKey,
  getAgentQuotaSummary,
  resolveEffectiveAccounts,
  selectAccount
} from '../src/core/account-router.mjs';
import { loadAccounts, saveAccounts, validateAccounts, validateConfig } from '../src/core/config.mjs';
import { prepareNewTask, runTaskWorker } from '../src/core/worker-runtime.mjs';
import { createServices } from '../src/monitor/data.mjs';
import { startWebServer } from '../src/monitor/web-server.mjs';

const POLLUTED_ENV = {
  AGY_UNIFIED_LOGIN: 'true',
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
  ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'polluted-data-dir',
  AGY_ADC_AUTH: 'polluted-adc'
};

test('Windows dashboard shell starts in the selected AGY home even with a stale inherited profile',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await makeHome(t);
    const home = path.join(root, "AGY's account");
    await mkdir(home);
    const profile = { home, authMode: 'file' };
    const script = [
      "$ProgressPreference = 'SilentlyContinue'",
      windowsAgyShellScript(resolveAgyAccountEnv(profile), resolveAgyAccountUnset(profile)),
      '[pscustomobject]@{ Profile = $env:USERPROFILE; Home = $HOME; Tilde = (Resolve-Path ~).Path; Directory = (Get-Location).Path; FileMode = $env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE; Unified = $env:AGY_UNIFIED_LOGIN } | ConvertTo-Json -Compress'
    ].join('\n');
    const output = execFileSync('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { ...process.env, ...POLLUTED_ENV }, encoding: 'utf8', windowsHide: true
    });
    assert.deepEqual(JSON.parse(output), {
      Profile: home, Home: home, Tilde: home, Directory: home, FileMode: 'true', Unified: null
    });
  });

test('opening an AGY shell refreshes links for the original home and preserves private files', async t => {
  const root = await makeHome(t);
  const original = path.join(root, 'original');
  const homes = ['one', 'two'].map(name => path.join(root, name));
  const homeEnv = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previousHome = process.env[ORIGINAL_HOME_ENV];
  process.env[ORIGINAL_HOME_ENV] = original;
  t.after(() => {
    if (previousHome === undefined) delete process.env[ORIGINAL_HOME_ENV];
    else process.env[ORIGINAL_HOME_ENV] = previousHome;
  });
  for (const dir of ['.agents', '.gemini', 'settings', 'obsolete']) {
    await mkdir(path.join(original, dir), { recursive: true });
  }
  await writeFile(path.join(original, 'settings', 'shared.txt'), 'shared');
  await writeFile(path.join(original, '.gemini', 'private.txt'), 'original token');
  await writeFile(path.join(original, '.profile'), 'profile');
  const accounts = Object.fromEntries(homes.map((home, index) => ['worker-' + index, { home, authMode: 'file' }]));
  validateAccounts({ agy: accounts });
  assert.notEqual(accountIdentityKey('agy', accounts['worker-0']), accountIdentityKey('agy', accounts['worker-1']));
  assert.throws(() => validateAccounts({ agy: { ...accounts, duplicate: accounts['worker-0'] } }), /duplicate agy account home/);
  const launched = [];
  const elevationRequests = [];
  const makeLink = fs.symlinkSync;
  if (process.platform === 'win32') {
    t.mock.method(fs, 'symlinkSync', (_source, _target, type) => {
      assert.ok(['file', 'dir'].includes(type));
      throw Object.assign(new Error('Symbolic link privilege required'), { code: 'EPERM' });
    });
  }
  const services = createServices({
    homeDir: root, openAccountShell: async options => { launched.push(options); },
    elevateAgyHomeLinks: async blocked => {
      elevationRequests.push(blocked.map(({ name }) => name));
      for (const { source, target } of blocked) {
        // A Windows junction stands in for an elevated directory symlink in this non-elevated test.
        if (fs.statSync(source).isDirectory()) makeLink(source, target, 'junction');
      }
    }
  });
  for (const [alias, profile] of Object.entries(accounts)) {
    const result = await services.openAccountShell('agy', { alias, ...profile });
    const { home } = profile;
    const options = launched.at(-1);
    assert.equal(options.env[homeEnv], home);
    assert.equal(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
    assert.ok(options.unset.includes('AGY_UNIFIED_LOGIN'));
    assert.equal(await realpath(path.join(home, '.agents')), await realpath(path.join(original, '.agents')));
    assert.equal(await readFile(path.join(home, 'settings', 'shared.txt'), 'utf8'), 'shared');
    await assert.rejects(readFile(path.join(home, '.gemini', 'private.txt')), { code: 'ENOENT' });
    assert.equal(buildAgyExecutionEnv(process.env, {}, { account: profile })[homeEnv], home);
    if (process.platform === 'win32') {
      assert.ok(elevationRequests.at(-1).includes('.profile'));
      assert.deepEqual(result.linkWarnings, [{ name: '.profile', code: 'LINK_CREATE_FAILED' }]);
    } else {
      assert.equal(await readFile(path.join(home, '.profile'), 'utf8'), 'profile');
      assert.equal(result.linkWarnings, undefined);
    }
  }
  const summary = await getAgentQuotaSummary({
    agentId: 'agy', adapter: {}, accounts, homeDir: root, dryRun: true, excludeOrchestrator: true,
    config: { agents: { agy: { accounts } } }, env: launched[0].env
  });
  assert.deepEqual(summary.accounts.map(item => item.account), ['worker-1']);
  const [home] = homes;
  await rename(path.join(original, 'obsolete'), path.join(original, 'new-folder'));
  await writeFile(path.join(home, 'local.txt'), 'private');
  await writeFile(path.join(home, '.gemini', 'private.txt'), 'secondary token');
  await writeFile(path.join(original, 'local.txt'), 'shared');
  const refreshed = await services.openAccountShell('agy', accounts['worker-0']);
  assert.ok(!(await readdir(home)).includes('obsolete'));
  assert.ok((await readdir(home)).includes('new-folder'));
  assert.equal(await readFile(path.join(home, 'local.txt'), 'utf8'), 'private');
  assert.equal(await readFile(path.join(home, '.gemini', 'private.txt'), 'utf8'), 'secondary token');
  assert.ok(refreshed.linkWarnings.some(({ name, code }) => name === 'local.txt' && code === 'EEXIST'));
  if (process.platform === 'win32') {
    assert.equal(elevationRequests.length, 3);
    assert.deepEqual(elevationRequests.at(-1).sort(), ['.profile', 'new-folder']);
  }
});

const SLOT_ENV = {
  unified: {},
  isolated: { AGY_UNIFIED_LOGIN: 'false' },
  file: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }
};
const SLOT_UNSET = {
  unified: [],
  isolated: ['AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH'],
  file: ['AGY_UNIFIED_LOGIN', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH']
};

async function makeHome(t, prefix = 'aic-agy-slots-') {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  return homeDir;
}

// Temporarily pollute the real process env (quota/adapter execution reads
// process.env as its base) and restore every touched key afterwards.
async function withProcessEnv(overrides, run) {
  const saved = new Map();
  for (const key of Object.keys(overrides)) {
    saved.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fakeChild(output = '', exitCode = 0) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  child.kill = () => true;
  process.nextTick(() => {
    if (output) child.stdout.write(output);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', exitCode);
  });
  return child;
}

function envValue(env, key) {
  // Windows env keys are case-insensitive; match the way buildAgyExecutionEnv does.
  const actual = Object.keys(env).find(name =>
    process.platform === 'win32' ? name.toUpperCase() === key : name === key);
  return actual === undefined ? undefined : env[actual];
}

// Contract: the three agy auth slots are exactly ['unified','isolated','file']
// with unified as the default, the values named in the 3-slot feature spec.
// Reason: every other layer (config validation, router identity, monitor
// shells) derives validity/defaults from these helpers, so a drift here
// silently reclassifies accounts. Basis: src/adapters/agy/quota.mjs
// AGY_AUTH_MODES / DEFAULT_AGY_AUTH_MODE / normalizeAgyAuthMode.
test('agy auth mode constants and normalization define exactly the three slots', () => {
  assert.deepEqual(AGY_AUTH_MODES, ['unified', 'isolated', 'file']);
  assert.equal(DEFAULT_AGY_AUTH_MODE, 'unified');
  for (const mode of AGY_AUTH_MODES) assert.equal(isValidAgyAuthMode(mode), true, mode);
  for (const mode of ['Unified', 'legacy', '', null, undefined, 1]) {
    assert.equal(isValidAgyAuthMode(mode), false, String(mode));
  }
  assert.equal(normalizeAgyAuthMode(undefined), 'unified');
  assert.equal(normalizeAgyAuthMode({}), 'unified');
  assert.equal(normalizeAgyAuthMode('isolated'), 'isolated');
  assert.equal(normalizeAgyAuthMode({ authMode: 'file' }), 'file');
  assert.equal(normalizeAgyAuthMode({ authMode: 'bogus' }), null);
  assert.equal(normalizeAgyAuthMode('/legacy-home'), null,
    'a string argument is read as the mode itself; legacy string accounts are mapped to unified by accountAuthModeFor instead');
});

// Contract: resolveAgyAccountEnv/Unset return, per slot, only the variables the
// spec assigns to that slot (unified: both unset; isolated: AGY_UNIFIED_LOGIN=false
// plus three unsets; file: force-token=true plus three unsets), and undefined
// authMode means unified. Reason: a swapped env/unset pair would log a worker
// into the wrong Google account slot. Basis: src/adapters/agy/quota.mjs
// AUTH_SETTINGS and the user-confirmed slot matrix in the task description.
test('resolveAgyAccountEnv/Unset return the exact slot matrix for all three modes', () => {
  for (const mode of AGY_AUTH_MODES) {
    assert.deepEqual(resolveAgyAccountEnv({ authMode: mode }), SLOT_ENV[mode], `${mode} env`);
    assert.deepEqual(resolveAgyAccountUnset({ authMode: mode }), SLOT_UNSET[mode], `${mode} unset`);
    // The adapter surface must expose the same matrix (worker-runtime and the
    // CLI shell call adapter.resolveAccountEnv/Unset, not the raw helpers).
    const adapter = createAgyAdapter();
    assert.deepEqual(adapter.resolveAccountEnv({ authMode: mode }), SLOT_ENV[mode], `adapter ${mode} env`);
    assert.deepEqual(adapter.resolveAccountUnset({ authMode: mode }), SLOT_UNSET[mode], `adapter ${mode} unset`);
  }
  assert.deepEqual(resolveAgyAccountEnv({}), SLOT_ENV.unified);
  assert.deepEqual(resolveAgyAccountEnv(), SLOT_ENV.unified);
  assert.deepEqual(resolveAgyAccountUnset({ home: '/legacy-profile' }), SLOT_UNSET.unified,
    'legacy home-only accounts resolve as the unified slot');
  // Returned objects are copies: mutating one must not poison later callers.
  const env = resolveAgyAccountEnv({ authMode: 'isolated' });
  env.AGY_UNIFIED_LOGIN = 'true';
  assert.deepEqual(resolveAgyAccountEnv({ authMode: 'isolated' }), SLOT_ENV.isolated);
});

// Contract: buildAgyExecutionEnv removes other slots' variables left in the
// parent env before applying the slot env, never mutates the base env, and a
// null/undefined override deletes the key. Reason: the orchestrator process
// may itself run under isolated/file env, and inheriting those vars would make
// a unified/file worker authenticate as the orchestrator. Basis:
// src/adapters/agy/quota.mjs buildAgyExecutionEnv (unset loop, override loop).
test('buildAgyExecutionEnv strips polluted parent vars of other slots without mutating base', () => {
  const base = { ...POLLUTED_ENV, KEEP_ME: '1' };
  const baseSnapshot = { ...base };

  const unified = buildAgyExecutionEnv(base, resolveAgyAccountEnv({ authMode: 'unified' }), { authMode: 'unified' });
  assert.equal(envValue(unified, 'AGY_UNIFIED_LOGIN'), 'true');
  assert.equal(envValue(unified, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), 'true');
  assert.equal(unified.KEEP_ME, '1');
  assert.equal(unified.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'polluted-data-dir',
    'unified leaves inherited environment variables untouched');

  const isolated = buildAgyExecutionEnv(base, resolveAgyAccountEnv({ authMode: 'isolated' }), { authMode: 'isolated' });
  assert.equal(isolated.AGY_UNIFIED_LOGIN, 'false');
  assert.equal(envValue(isolated, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), undefined);
  assert.equal(envValue(isolated, 'ANTIGRAVITY_EXECUTABLE_DATA_DIR'), undefined);
  assert.equal(envValue(isolated, 'AGY_ADC_AUTH'), undefined);

  const file = buildAgyExecutionEnv(base, resolveAgyAccountEnv({ authMode: 'file' }), { authMode: 'file' });
  assert.equal(file.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(envValue(file, 'AGY_UNIFIED_LOGIN'), undefined);
  assert.equal(envValue(file, 'ANTIGRAVITY_EXECUTABLE_DATA_DIR'), undefined);
  assert.equal(envValue(file, 'AGY_ADC_AUTH'), undefined);

  assert.deepEqual(base, baseSnapshot, 'base env object is never mutated');

  const nulled = buildAgyExecutionEnv({ DROP_ME: '1', KEEP_ME: '2' },
    { DROP_ME: null, ALSO_DROP: undefined }, { authMode: 'unified' });
  assert.equal(envValue(nulled, 'DROP_ME'), undefined);
  assert.equal(envValue(nulled, 'ALSO_DROP'), undefined);
  assert.equal(nulled.KEEP_ME, '2');
});

// Contract: an explicit authMode option takes precedence over account.authMode
// in buildAgyExecutionEnv. Reason: worker-runtime passes accountAuthMode
// separately (accountAuthModeFor) and the adapter must honour that resolved
// slot even if accountProfile were stale. Basis: src/adapters/agy/quota.mjs
// `resolveAgyAccountUnset(authMode ? { authMode } : account)`.
test('buildAgyExecutionEnv prefers the explicit authMode over account.authMode', () => {
  const base = { AGY_UNIFIED_LOGIN: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' };
  const result = buildAgyExecutionEnv(base, {}, { account: { authMode: 'file' }, authMode: 'isolated' });
  assert.equal(result.AGY_UNIFIED_LOGIN, 'true',
    'isolated slot does not unset AGY_UNIFIED_LOGIN (file slot would have)');
  assert.equal(envValue(result, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), undefined,
    'isolated slot unsets the force-file var (file slot would have kept it)');
  const byAccount = buildAgyExecutionEnv(base, {}, { account: { authMode: 'file' } });
  assert.equal(envValue(byAccount, 'AGY_UNIFIED_LOGIN'), undefined);
  assert.equal(byAccount.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
});

// Contract: detectCurrentAgyAuthMode classifies the current process env as
// isolated (AGY_UNIFIED_LOGIN=false), else file (force=true), else unified,
// comparing values case-insensitively and isolated before file. Reason:
// --exclude-orchestrator and shell launches rely on this to identify which
// slot the orchestrator itself occupies. Basis: src/adapters/agy/quota.mjs
// detectCurrentAgyAuthMode.
test('detectCurrentAgyAuthMode maps env combinations to slots case-insensitively', () => {
  assert.equal(detectCurrentAgyAuthMode({}), 'unified');
  assert.equal(detectCurrentAgyAuthMode({ AGY_UNIFIED_LOGIN: 'true' }), 'unified');
  assert.equal(detectCurrentAgyAuthMode({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false' }), 'unified');
  assert.equal(detectCurrentAgyAuthMode({ AGY_UNIFIED_LOGIN: 'false' }), 'isolated');
  assert.equal(detectCurrentAgyAuthMode({ AGY_UNIFIED_LOGIN: 'FALSE' }), 'isolated');
  assert.equal(detectCurrentAgyAuthMode({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }), 'file');
  assert.equal(detectCurrentAgyAuthMode({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'True' }), 'file');
  assert.equal(detectCurrentAgyAuthMode({
    AGY_UNIFIED_LOGIN: 'false', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true'
  }), 'isolated', 'isolated is checked before file when both leaks are present');
  if (process.platform === 'win32') {
    assert.equal(detectCurrentAgyAuthMode({ agy_unified_login: 'false' }), 'isolated',
      'Windows env key lookup is case-insensitive');
  }
});

// Contract: quotaProvider.readAccountUsage spawns `usage --json` with the env
// of the account's own slot even when the parent env carries another slot's
// variables, for every slot (undefined authMode = unified). Reason: quota
// must be read from the same login the worker would use, or routing compares
// the wrong account's quota. Basis: src/adapters/agy/quota.mjs
// createAgyQuotaProvider (buildAgyExecutionEnv(process.env, slot env)).
test('agy quota provider starts usage and login status together with the same slot env', async () => {
  const login = 'Signed in as agy@example.test (Google OAuth).';
  assert.equal(parseAgyLoginStatus(login), 'agy@example.test');
  assert.equal(parseAgyLoginStatus('Not signed in.'), null);
  assert.equal(parseAgyLoginStatus('Signed in as (Google OAuth).'), null);
  const payload = JSON.stringify({
    status: 'SUCCESS',
    command: { data: { groups: [{ name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.5, reset_time: '2030-01-01T00:00:00Z' }
    ] }] } }
  });
  for (const [authMode, expected] of [
    [undefined, { AGY_UNIFIED_LOGIN: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }],
    ['unified', { AGY_UNIFIED_LOGIN: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }],
    ['isolated', {
      AGY_UNIFIED_LOGIN: 'false', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: undefined,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined, AGY_ADC_AUTH: undefined
    }],
    ['file', {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_UNIFIED_LOGIN: undefined,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: undefined, AGY_ADC_AUTH: undefined
    }]
  ]) {
    const captured = [];
    const spawn = (command, args, options) => {
      captured.push({ args, options });
      if (args.includes('login') && authMode === 'file') throw new Error('login status unavailable');
      if (args.includes('login')) return fakeChild(login, authMode === 'isolated' ? 1 : 0);
      return fakeChild(payload);
    };
    const provider = createAgyQuotaProvider('agy-fake', ['prefix'], spawn);
    await withProcessEnv(POLLUTED_ENV, async () => {
      const lookup = provider.readAccountUsage({ account: { authMode } });
      assert.deepEqual(captured.map(call => call.args), [['prefix', 'usage', '--json'], ['prefix', 'login', '--status']]);
      const usage = await lookup;
      assert.equal(usage.weeklyRemaining, 50, `${authMode} quota payload parsed`);
      if (authMode === 'file' || authMode === 'isolated') assert.equal(Object.hasOwn(usage, 'identity'), false);
      else assert.equal(usage.identity, 'agy@example.test');
    });
    assert.deepEqual(captured[0].options.env, captured[1].options.env);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(envValue(captured[0].options.env, key), value,
        `${authMode} slot must pass ${key}=${value} to the quota command`);
    }
  }
});

// Contract: agy adapter.execute builds its spawn env from process.env with
// the slot carried by ctx.accountAuthMode / ctx.accountProfile, so a polluted
// orchestrator env cannot leak another slot into the child. Reason: this is
// the execution path workers actually run; env helpers alone do not prove the
// adapter wires them in. Basis: src/adapters/agy/index.mjs execute() calling
// buildAgyExecutionEnv(process.env, ctx.env, { account, authMode }).
test('agy adapter execute spawns with the ctx slot env despite polluted parent env', async () => {
  const stream = [
    { event: 'init', conversation_id: 'agy-session' },
    { event: 'result', result: { conversation_id: 'agy-session', status: 'SUCCESS', response: 'done' } }
  ].map(line => JSON.stringify(line)).join('\n') + '\n';
  for (const mode of AGY_AUTH_MODES) {
    const captured = {};
    const adapter = createAgyAdapter({
      command: 'agy-fake',
      spawnCommand: (command, args, options) => {
        captured.command = command;
        captured.args = args;
        captured.options = options;
        return fakeChild(stream);
      }
    });
    const result = await withProcessEnv(POLLUTED_ENV, async () => adapter.execute({
      taskId: 'task-agy-slot', runNumber: 1, prompt: 'do the work', cwd: process.cwd(),
      model: null, effort: null, sandbox: 'read-only', sessionId: null,
      schema: null, schemaPath: null, account: mode, accountHome: null,
      accountProfile: { authMode: mode }, accountAuthMode: mode,
      env: resolveAgyAccountEnv({ authMode: mode }),
      signal: new AbortController().signal, emit() {}, logRaw() {}
    }));
    assert.equal(result.exitCode, 0, `${mode} execution succeeds`);
    assert.equal(result.rawOutput, 'done');
    for (const key of [...Object.keys(SLOT_ENV[mode]), ...SLOT_UNSET[mode]]) {
      assert.equal(envValue(captured.options.env, key), SLOT_ENV[mode][key],
        `${mode} child env must carry ${key}=${SLOT_ENV[mode][key]}`);
    }
  }
});

// Contract: validateAccounts accepts agy accounts with authMode and no home
// (all three slots together), legacy home-only/string accounts, and
// home+authMode; it rejects an invalid authMode, an account with neither
// home nor authMode, missing fields on other agents, and empty agy objects.
// Reason: accounts.json is the persisted contract other tools read; accepting
// a bad slot would defer the failure to spawn time. Basis: src/core/config.mjs
// validateAccountEntries agy branch.
test('validateAccounts accepts authMode-only agy slots and rejects invalid or duplicate slots', () => {
  assert.doesNotThrow(() => validateAccounts({
    agy: {
      primary: { authMode: 'unified' },
      second: { authMode: 'isolated' },
      third: { authMode: 'file' }
    }
  }));
  assert.doesNotThrow(() => validateAccounts({ agy: { legacy: '/profiles/agy' } }), 'legacy string home');
  assert.doesNotThrow(() => validateAccounts({ agy: { legacy: { home: '/profiles/agy' } } }), 'legacy home object');
  assert.doesNotThrow(() => validateAccounts({
    agy: { withHome: { home: '/profiles/agy', authMode: 'file' } }
  }), 'home alongside a valid authMode stays allowed');

  assert.throws(() => validateAccounts({ agy: { bad: { authMode: 'bogus' } } }),
    error => error instanceof TypeError && /accounts\.agy\.bad\.authMode/.test(error.message));
  assert.throws(() => validateAccounts({ agy: { bad: { authMode: 'Unified' } } }),
    /accounts\.agy\.bad\.authMode/, 'authMode values are case-sensitive slot names');
  assert.throws(() => validateAccounts({ agy: { bad: {} } }),
    /accounts\.agy\.bad\.authMode/, 'an agy account needs home or authMode');
  assert.throws(() => validateAccounts({ agy: { bad: { home: 123, authMode: 'file' } } }),
    /accounts\.agy\.bad\.home/);

  // Duplicate slot rejection, including the implicit unified slot.
  assert.throws(() => validateAccounts({
    agy: { a: { authMode: 'isolated' }, b: { authMode: 'isolated' } }
  }), /duplicate agy authMode 'isolated'/);
  assert.throws(() => validateAccounts({
    agy: { legacy: '/profiles/agy', explicit: { authMode: 'unified' } }
  }), /duplicate agy authMode 'unified'/, 'legacy home-only accounts occupy the unified slot');
  assert.throws(() => validateAccounts({
    agy: { legacy: { home: '/profiles/agy' }, explicit: { authMode: 'unified' } }
  }), /duplicate agy authMode 'unified'/);
  assert.throws(() => validateAccounts({
    agy: {
      a: { authMode: 'unified' }, b: { authMode: 'isolated' },
      c: { authMode: 'file' }, d: { authMode: 'file' }
    }
  }), /duplicate agy authMode 'file'/, 'a fourth agy account cannot fit the three slots');

  // Other agents still require a home; authMode does not substitute for it.
  assert.throws(() => validateAccounts({ codex: { worker: { authMode: 'isolated' } } }),
    /accounts\.codex\.worker\.home/);
  assert.throws(() => validateAccounts({ codex: { worker: {} } }), /accounts\.codex\.worker\.home/);
  assert.doesNotThrow(() => validateAccounts({ codex: { worker: { home: '/profiles/codex' } } }));
});

// Contract: validateConfig applies the same agy slot rules to
// agents.<id>.accounts, and saveAccounts/loadAccounts round-trip authMode-only
// entries (a rejected duplicate save leaves the previous file intact).
// Reason: config.json/accounts.json persistence is where a bad slot would
// otherwise be stored and re-read by CLI/monitor. Basis: src/core/config.mjs
// validateConfig -> validateAccountEntries, saveAccounts validates first.
test('validateConfig enforces agy slots and accounts persistence round-trips authMode-only entries', async t => {
  assert.doesNotThrow(() => validateConfig({
    agents: { agy: { accounts: {
      second: { authMode: 'isolated' }, third: { authMode: 'file' }
    } } }
  }));
  assert.throws(() => validateConfig({
    agents: { agy: { accounts: { bad: { authMode: 'nope' } } } }
  }), error => error instanceof TypeError && /agents\.agy\.accounts\.bad\.authMode/.test(error.message));
  assert.throws(() => validateConfig({
    agents: { agy: { accounts: { a: { authMode: 'file' }, b: { authMode: 'file' } } } }
  }), /duplicate agy authMode 'file'/);
  assert.throws(() => validateConfig({
    agents: { codex: { accounts: { worker: { authMode: 'file' } } } }
  }), /agents\.codex\.accounts\.worker\.home/);

  const homeDir = await makeHome(t);
  saveAccounts({ agy: { second: { authMode: 'isolated' }, third: { authMode: 'file' } } }, { homeDir });
  assert.deepEqual(loadAccounts({ homeDir }), {
    agy: { second: { authMode: 'isolated' }, third: { authMode: 'file' } }
  }, 'authMode-only accounts survive the save/load round trip without a home');
  assert.throws(() => saveAccounts({
    agy: { a: { authMode: 'file' }, b: { authMode: 'file' } }
  }, { homeDir }), /duplicate agy authMode/);
  assert.deepEqual(loadAccounts({ homeDir }), {
    agy: { second: { authMode: 'isolated' }, third: { authMode: 'file' } }
  }, 'a rejected save does not overwrite the previously stored accounts');
});

// Contract: accountAuthModeFor/accountIdentityKey key agy accounts by slot
// ('agy:<mode>', legacy/invalid -> unified) and other agents by canonical
// home. Reason: router matching (default detection, exclude-orchestrator,
// startup-retry skip sets) compares identities, not aliases. Basis:
// src/core/account-router.mjs accountAuthModeFor/accountIdentityKey.
test('account identity helpers key agy accounts by slot and others by home', () => {
  assert.equal(accountAuthModeFor('agy', { authMode: 'file' }), 'file');
  assert.equal(accountAuthModeFor('agy', '/legacy-home'), 'unified');
  assert.equal(accountAuthModeFor('agy', { home: '/legacy-home' }), 'unified');
  assert.equal(accountAuthModeFor('agy', { authMode: 'bogus' }), 'unified',
    'validation rejects bogus modes upstream; the router defensively defaults');
  assert.equal(accountAuthModeFor('codex', { home: '/profiles/codex', authMode: 'file' }), null);
  assert.equal(accountIdentityKey('agy', { authMode: 'isolated' }), 'agy:isolated');
  assert.equal(accountIdentityKey('agy', '/legacy-home'), 'agy:unified');
  assert.notEqual(
    accountIdentityKey('agy', { authMode: 'isolated' }),
    accountIdentityKey('agy', { authMode: 'file' })
  );
});

// Shared fake user-home setup for resolveEffectiveAccounts: discovery checks
// os.homedir()/.gemini/antigravity-cli existence, mirroring tests/core.test.mjs.
async function fakeUserHome(t, { withAgyHome }) {
  const root = await makeHome(t, 'aic-agy-user-home-');
  const agyHome = path.join(root, '.gemini', 'antigravity-cli');
  if (withAgyHome) await mkdir(agyHome, { recursive: true });
  const originalHomedir = os.homedir;
  os.homedir = () => root;
  t.after(() => { os.homedir = originalHomedir; });
  return { root, agyHome };
}

// Contract: resolveEffectiveAccounts auto-adds the discovered default agy
// account (unified slot, isDefault) when no unified account is registered —
// including when only isolated/file are registered — uses the next free
// 'default-N' alias on collision, and adds nothing when a unified (or legacy
// home-only) account already exists or the native profile dir is absent.
// A disabled unified account still counts as registered. Reason: quota and
// routing must always see the orchestrator's own unified login as a candidate
// unless explicitly excluded. Basis: src/core/account-router.mjs
// resolveEffectiveAccounts / discoverDefaultAccount (agy branch).
test('resolveEffectiveAccounts auto-adds the unified default only when no unified slot exists', async t => {
  const { agyHome } = await fakeUserHome(t, { withAgyHome: true });
  const adapter = { capabilities: { multiAccount: true, quotaAware: true } };

  assert.deepEqual(
    resolveEffectiveAccounts({ agentId: 'agy', adapter, config: { agents: { agy: { accounts: {} } } } }),
    { default: { home: agyHome, authMode: 'unified', isDefault: true } }
  );
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { second: { authMode: 'isolated' } } } } }
    }),
    {
      second: { authMode: 'isolated' },
      default: { home: agyHome, authMode: 'unified', isDefault: true }
    },
    'registering only the isolated slot still exposes the unified default'
  );
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { default: { authMode: 'file' } } } } }
    }),
    {
      default: { authMode: 'file' },
      'default-2': { home: agyHome, authMode: 'unified', isDefault: true }
    },
    'the auto default takes the next free alias when "default" is taken by another slot'
  );
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { main: { authMode: 'unified' } } } } }
    }),
    { main: { authMode: 'unified' } },
    'an explicitly registered unified slot suppresses auto-discovery'
  );
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { main: '/some/legacy-home' } } } }
    }),
    { main: '/some/legacy-home' },
    'a legacy home-only account already occupies the unified slot'
  );
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { main: { authMode: 'unified', enabled: false } } } } }
    }),
    {},
    'a disabled unified account is filtered out and not re-added under an automatic alias'
  );

  assert.equal(agyHome.endsWith(path.join('.gemini', 'antigravity-cli')), true);
});

// Contract: when the native agy profile directory does not exist under the
// (faked) user home, resolveEffectiveAccounts invents no default account and
// returns only the registered slots. Reason: auto-discovery must reflect a
// real login profile, not fabricate a candidate on machines without one.
// Basis: src/core/account-router.mjs discoverDefaultAccount existsSync check.
test('resolveEffectiveAccounts adds no agy default without a native profile directory', async t => {
  const adapter = { capabilities: { multiAccount: true, quotaAware: true } };
  await fakeUserHome(t, { withAgyHome: false });
  assert.deepEqual(
    resolveEffectiveAccounts({
      agentId: 'agy', adapter,
      config: { agents: { agy: { accounts: { second: { authMode: 'isolated' } } } } }
    }),
    { second: { authMode: 'isolated' } }
  );
  assert.deepEqual(
    resolveEffectiveAccounts({ agentId: 'agy', adapter, config: { agents: { agy: { accounts: {} } } } }),
    {}
  );
});

// Contract: with excludeOrchestrator, the slot detected from the current
// process env (and only that slot) is removed from candidates; legacy
// home-only accounts count as unified; when no account matches the
// orchestrator slot the route fails instead of silently keeping it.
// Reason: workers must never run on the orchestrator's own login slot.
// Basis: src/core/account-router.mjs aliasesFor excludeOrchestrator branch
// (`identity = 'agy:' + detectCurrentAgyAuthMode(env)`).
test('--exclude-orchestrator removes exactly the current env slot for agy', async t => {
  const homeDir = await makeHome(t);
  const accounts = {
    primary: { authMode: 'unified' },
    second: { authMode: 'isolated' },
    third: { authMode: 'file' }
  };
  const config = { agents: { agy: { accounts } } };
  const remainingFor = async (env, customAccounts = accounts) => {
    const summary = await getAgentQuotaSummary({
      agentId: 'agy', adapter: {}, accounts: customAccounts,
      config: { agents: { agy: { accounts: customAccounts } } },
      homeDir, env, excludeOrchestrator: true, dryRun: true
    });
    return summary.accounts.map(item => item.account);
  };

  assert.deepEqual(await remainingFor({}), ['second', 'third'], 'no slot vars -> unified orchestrator');
  assert.deepEqual(await remainingFor({ AGY_UNIFIED_LOGIN: 'false' }), ['primary', 'third']);
  assert.deepEqual(await remainingFor({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' }), ['primary', 'second']);
  assert.deepEqual(
    await remainingFor({ AGY_UNIFIED_LOGIN: 'FALSE' }), ['primary', 'third'],
    'env value comparison is case-insensitive'
  );
  assert.deepEqual(
    await remainingFor({}, { legacy: '/profiles/agy', second: { authMode: 'isolated' } }),
    ['second'],
    'a legacy home-only account is the unified orchestrator slot'
  );
  assert.deepEqual(
    await remainingFor({ AGY_UNIFIED_LOGIN: 'false' },
      { primary: { authMode: 'unified' }, second: { authMode: 'isolated' }, third: { authMode: 'file' } }),
    ['primary', 'third']
  );

  await assert.rejects(
    selectAccount({
      agentId: 'agy', adapter: {}, accounts: { second: { authMode: 'isolated' } },
      config, homeDir, env: {}, excludeOrchestrator: true, dryRun: true
    }),
    /Could not identify the orchestrator account for agy/,
    'excluding a slot that is not registered fails loudly instead of using it'
  );
  assert.equal(config.agents.agy.accounts.primary.authMode, 'unified');
});

// Contract: worker-runtime resolves an explicitly assigned authMode-only agy
// account (no home) without an "unknown account"/home error and passes the
// slot env, accountProfile and accountAuthMode to the adapter for all three
// slots. Reason: the worker is the path that turns config accounts into
// spawned processes; a home requirement here would break slot-only accounts.
// Basis: src/core/worker-runtime.mjs executeAssignment (configuredAccount,
// accountHomeFor, adapter.resolveAccountEnv, accountAuthModeFor).
test('worker-runtime runs authMode-only agy accounts and passes slot env/profile to the adapter', async t => {
  const homeDir = await makeHome(t);
  const accounts = {
    primary: { authMode: 'unified' },
    second: { authMode: 'isolated' },
    third: { authMode: 'file' }
  };
  const config = {
    agents: { agy: { accounts } },
    watchdog: {
      inactivityMs: 60_000, initialActivityMs: 60_000, initialReportMs: 60_000,
      noReportMs: 60_000, repeatMs: 60_000, exitGraceMs: -1
    }
  };
  const contexts = [];
  const adapter = {
    id: 'agy',
    capabilities: { multiAccount: true, quotaAware: false, resume: true, streaming: true },
    resolveAccountEnv: resolveAgyAccountEnv,
    resolveAccountUnset: resolveAgyAccountUnset,
    async execute(ctx) {
      contexts.push(ctx);
      return { exitCode: 0, rawOutput: 'done', sessionId: 'agy-session-1' };
    }
  };
  for (const [alias, mode] of [['primary', 'unified'], ['second', 'isolated'], ['third', 'file']]) {
    const task = prepareNewTask({
      promptText: `run on the ${mode} slot`,
      plan: {
        agent: 'agy', role: null, account: alias, model: null, effort: null,
        sandbox: 'read-only', cwd: homeDir, schema: null, schemaPath: null, noProtocol: true
      },
      homeDir
    });
    const result = await runTaskWorker(task.taskId, { homeDir, config, registry: { get: () => adapter } });
    assert.equal(result.status, 'completed', `${mode} slot task completes (${result.errorMessage ?? ''})`);
  }
  const mainContexts = contexts.filter(ctx => !ctx.prompt.startsWith('[startup-probe]'));
  assert.equal(mainContexts.length, 3);
  for (const [index, mode] of AGY_AUTH_MODES.entries()) {
    assert.equal(mainContexts[index].accountAuthMode, mode, `${mode} ctx.accountAuthMode`);
    assert.deepEqual(mainContexts[index].accountProfile, { authMode: mode }, `${mode} ctx.accountProfile`);
    assert.deepEqual(mainContexts[index].env, { AIC_WORKER: '1', ...SLOT_ENV[mode] }, `${mode} ctx.env comes from the slot`);
    assert.equal(mainContexts[index].accountHome, null, `${mode} slot needs no home directory`);
  }
});

// Contract: monitor data openAccountShell('agy', ...) works with authMode and
// no home for every slot (authMode defaults to unified), returns the slot
// env/unset it launched with, and rejects an invalid authMode with TypeError
// without launching anything. Reason: the dashboard shell must open the same
// slot the CLI/woker would use. Basis: src/monitor/data.mjs openAccountShell
// agy branch (isValidAgyAuthMode gate before launch).
test('monitor openAccountShell launches agy slots by authMode without a home', async () => {
  const launched = [];
  const services = createServices({
    homeDir: 'C:\\agy-slot-test-home',
    openAccountShell: async options => { launched.push(options); }
  });

  for (const mode of AGY_AUTH_MODES) {
    const result = await services.openAccountShell('agy', { alias: `${mode}-alias`, authMode: mode });
    assert.equal(result.ok, true);
    assert.equal(result.authMode, mode);
    assert.deepEqual(result.env, SLOT_ENV[mode], `${mode} returned env`);
    assert.deepEqual(result.unset, SLOT_UNSET[mode], `${mode} returned unset`);
  }
  assert.deepEqual(launched.map(({ env, unset }) => ({ env, unset })),
    AGY_AUTH_MODES.map(mode => ({ env: SLOT_ENV[mode], unset: SLOT_UNSET[mode] })));
  assert.ok(launched.every(call => call.agentId === 'agy'));

  const defaulted = await services.openAccountShell('agy', { alias: 'defaulted' });
  assert.equal(defaulted.authMode, 'unified', 'omitted authMode defaults to the unified slot');
  assert.deepEqual(defaulted.env, {});
  assert.deepEqual(defaulted.unset, SLOT_UNSET.unified);

  const launchedBefore = launched.length;
  await assert.rejects(
    services.openAccountShell('agy', { alias: 'bad', authMode: 'bogus' }),
    error => error instanceof TypeError && /agy authMode must be unified, isolated or file/.test(error.message)
  );
  assert.equal(launched.length, launchedBefore, 'an invalid authMode launches no shell');
  await assert.rejects(
    services.openAccountShell('codex', { alias: 'worker' }),
    /Account home directory is required/,
    'non-agy agents still require a home'
  );
});

// Contract: POST /api/agents/open-shell accepts agy file/unified slots without
// a home body field, forwards env/unset, defaults a missing authMode to
// unified, and answers 400 (launching nothing) for an invalid authMode and
// for a non-agy agent without home. Reason: HTTP is the dashboard boundary;
// the home requirement must not leak into the agy slot path. Basis:
// src/monitor/web-server.mjs open-shell route (home check skipped for agy,
// TypeError -> 400) and src/monitor/data.mjs agy branch.
test('POST /api/agents/open-shell handles agy file and unified slots without home', async t => {
  const homeDir = await makeHome(t, 'aic-agy-web-');
  const launched = [];
  const web = await startWebServer({
    homeDir, port: 0,
    openAccountShell: async options => { launched.push(options); }
  });
  t.after(() => web.close());
  const post = body => fetch(`${web.url}/api/agents/open-shell`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: web.url },
    body: JSON.stringify(body)
  });

  const fileRes = await post({ agent: 'agy', alias: 'third', authMode: 'file' });
  assert.equal(fileRes.status, 200);
  const fileBody = await fileRes.json();
  assert.equal(fileBody.authMode, 'file');
  assert.deepEqual(fileBody.env, SLOT_ENV.file);
  assert.deepEqual(fileBody.unset, SLOT_UNSET.file);
  assert.deepEqual(launched.at(-1).env, SLOT_ENV.file);
  assert.deepEqual(launched.at(-1).unset, SLOT_UNSET.file);

  const unifiedRes = await post({ agent: 'agy', alias: 'primary' });
  assert.equal(unifiedRes.status, 200);
  const unifiedBody = await unifiedRes.json();
  assert.equal(unifiedBody.authMode, 'unified', 'missing authMode defaults to unified over HTTP too');
  assert.deepEqual(unifiedBody.env, {});
  assert.deepEqual(unifiedBody.unset, SLOT_UNSET.unified);

  const launchedBefore = launched.length;
  const invalidRes = await post({ agent: 'agy', alias: 'bad', authMode: 'bogus' });
  assert.equal(invalidRes.status, 400);
  assert.match((await invalidRes.json()).error, /authMode/);
  assert.equal(launched.length, launchedBefore, 'invalid authMode must not launch a shell');

  const noHomeRes = await post({ agent: 'codex', alias: 'worker' });
  assert.equal(noHomeRes.status, 400, 'non-agy agents still require home over HTTP');
  assert.equal(launched.length, launchedBefore);
});

// Contract: renderAccountsTable labels agy rows with their slot (unified
// 기본 / isolated flag / file flag), renders legacy agy accounts as unified,
// shows other agents' homes, and uses the 'HOME / AUTH MODE' header only when
// an agy row is present. Reason: `aic accounts` is how operators verify which
// slot each alias occupies before excluding the orchestrator. Basis:
// src/cli/format.mjs renderAccountsTable agyModes map.
test('renderAccountsTable displays agy slot labels and keeps home display for other agents', () => {
  const rendered = renderAccountsTable({
    agy: {
      primary: { authMode: 'unified' },
      second: { authMode: 'isolated' },
      third: { authMode: 'file' },
      legacyString: '/profiles/agy-legacy',
      legacyHome: { home: '/profiles/agy-home' }
    },
    codex: { worker: { home: '/profiles/codex-worker' } }
  });
  assert.match(rendered, /HOME \/ AUTH MODE/);
  assert.match(rendered, /unified \(기본\)/);
  assert.match(rendered, /isolated \(AGY_UNIFIED_LOGIN=false\)/);
  assert.match(rendered, /file \(AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true\)/);
  assert.ok(rendered.includes('/profiles/codex-worker'), 'codex rows still show the home path');
  assert.equal(rendered.match(/unified \(기본\)/g).length, 3,
    'explicit unified, legacy string and legacy home accounts all render as unified');

  const codexOnly = renderAccountsTable({ codex: { worker: { home: '/profiles/codex-worker' } } });
  assert.match(codexOnly, /HOME/);
  assert.doesNotMatch(codexOnly, /AUTH MODE/);
  assert.equal(renderAccountsTable({}), 'No accounts configured.');
});

// Minimal CLI subprocess runner (mirrors tests/cli-e2e.test.mjs) for the
// accounts/shell commands, always killing the child tree on timeout.
function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
}

function runCli(homeDir, args, { input, env = {}, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: path.dirname(BIN_PATH),
      env: { ...process.env, ...env, AI_COMPANION_HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTree(child.pid);
      reject(new Error(`aic ${args.join(' ')} timed out\n${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

// Contract: `aic accounts agy` lists authMode-only accounts (text shows the
// slot labels, --json returns the three slots with no invented home) from an
// accounts.json that contains no home for agy. Reason: the CLI is the
// operator-facing surface of the same contract the monitor renders.
// Basis: src/cli/index.mjs 'accounts' case (resolveEffectiveAccounts +
// renderAccountsTable) and src/core/config.mjs loadAccounts.
test('aic accounts lists authMode-only agy slots in text and JSON', async t => {
  const homeDir = await makeHome(t, 'aic-agy-cli-accounts-');
  const accounts = {
    agy: {
      primary: { authMode: 'unified' },
      second: { authMode: 'isolated' },
      third: { authMode: 'file' }
    }
  };
  await writeFile(path.join(homeDir, 'accounts.json'), JSON.stringify(accounts));

  const text = await runCli(homeDir, ['accounts', 'agy']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /primary/);
  assert.match(text.stdout, /unified \(기본\)/);
  assert.match(text.stdout, /isolated \(AGY_UNIFIED_LOGIN=false\)/);
  assert.match(text.stdout, /file \(AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true\)/);

  const json = await runCli(homeDir, ['accounts', 'agy', '--json']);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), accounts,
    'JSON accounts output preserves the three authMode-only slots verbatim');
});

// Contract: `aic shell agy <alias>` opens a shell carrying exactly the
// selected slot's env, with the other slots' variables removed from the
// inherited environment, for unified (env-less but unset-driven), isolated
// and file accounts that have no home. Reason: this is the interactive path
// an operator uses to log in per slot; inheriting the orchestrator's slot
// vars would log into the wrong account. Basis: src/cli/index.mjs 'shell'
// case (agy skips the home requirement, adapter env + unset) and
// src/cli/shell.mjs buildShellEnv.
test('aic shell agy applies each slot env and removes the other slots vars', async t => {
  const homeDir = await makeHome(t, 'aic-agy-cli-shell-');
  await writeFile(path.join(homeDir, 'accounts.json'), JSON.stringify({
    agy: {
      primary: { authMode: 'unified' },
      second: { authMode: 'isolated' },
      third: { authMode: 'file' }
    }
  }));
  const windows = process.platform === 'win32';
  const probe = windows
    ? [
        '[Console]::WriteLine("UNIFIEDLOGIN=[$env:AGY_UNIFIED_LOGIN]")',
        '[Console]::WriteLine("FORCEFILE=[$env:AGY_CLI_FORCE_FILE_TOKEN_STORAGE]")',
        '[Console]::WriteLine("DATADIR=[$env:ANTIGRAVITY_EXECUTABLE_DATA_DIR]")',
        '[Console]::WriteLine("ADCAUTH=[$env:AGY_ADC_AUTH]")',
        'exit 0'
      ].join('\r\n') + '\r\n'
    : 'printf "UNIFIEDLOGIN=[%s] FORCEFILE=[%s] DATADIR=[%s] ADCAUTH=[%s]\\n" '
      + '"$AGY_UNIFIED_LOGIN" "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" '
      + '"$ANTIGRAVITY_EXECUTABLE_DATA_DIR" "$AGY_ADC_AUTH"\nexit 0\n';
  const expectations = {
    primary: { UNIFIEDLOGIN: 'true', FORCEFILE: 'true', DATADIR: 'polluted-data-dir', ADCAUTH: 'polluted-adc' },
    second: { UNIFIEDLOGIN: 'false', FORCEFILE: '', DATADIR: '', ADCAUTH: '' },
    third: { UNIFIEDLOGIN: '', FORCEFILE: 'true', DATADIR: '', ADCAUTH: '' }
  };
  for (const [alias, expected] of Object.entries(expectations)) {
    const result = await runCli(homeDir, ['shell', 'agy', alias], {
      input: probe,
      env: { ...POLLUTED_ENV, SHELL: '/bin/sh' }
    });
    assert.equal(result.code, 0, `aic shell agy ${alias} exited ${result.code}: ${result.stderr}`);
    for (const [name, value] of Object.entries(expected)) {
      assert.ok(result.stdout.includes(`${name}=[${value}]`),
        `aic shell agy ${alias}: expected ${name}=[${value}] in:\n${result.stdout}\n${result.stderr}`);
    }
  }

  const missing = await runCli(homeDir, ['shell', 'agy', 'missing']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Unknown account 'missing' for 'agy'/);
});
