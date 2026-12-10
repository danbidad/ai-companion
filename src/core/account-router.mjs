import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ACCOUNT_PRIORITY, WARNING_TYPES } from '../contracts.mjs';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs.mjs';
import { acquirePidLock } from '../utils/lock.mjs';
import { resolveHomeDir } from './config.mjs';
import { listTasks } from './store.mjs';

const cacheTtlMs = 30_000;
const reservationTtlMs = 60_000;
const timestamp = now => typeof now === 'function' ? Number(now()) : Number(now);
const timeOf = value => {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value * (value < 1e11 ? 1000 : 1) : null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export function accountHomeFor(account) {
  return typeof account === 'string' ? account : account?.home ?? null;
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
  if (nativeProfile) return path.join(os.homedir(), ...nativeProfile);
  const envKey = AGENT_HOME_ENV_KEYS[agentId];
  if (!envKey) return null;
  return env[envKey] || path.join(os.homedir(), '.' + agentId);
}

export function discoverDefaultAccount({ agentId, adapter, env = process.env }) {
  const multiAccount = adapter ? adapter.capabilities?.multiAccount : ['codex', 'claude'].includes(agentId);
  const nativeLogin = NATIVE_PROFILE_DIRS.has(agentId);
  if (!multiAccount && !adapter?.quotaProvider && !nativeLogin) return null;
  const home = defaultAccountHome(agentId, env);
  if (!home || !fs.existsSync(home)) return null;
  return { alias: 'default', home, ...(nativeLogin && !multiAccount ? { readOnly: true } : {}) };
}

export function resolveEffectiveAccounts({ agentId, adapter, config = {}, accounts, env = process.env } = {}) {
  const base = accounts ?? config.agents?.[agentId]?.accounts ?? {};
  const result = { ...base };
  const defaultAccount = discoverDefaultAccount({ agentId, adapter, env });
  if (defaultAccount && !matchingAccountHomes(result, defaultAccount.home).length) {
    let alias = defaultAccount.alias;
    for (let n = 2; Object.hasOwn(result, alias); n++) alias = `default-${n}`;
    result[alias] = { home: defaultAccount.home, isDefault: true };
  }
  return enabledAccounts(result);
}

function aliasesFor(agentId, accounts, disabledAccounts, agentConfig, pool, exclude, excludeOrchestrator) {
  const allAccounts = Object.keys(accounts);
  const knownAlias = alias => Object.hasOwn(accounts, alias) || Object.hasOwn(disabledAccounts, alias);
  let candidates = allAccounts;
  if (pool != null) {
    const namedPool = Object.hasOwn(agentConfig.pools ?? {}, pool) ? agentConfig.pools[pool] : pool;
    const aliases = Array.isArray(namedPool) ? namedPool : String(namedPool).split(',').map(alias => alias.trim());
    if (!aliases.length || aliases.some(alias => !knownAlias(alias))) {
      throw new Error('Invalid account pool. Available accounts: ' + allAccounts.join(', '));
    }
    candidates = [...new Set(aliases)].filter(alias => Object.hasOwn(accounts, alias));
  }
  if (exclude != null) {
    const aliases = Array.isArray(exclude)
      ? exclude.map(alias => String(alias).trim())
      : String(exclude).split(',').map(alias => alias.trim());
    if (!Array.isArray(exclude) || aliases.length) {
      if (!aliases.length || aliases.some(alias => !knownAlias(alias))) {
        throw new Error('Invalid excluded account. Available accounts: ' + allAccounts.join(', '));
      }
      const excludedSet = new Set(aliases);
      candidates = candidates.filter(alias => !excludedSet.has(alias));
    }
  }
  if (excludeOrchestrator) {
    const home = canonicalHome(defaultAccountHome(agentId));
    const excluded = Object.entries({ ...disabledAccounts, ...accounts })
      .filter(([alias, entry]) => alias === agentConfig.orchestratorAccount
        || canonicalHome(accountHomeFor(entry)) === home || entry?.orchestrator === true)
      .map(([alias]) => alias);
    if (!excluded.length) throw new Error('Could not identify the orchestrator account for ' + agentId + '.');
    candidates = candidates.filter(alias => !excluded.includes(alias));
  }
  return candidates;
}

async function loadServerUsage(options, warnings) {
  const { adapter, config, accounts, homeDir, agentId, readServerUsage, now, dryRun } = options;
  const quota = adapter?.quotaProvider;
  const reader = readServerUsage ?? quota?.readServerUsageAsync;
  if (!quota || !reader) return null;
  const accountsKey = accounts
    ? JSON.stringify(Object.entries(accounts).map(([alias, entry]) => [alias, accountHomeFor(entry)]).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  const file = path.join(homeDir, 'cache', 'quota-cache.json');
  const cached = readJsonSafe(file)?.[agentId];
  const age = timestamp(now) - cached?.time;
  const sameAccounts = cached?.accountsKey === undefined || cached.accountsKey === accountsKey;
  if (age >= 0 && age < cacheTtlMs && sameAccounts) {
    warnings.push(...(cached.warnings ?? []));
    return cached.data;
  }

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
        atomicWriteJsonSync(file, {
          ...current, [agentId]: { time: timestamp(now), accountsKey, data, warnings: serverWarnings }
        }, { compact: true, mode: 0o600 });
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
    let usage;
    try {
      usage = await quota.readAccountUsage?.({ alias, home, serverPools, now: timestamp(options.now), warnings });
    } catch (error) {
      warnings.push({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'account', account: alias, reason: error.message });
    }
    if (!usage && serverPools != null) {
      try {
        usage = await quota.readAccountUsage?.({ alias, home, serverPools: null, now: timestamp(options.now), warnings });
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

function pendingFor(picks, tasks) {
  const available = [...tasks].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return [...picks].sort((a, b) => Number(!a.taskId) - Number(!b.taskId) || a.time - b.time)
    .filter(pick => {
      const index = available.findIndex(task => pick.taskId
        ? task.taskId === pick.taskId && task.runCount === pick.runNumber
        : Date.parse(task.startedAt) >= pick.time - 5000);
      if (index < 0) return true;
      available.splice(index, 1);
      return false;
    });
}

const nonnegative = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback;
const percent = value => Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 100;

function quotaItem(usage, now, committed, cost, weeklyFactor, profile) {
  const fiveHourResetMs = timeOf(usage.fiveHourReset);
  const weeklyResetMs = timeOf(usage.weeklyReset);
  const fiveHourRemaining = fiveHourResetMs !== null && fiveHourResetMs <= now ? 100 : percent(usage.fiveHourRemaining);
  const weeklyRemaining = weeklyResetMs !== null && weeklyResetMs <= now ? 100 : percent(usage.weeklyRemaining);
  const minFiveHourQuota = profile?.minFiveHourQuota ?? 0;
  const minWeeklyQuota = profile?.minWeeklyQuota ?? 0;
  const budget = (remaining, observed, minimum) =>
    minimum > 0 && (usage.source === 'unknown' || !Number.isFinite(observed)) ? null : remaining - minimum;
  const fiveHourBudget = budget(fiveHourRemaining, usage.fiveHourRemaining, minFiveHourQuota);
  const weeklyBudget = budget(weeklyRemaining, usage.weeklyRemaining, minWeeklyQuota);
  const fiveHourNeeded = committed + cost;
  const weeklyNeeded = fiveHourNeeded * weeklyFactor;
  const availableWeekly = weeklyBudget === null ? null : Math.max(0, weeklyBudget - committed * weeklyFactor);
  const reportRemaining = usage.source !== 'unknown' || !hasQuotaReserve(profile);
  return {
    ...usage,
    fiveHourRemaining: reportRemaining && fiveHourBudget !== null ? fiveHourRemaining : null,
    weeklyRemaining: reportRemaining && weeklyBudget !== null ? weeklyRemaining : null,
    fiveHourResetMs, weeklyResetMs,
    minFiveHourQuota, minWeeklyQuota, fiveHourNeeded, weeklyNeeded, availableWeekly,
    headroom: fiveHourBudget === null ? null : fiveHourBudget - committed,
    score: weeklyResetMs === null || availableWeekly === null
      ? 0 : availableWeekly / Math.max(1, (weeklyResetMs - now) / 3_600_000),
    fiveHourShort: fiveHourBudget === null || fiveHourBudget + 1e-9 < fiveHourNeeded,
    weeklyShort: weeklyBudget === null || weeklyBudget + 1e-9 < weeklyNeeded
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
  agentId, adapter, accounts, pool, exclude, excludeOrchestrator, quotaCost5h,
  config = {}, homeDir = resolveHomeDir(), dryRun = false, now = Date.now,
  readServerUsage, acquireLock = acquirePidLock, taskId, runNumber
}, summary = false) {
  const agentConfig = config.agents?.[agentId] ?? {};
  const disabledAccounts = Object.fromEntries(
    Object.entries({ ...agentConfig.accounts, ...accounts }).filter(([, entry]) => entry?.enabled === false)
  );
  accounts = accounts === undefined
    ? resolveEffectiveAccounts({ agentId, adapter, config })
    : enabledAccounts(accounts);
  const aliases = aliasesFor(agentId, accounts, disabledAccounts, agentConfig, pool, exclude, excludeOrchestrator);
  const warnings = [];
  if (!aliases.length) {
    if (summary) return { agentId, accounts: [], warnings };
    throw exhausted([]);
  }

  const quota = adapter?.quotaProvider;
  const rows = await usageSnapshot({ agentId, adapter, config, accounts, homeDir, dryRun: dryRun || summary, now, readServerUsage },
    aliases, accounts, warnings);
  const cost = nonnegative(quotaCost5h, nonnegative(agentConfig.defaultQuotaCost5h, 10));
  const weeklyFactor = nonnegative(agentConfig.weeklyPercentPerFull5h, 15) / 100;
  const picksFile = path.join(homeDir, 'cache', 'recent-picks.json');
  let release;
  if (!dryRun && !summary) {
    release = await acquireLock(path.join(path.dirname(picksFile), 'recent-picks.lock'), 30_000);
    if (!release) throw new Error('Timed out reserving an account for ' + agentId + '.');
  }
  try {
    const time = timestamp(now);
    const recent = readRecent(picksFile, time);
    const running = listTasks({ homeDir, runningOnly: true, agent: agentId });
    const items = aliases.map((account, index) => {
      const tasks = running.filter(task => task.account === account);
      const pending = pendingFor(recent.filter(pick => pick.agentId === agentId && pick.account === account), tasks);
      const otherTasks = tasks.filter(task => task.taskId !== taskId || task.runCount !== runNumber);
      const details = { account, runningTasks: otherTasks.length, pendingPicks: pending.length };
      const profile = accounts[account];
      if (!quota && !hasQuotaReserve(profile)) return { ...details, source: 'round_robin' };
      const usage = rows[index] ?? { source: 'unknown' };
      if (summary && quota && adapter.capabilities?.multiAccount === false) return { ...usage, ...details };
      const committed = otherTasks.reduce((sum, task) =>
        sum + nonnegative(task.quotaCost5h, nonnegative(config.roles?.[task.role]?.quotaCost5h, cost)), 0)
        + pending.reduce((sum, pick) => sum + nonnegative(pick.quotaCost5h, cost), 0);
      return { ...quotaItem(usage, time, committed, summary ? 0 : cost, weeklyFactor, profile), ...details };
    });
    if (summary) return { agentId, accounts: items, warnings };

    const priorityOf = item => accounts[item.account]?.priority ?? DEFAULT_ACCOUNT_PRIORITY;
    const available = items.filter(item => !item.fiveHourShort && !item.weeklyShort);
    const candidates = quota
      ? available.sort((a, b) =>
        priorityOf(a) - priorityOf(b) || Number(a.source === 'unknown') - Number(b.source === 'unknown') || b.score - a.score
        || b.availableWeekly - a.availableWeekly || b.headroom - a.headroom || a.account.localeCompare(b.account))
      : available.sort((a, b) =>
        priorityOf(a) - priorityOf(b) || a.runningTasks + a.pendingPicks - b.runningTasks - b.pendingPicks);
    const picked = candidates[0];
    if (!picked) throw exhausted(items, time);
    // Explicitly assigned runs are already counted through their task metadata.
    const assigned = running.some(task =>
      task.taskId === taskId && task.runCount === runNumber && task.account === picked.account);
    if (!dryRun && !assigned) {
      recent.push({ agentId, account: picked.account, time, quotaCost5h: cost, taskId, runNumber });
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
