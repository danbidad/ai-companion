import {
  agyModelQuotaGroup, agyQuotaForGroup, DEFAULT_AGY_AUTH_MODE, detectCurrentAgyAuthMode, normalizeAgyAuthMode
} from '../adapters/agy/quota.mjs';
import { agyOriginalHome, fileAccountHome, ORIGINAL_HOME_ENV } from '../adapters/agy/home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCOUNT_PRIORITY, TASK_STATUS, WARNING_TYPES } from '../contracts.mjs';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs.mjs';
import { acquirePidLock } from '../utils/lock.mjs';
import { resolveHomeDir } from './config.mjs';
import { listTasks } from './store.mjs';

const cacheTtlMs = 30_000;
const reservationTtlMs = 60_000;
const estimateDecayMs = 120_000;
const timestamp = now => typeof now === 'function' ? Number(now()) : Number(now);
const timeOf = value => {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value * (value < 1e11 ? 1000 : 1) : null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export function resolveWeeklyPercentPerFull5h(agentId, model, agentConfig) {
  const configured = agentConfig?.weeklyPercentPerFull5h;
  const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (valid(configured)) return configured;
  const group = agentId === 'agy' ? agyModelQuotaGroup(model) : null;
  if (group && configured && typeof configured === 'object' && !Array.isArray(configured)
      && valid(configured[group])) return configured[group];
  if (agentId === 'agy') return group === 'claude' ? 50 : 25;
  return agentId === 'command-code' ? 50 : 100 / 7;
}

export function accountHomeFor(account) {
  return typeof account === 'string' ? account : account?.home ?? null;
}

export function accountAuthModeFor(agentId, account) {
  return agentId === 'agy'
    ? normalizeAgyAuthMode(typeof account === 'string' ? null : account) ?? DEFAULT_AGY_AUTH_MODE
    : null;
}

export function accountIdentityKey(agentId, account) {
  if (agentId !== 'agy') return canonicalHome(accountHomeFor(account));
  const home = fileAccountHome(account);
  return home ? 'agy:file:' + canonicalHome(home) : 'agy:' + accountAuthModeFor(agentId, account);
}

export function hasQuotaReserve(account) {
  return account?.minFiveHourQuota > 0 || account?.minWeeklyQuota > 0;
}

export function isAccountDisabled(config, agentId, alias) {
  const accounts = config.agents?.[agentId]?.accounts ?? {};
  return Object.hasOwn(accounts, alias) && accounts[alias]?.enabled === false;
}

export function hasAccountProfiles(config, agentId, effectiveAccounts) {
  return Object.keys(effectiveAccounts).length > 0
    || Object.keys(config.agents?.[agentId]?.accounts ?? {}).length > 0;
}

function enabledAccounts(accounts) {
  return Object.fromEntries(Object.entries(accounts).filter(([, entry]) => entry?.enabled !== false));
}

function canonicalHome(home) {
  if (!home) return null;
  let absolute = path.resolve(home);
  try {
    absolute = fs.realpathSync.native(absolute);
  } catch {
    // An account path may be configured before its profile is created.
  }
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function matchingAccountHomes(accounts, home) {
  const target = canonicalHome(home);
  return Object.values(accounts ?? {}).map(accountHomeFor)
    .filter(configuredHome => configuredHome && canonicalHome(configuredHome) === target);
}

const AGENT_HOME_ENV_KEYS = {
  codex: 'CODEX_HOME',
  claude: 'CLAUDE_CONFIG_DIR',
  opencode: 'OPENCODE_HOME',
  copilot: 'COPILOT_HOME'
};

const NATIVE_PROFILE_DIRS = new Map([
  ['agy', ['.gemini', 'antigravity-cli']],
  ['command-code', ['.commandcode']]
]);

export function defaultAccountHome(agentId, env = process.env) {
  const nativeProfile = NATIVE_PROFILE_DIRS.get(agentId);
  if (nativeProfile) return path.join(agentId === 'agy' ? agyOriginalHome(env) : os.homedir(), ...nativeProfile);
  const envKey = AGENT_HOME_ENV_KEYS[agentId];
  if (!envKey) return null;
  return env[envKey] || path.join(os.homedir(), '.' + agentId);
}

export function discoverDefaultAccount({ agentId, adapter, env = process.env }) {
  const multiAccount = adapter ? adapter.capabilities?.multiAccount : ['codex', 'claude', 'agy'].includes(agentId);
  const nativeLogin = NATIVE_PROFILE_DIRS.has(agentId);
  if (!multiAccount && !adapter?.quotaProvider && !nativeLogin) return null;
  const home = defaultAccountHome(agentId, env);
  if (!home || !fs.existsSync(home)) return null;
  if (agentId === 'agy') return { alias: 'default', home, authMode: DEFAULT_AGY_AUTH_MODE };
  return { alias: 'default', home, ...(nativeLogin && !multiAccount ? { readOnly: true } : {}) };
}

export function resolveEffectiveAccounts({ agentId, adapter, config = {}, accounts, env = process.env } = {}) {
  const base = accounts ?? config.agents?.[agentId]?.accounts ?? {};
  const result = { ...base };
  const defaultAccount = discoverDefaultAccount({ agentId, adapter, env });
  const defaultRegistered = defaultAccount && (agentId === 'agy'
    ? Object.values(result).some(entry => entry != null && accountAuthModeFor(agentId, entry) === DEFAULT_AGY_AUTH_MODE)
    : matchingAccountHomes(result, defaultAccount.home).length > 0);
  if (defaultAccount && !defaultRegistered) {
    let alias = defaultAccount.alias;
    for (let n = 2; Object.hasOwn(result, alias); n++) alias = `default-${n}`;
    result[alias] = { home: defaultAccount.home, ...(defaultAccount.authMode && { authMode: defaultAccount.authMode }), isDefault: true };
  }
  return enabledAccounts(result);
}

function aliasesFor(agentId, accounts, disabledAccounts, agentConfig, pool, exclude, excludeOrchestrator, env = process.env, allowExclusive = false) {
  const allAccounts = Object.keys(accounts);
  const knownAlias = alias => Object.hasOwn(accounts, alias) || Object.hasOwn(disabledAccounts, alias);
  let candidates = pool == null && !allowExclusive
    ? allAccounts.filter(alias => accounts[alias]?.exclusive !== true)
    : allAccounts;
  // Accept whitespace alongside commas because PowerShell 5.1 joins unquoted comma-separated lists with spaces.
  const splitAliases = value => String(value).trim().split(/[,\s]+/).filter(Boolean);
  if (pool != null) {
    const namedPool = Object.hasOwn(agentConfig.pools ?? {}, pool) ? agentConfig.pools[pool] : pool;
    const aliases = Array.isArray(namedPool) ? namedPool : splitAliases(namedPool);
    if (!aliases.length || aliases.some(alias => !knownAlias(alias))) {
      throw new Error('Invalid account pool. Available accounts: ' + allAccounts.join(', '));
    }
    candidates = [...new Set(aliases)].filter(alias => Object.hasOwn(accounts, alias));
  }
  if (exclude != null) {
    const aliases = Array.isArray(exclude)
      ? exclude.map(alias => String(alias).trim())
      : splitAliases(exclude);
    if (!Array.isArray(exclude) || aliases.length) {
      if (!aliases.length || aliases.some(alias => !knownAlias(alias))) {
        throw new Error('Invalid excluded account. Available accounts: ' + allAccounts.join(', '));
      }
      const excludedSet = new Set(aliases);
      candidates = candidates.filter(alias => !excludedSet.has(alias));
    }
  }
  if (excludeOrchestrator) {
    const mode = agentId === 'agy' ? detectCurrentAgyAuthMode(env) : null;
    const profileEnv = env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'];
    const identity = mode === 'file' && env[ORIGINAL_HOME_ENV] && profileEnv
      ? accountIdentityKey(agentId, { authMode: mode, home: profileEnv })
      : mode ? 'agy:' + mode : canonicalHome(defaultAccountHome(agentId, env));
    const excluded = Object.entries({ ...disabledAccounts, ...accounts })
      .filter(([alias, entry]) => alias === agentConfig.orchestratorAccount
        || accountIdentityKey(agentId, entry) === identity || entry?.orchestrator === true)
      .map(([alias]) => alias);
    if (!excluded.length) throw new Error('Could not identify the orchestrator account for ' + agentId + '.');
    candidates = candidates.filter(alias => !excluded.includes(alias));
  }
  return candidates;
}

async function loadServerUsage(options, warnings) {
  const { adapter, config, accounts, homeDir, agentId, readServerUsage, now, dryRun, refreshAfter } = options;
  const quota = adapter?.quotaProvider;
  const reader = readServerUsage ?? quota?.readServerUsageAsync;
  if (!quota || !reader) return null;
  const accountsKey = accounts
    ? JSON.stringify(Object.entries(accounts).map(([alias, entry]) => [alias, accountHomeFor(entry), accountAuthModeFor(agentId, entry)]).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  const file = path.join(homeDir, 'cache', 'quota-cache.json');
  const cached = readJsonSafe(file)?.[agentId];
  const age = timestamp(now) - cached?.time;
  const sameAccounts = cached?.accountsKey === undefined || cached.accountsKey === accountsKey;
  if (age >= 0 && age < cacheTtlMs && sameAccounts && cached.time >= refreshAfter) {
    warnings.push(...(cached.warnings ?? []));
    return cached.data;
  }

  const requestedAt = timestamp(now);
  const serverWarnings = [];
  let data = null;
  try {
    // The router owns the shared cache. The provider can perform I/O without a selection lock.
    data = await reader.call(quota, { config, accounts, homeDir, cacheFile: null, warn: warning => serverWarnings.push(warning) }) ?? null;
  } catch (error) {
    serverWarnings.push({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'server', reason: error.message });
  }
  warnings.push(...serverWarnings);

  if (!dryRun) {
    let release;
    try {
      release = await acquirePidLock(file + '.lock');
      if (release) {
        const current = readJsonSafe(file) ?? {};
        if (!(current[agentId]?.time > requestedAt)) {
          atomicWriteJsonSync(file, {
            ...current, [agentId]: { time: requestedAt, accountsKey, data, warnings: serverWarnings }
          }, { compact: true, mode: 0o600 });
        }
      }
    } catch (error) {
      warnings.push({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'cache', reason: error.message });
    } finally {
      release?.();
    }
  }
  return data;
}

async function usageSnapshot(options, aliases, accounts, warnings) {
  const quota = options.adapter?.quotaProvider;
  if (!quota) return [];
  const serverPools = await loadServerUsage(options, warnings);
  const rows = [];
  for (const alias of aliases) {
    const home = accountHomeFor(accounts[alias]);
    const request = { alias, home, account: accounts[alias], now: timestamp(options.now), warnings };
    let usage;
    try {
      usage = await quota.readAccountUsage?.({ ...request, serverPools });
    } catch (error) {
      warnings.push({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'account', account: alias, reason: error.message });
    }
    if (!usage && serverPools != null) {
      try {
        usage = await quota.readAccountUsage?.({ ...request, serverPools: null });
      } catch (error) {
        warnings.push({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'local', account: alias, reason: error.message });
      }
    }
    if (!usage) {
      warnings.push({ type: WARNING_TYPES.USAGE_FALLBACK, source: 'unknown', account: alias, reason: 'Quota data unavailable.' });
    }
    rows.push({ ...usage, account: alias, source: usage?.source ?? (usage ? 'local' : 'unknown') });
  }
  return rows;
}

function readRecent(file, now) {
  const data = readJsonSafe(file);
  if (!Array.isArray(data)) return [];
  return data.filter(pick => Number.isFinite(pick?.time) && now - pick.time >= 0
    && now - pick.time < reservationTtlMs);
}

const nonnegative = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback;
const percent = value => Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 100;
const active = task => task.status === TASK_STATUS.STARTING || task.status === TASK_STATUS.RUNNING;
const runKey = (taskId, runNumber) => taskId + ':' + runNumber;

function startedRuns(task) {
  return (task.runs ?? []).flatMap(run => {
    const current = run.run === task.runCount;
    return [...(run.startupAttempts ?? []), run].flatMap(attempt => {
      const startedAt = Object.hasOwn(attempt, 'quotaStartedAt') ? attempt.quotaStartedAt : current ? task.startedAt : null;
      const started = timeOf(startedAt);
      const account = Object.hasOwn(attempt, 'account') ? attempt.account : task.account;
      if (started === null || account == null) return [];
      return [{ taskId: task.taskId, runNumber: run.run, started,
        latestAttempt: attempt === run,
        agentId: attempt.agent ?? task.agent, account,
        model: attempt.model ?? (current && attempt === run ? task.model : null),
        cost: attempt.quotaCost5h ?? task.quotaCost5h, role: task.role }];
    });
  });
}

function quotaRefreshAfter(runs, agentId, accounts, now) {
  let latest = -Infinity;
  for (const run of runs) {
    const deadline = run.started + estimateDecayMs;
    if (deadline <= now && deadline > now - cacheTtlMs && run.agentId === agentId && Object.hasOwn(accounts, run.account)) {
      latest = Math.max(latest, deadline);
    }
  }
  return latest;
}

function quotaItem(usage, now, committed, cost, weeklyFactor, profile, requireRemainingQuota, requireObservedQuota) {
  const fiveHourResetMs = timeOf(usage.fiveHourReset);
  const weeklyResetMs = timeOf(usage.weeklyReset);
  const fiveHourRemaining = fiveHourResetMs !== null && fiveHourResetMs <= now ? 100 : percent(usage.fiveHourRemaining);
  const weeklyRemaining = weeklyResetMs !== null && weeklyResetMs <= now ? 100 : percent(usage.weeklyRemaining);
  const minFiveHourQuota = profile?.minFiveHourQuota ?? 0;
  const minWeeklyQuota = profile?.minWeeklyQuota ?? 0;
  const budget = (remaining, observed, minimum) =>
    (requireObservedQuota || minimum > 0) && (usage.source === 'unknown' || !Number.isFinite(observed))
      ? null : remaining - minimum;
  const fiveHourBudget = budget(fiveHourRemaining, usage.fiveHourRemaining, minFiveHourQuota);
  const weeklyBudget = budget(weeklyRemaining, usage.weeklyRemaining, minWeeklyQuota);
  const fiveHourNeeded = committed + cost;
  const weeklyNeeded = fiveHourNeeded * weeklyFactor;
  const availableWeekly = weeklyBudget === null ? null : Math.max(0, weeklyBudget - weeklyNeeded);
  const reportRemaining = usage.source !== 'unknown' || !hasQuotaReserve(profile);
  return {
    ...usage,
    quotaObserved: usage.source !== 'unknown' && (usage.source === 'unlimited'
      || Number.isFinite(usage.fiveHourRemaining) || Number.isFinite(usage.weeklyRemaining)),
    fiveHourRemaining: reportRemaining && fiveHourBudget !== null ? fiveHourRemaining : null,
    weeklyRemaining: reportRemaining && weeklyBudget !== null ? weeklyRemaining : null,
    fiveHourResetMs, weeklyResetMs,
    minFiveHourQuota, minWeeklyQuota, fiveHourNeeded, weeklyNeeded, availableWeekly,
    headroom: fiveHourBudget === null ? null : fiveHourBudget - committed,
    score: weeklyResetMs === null || availableWeekly === null
      ? 0 : availableWeekly / Math.max(1, (weeklyResetMs - now) / 3_600_000),
    fiveHourShort: fiveHourBudget === null || fiveHourBudget + 1e-9 < fiveHourNeeded
      || (requireRemainingQuota && fiveHourRemaining === 0),
    weeklyShort: weeklyBudget === null || weeklyBudget + 1e-9 < weeklyNeeded
      || (requireRemainingQuota && weeklyRemaining === 0)
  };
}

function quotaDiagnostic(window, remaining, needed, minimum) {
  const left = remaining === null ? 'remaining unknown' : remaining + '% remaining';
  const reserve = minimum > 0 ? ', reserve ' + minimum + '%' : '';
  return window + ' ' + left + ' (needs ' + Number(needed.toFixed(4)) + '%' + reserve + ')';
}

function exhausted(items, now = Date.now()) {
  const reset = items.flatMap(item => {
    const blocking = [];
    if (item.fiveHourShort) blocking.push(item.fiveHourResetMs);
    if (item.weeklyShort) blocking.push(item.weeklyResetMs);
    return blocking.length && blocking.every(at => Number.isFinite(at) && at > now)
      ? [{ account: item.account, at: Math.max(...blocking) }]
      : [];
  }).sort((a, b) => a.at - b.at)[0];
  const diagnostics = items.map(item => item.account + ': '
    + quotaDiagnostic('5h', item.fiveHourRemaining, item.fiveHourNeeded, item.minFiveHourQuota)
    + ', ' + quotaDiagnostic('weekly', item.weeklyRemaining, item.weeklyNeeded, item.minWeeklyQuota));
  return new Error(['No available accounts.', ...diagnostics].join('\n') + '\nEarliest reset: '
    + (reset ? reset.account + ' at ' + new Date(reset.at).toISOString() : 'unknown'));
}

async function route({
  agentId, model, adapter, accounts, pool, exclude, excludeOrchestrator, quotaCost5h,
  config = {}, homeDir = resolveHomeDir(), dryRun = false, now = Date.now, requireRemainingQuota = false,
  readServerUsage, acquireLock = acquirePidLock, taskId, runNumber, skipAccounts, reassigning = false, env = process.env,
  allowExclusive = false
}, summary = false) {
  const agentConfig = config.agents?.[agentId] ?? {};
  const disabledAccounts = Object.fromEntries(
    Object.entries({ ...agentConfig.accounts, ...accounts }).filter(([, entry]) => entry?.enabled === false)
  );
  accounts = accounts === undefined
    ? resolveEffectiveAccounts({ agentId, adapter, config, env })
    : enabledAccounts(accounts);
  const aliases = aliasesFor(agentId, accounts, disabledAccounts, agentConfig, pool, exclude, excludeOrchestrator, env, summary || allowExclusive)
    .filter(alias => !skipAccounts?.has(alias));
  const warnings = [];
  if (!aliases.length) {
    if (summary) return { agentId, accounts: [], warnings };
    throw exhausted([]);
  }

  const quota = adapter?.quotaProvider;
  const quotaGroup = !summary && agentId === 'agy' ? agyModelQuotaGroup(model) : null;
  const modelScoped = quotaGroup !== null;
  const sharesQuota = entry => !modelScoped || !entry.model || agyModelQuotaGroup(entry.model) === quotaGroup;
  const hasServerReader = quota && (readServerUsage ?? quota.readServerUsageAsync);
  const cost = nonnegative(quotaCost5h, nonnegative(agentConfig.defaultQuotaCost5h, 10));
  const taskCost = (value, role) => nonnegative(value, nonnegative(config.roles?.[role]?.quotaCost5h,
    nonnegative(agentConfig.defaultQuotaCost5h, 10)));
  const weeklyFactor = resolveWeeklyPercentPerFull5h(agentId, model, agentConfig) / 100;
  const picksFile = path.join(homeDir, 'cache', 'recent-picks.json');
  let release;
  try {
    let tasks, runs, rows, time;
    let refreshAfter = hasServerReader
      ? quotaRefreshAfter(listTasks({ homeDir }).flatMap(startedRuns), agentId, accounts, timestamp(now)) : -Infinity;
    for (;;) {
      warnings.length = 0;
      rows = await usageSnapshot({ agentId, adapter, config, accounts, homeDir, dryRun: dryRun || summary, now,
        readServerUsage, refreshAfter }, aliases, accounts, warnings);
      if (!dryRun && !summary) {
        release = await acquireLock(path.join(path.dirname(picksFile), 'recent-picks.lock'), 30_000);
        if (!release) throw new Error('Timed out reserving an account for ' + agentId + '.');
      }
      time = timestamp(now);
      tasks = listTasks({ homeDir });
      runs = tasks.flatMap(startedRuns);
      const deadline = hasServerReader ? quotaRefreshAfter(runs, agentId, accounts, time) : -Infinity;
      if (deadline <= refreshAfter) break;
      // An estimate expired during lookup or lock acquisition; refresh outside the lock.
      release?.();
      release = undefined;
      refreshAfter = deadline;
    }
    const byId = new Map(tasks.map(task => [task.taskId, task]));
    const running = tasks.filter(task => task.agent === agentId && active(task));
    const startedKeys = new Set(runs.filter(run => run.latestAttempt).map(run => runKey(run.taskId, run.runNumber)));
    const started = runs.filter(run => run.agentId === agentId && time - run.started < estimateDecayMs);
    const isCurrent = (id, run) => taskId != null && id === taskId && run === runNumber;
    const recent = readRecent(picksFile, time).filter(pick => {
      const task = byId.get(pick.taskId);
      return !task || (active(task) && task.runCount === pick.runNumber
        && (!task.account || (pick.reassigning && (task.agent !== pick.agentId || task.account !== pick.account))));
    });
    const items = aliases.map((account, index) => {
      const otherTasks = running.filter(task => task.account === account && !isCurrent(task.taskId, task.runCount));
      const pending = recent.filter(pick => pick.agentId === agentId && pick.account === account
        && !isCurrent(pick.taskId, pick.runNumber));
      const details = { account, runningTasks: otherTasks.length, pendingPicks: pending.length };
      const profile = accounts[account];
      if (!quota && !modelScoped && !hasQuotaReserve(profile)) return { ...details, source: 'round_robin' };
      const row = rows[index] ?? { source: 'unknown' };
      const usage = modelScoped ? agyQuotaForGroup(row, quotaGroup) : row;
      if (summary && quota && adapter.capabilities?.multiAccount === false) return { ...usage, ...details };
      const committed = otherTasks.filter(task => sharesQuota(task) && !startedKeys.has(runKey(task.taskId, task.runCount)))
        .reduce((sum, task) => sum + taskCost(task.quotaCost5h, task.role), 0)
        + started.filter(run => run.account === account && !isCurrent(run.taskId, run.runNumber) && sharesQuota(run)).reduce((sum, run) =>
          sum + taskCost(run.cost, run.role) * Math.min(1, 1 - (time - run.started) / estimateDecayMs), 0)
        + pending.filter(sharesQuota).reduce((sum, pick) => sum + nonnegative(pick.quotaCost5h, cost), 0);
      return { ...quotaItem(usage, time, committed, summary ? 0 : cost, weeklyFactor, profile,
        requireRemainingQuota || modelScoped, modelScoped), ...details };
    });
    if (summary) {
      await Promise.all(items.map(async item => {
        if (typeof item.identity === 'string' && item.identity.trim()) return;
        delete item.identity;
        if (typeof adapter?.readAccountIdentity !== 'function') return;
        try {
          const identity = await adapter.readAccountIdentity({ home: accountHomeFor(accounts[item.account]) });
          if (typeof identity === 'string' && identity.trim()) item.identity = identity.trim();
        } catch {}
      }));
      return { agentId, accounts: items, warnings };
    }

    const priorityOf = item => accounts[item.account]?.priority ?? DEFAULT_ACCOUNT_PRIORITY;
    const available = items.filter(item => !item.fiveHourShort && !item.weeklyShort);
    const candidates = quota
      ? available.sort((a, b) =>
        priorityOf(a) - priorityOf(b) || Number(a.source === 'unknown') - Number(b.source === 'unknown') || b.score - a.score
        || b.headroom - a.headroom || a.account.localeCompare(b.account))
      : available.sort((a, b) =>
        priorityOf(a) - priorityOf(b) || a.runningTasks + a.pendingPicks - b.runningTasks - b.pendingPicks);
    const picked = candidates[0];
    if (!picked) throw exhausted(items, time);
    // Explicitly assigned runs are already counted through their task metadata.
    const assigned = running.some(task => isCurrent(task.taskId, task.runCount) && task.account === picked.account);
    if (!dryRun && !assigned) {
      const previous = recent.findIndex(pick => isCurrent(pick.taskId, pick.runNumber));
      if (previous >= 0) recent.splice(previous, 1);
      recent.push({ agentId, model, account: picked.account, time, quotaCost5h: cost, taskId, runNumber,
        ...(reassigning ? { reassigning } : {}) });
      atomicWriteJsonSync(picksFile, recent, { compact: true, mode: 0o600 });
    }
    return {
      account: picked.account,
      accountHome: accountHomeFor(accounts[picked.account]),
      selection: { ...picked, ...(warnings.length ? { warnings } : {}) }
    };
  } finally {
    release?.();
  }
}

export function selectAccount(options) {
  return route(options);
}

export function getAgentQuotaSummary(options) {
  return route(options, true);
}
