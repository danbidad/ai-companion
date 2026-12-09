import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WARNING_TYPES } from '../contracts.mjs';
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

const AGENT_HOME_ENV_KEYS = {
  codex: 'CODEX_HOME',
  claude: 'CLAUDE_CONFIG_DIR',
  agy: 'AGY_HOME',
  opencode: 'OPENCODE_HOME',
  copilot: 'COPILOT_HOME',
  'command-code': 'COMMAND_CODE_HOME'
};

export function defaultAccountHome(agentId, env = process.env) {
  const envKey = AGENT_HOME_ENV_KEYS[agentId];
  if (!envKey) return null;
  return env[envKey] || path.join(os.homedir(), '.' + agentId);
}

export function resolveEffectiveAccounts({ agentId, adapter, config = {}, accounts, env = process.env } = {}) {
  const base = accounts ?? config.agents?.[agentId]?.accounts ?? {};
  const result = { ...base };
  const supportsAccounts = adapter ? Boolean(adapter.capabilities?.multiAccount || adapter.quotaProvider)
    : ['codex', 'claude'].includes(agentId);
  if (!supportsAccounts) return result;
  const defaultHome = defaultAccountHome(agentId, env);
  if (!defaultHome || !fs.existsSync(defaultHome)) return result;
  const target = canonicalHome(defaultHome);
  const alreadyPresent = Object.values(result).some(entry => canonicalHome(accountHomeFor(entry)) === target);
  if (!alreadyPresent) {
    let alias = 'default';
    for (let n = 2; Object.hasOwn(result, alias); n++) alias = `default-${n}`;
    result[alias] = { home: defaultHome, isDefault: true };
  }
  return result;
}

function aliasesFor(agentId, accounts, agentConfig, pool, exclude, excludeOrchestrator) {
  const allAccounts = Object.keys(accounts);
  let candidates = allAccounts;
  if (pool != null) {
    const namedPool = Object.hasOwn(agentConfig.pools ?? {}, pool) ? agentConfig.pools[pool] : pool;
    const aliases = Array.isArray(namedPool) ? namedPool : String(namedPool).split(',').map(alias => alias.trim());
    if (!aliases.length || aliases.some(alias => !Object.hasOwn(accounts, alias))) {
      throw new Error('Invalid account pool. Available accounts: ' + allAccounts.join(', '));
    }
    candidates = [...new Set(aliases)];
  }
  if (exclude != null) {
    const aliases = Array.isArray(exclude)
      ? exclude.map(alias => String(alias).trim())
      : String(exclude).split(',').map(alias => alias.trim());
    if (!Array.isArray(exclude) || aliases.length) {
      if (!aliases.length || aliases.some(alias => !Object.hasOwn(accounts, alias))) {
        throw new Error('Invalid excluded account. Available accounts: ' + allAccounts.join(', '));
      }
      const excludedSet = new Set(aliases);
      candidates = candidates.filter(alias => !excludedSet.has(alias));
    }
  }
  if (excludeOrchestrator) {
    const home = canonicalHome(defaultAccountHome(agentId));
    const excluded = Object.keys(accounts).filter(alias => alias === agentConfig.orchestratorAccount
      || canonicalHome(accountHomeFor(accounts[alias])) === home || accounts[alias]?.orchestrator === true);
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

function quotaItem(usage, now, committed, cost, weeklyFactor) {
  const fiveHourResetMs = timeOf(usage.fiveHourReset);
  const weeklyResetMs = timeOf(usage.weeklyReset);
  const fiveHourRemaining = fiveHourResetMs !== null && fiveHourResetMs <= now ? 100 : percent(usage.fiveHourRemaining);
  const weeklyRemaining = weeklyResetMs !== null && weeklyResetMs <= now ? 100 : percent(usage.weeklyRemaining);
  const fiveHourNeeded = committed + cost;
  const weeklyNeeded = fiveHourNeeded * weeklyFactor;
  const availableWeekly = Math.max(0, weeklyRemaining - committed * weeklyFactor);
  return {
    ...usage, fiveHourRemaining, weeklyRemaining, fiveHourResetMs, weeklyResetMs,
    fiveHourNeeded, weeklyNeeded, availableWeekly,
    headroom: fiveHourRemaining - committed,
    score: weeklyResetMs === null ? 0 : availableWeekly / Math.max(1, (weeklyResetMs - now) / 3_600_000),
    fiveHourShort: fiveHourRemaining + 1e-9 < fiveHourNeeded,
    weeklyShort: weeklyRemaining + 1e-9 < weeklyNeeded
  };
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
  const diagnostics = items.map(item => item.account + ': 5h ' + item.fiveHourRemaining
    + '% remaining (needs ' + item.fiveHourNeeded + '%), weekly ' + item.weeklyRemaining
    + '% remaining (needs ' + Number(item.weeklyNeeded.toFixed(4)) + '%)');
  return new Error(['No available accounts.', ...diagnostics].join('\n') + '\nEarliest reset: '
    + (reset ? reset.account + ' at ' + new Date(reset.at).toISOString() : 'unknown'));
}

async function route({
  agentId, adapter, accounts, pool, exclude, excludeOrchestrator, quotaCost5h,
  config = {}, homeDir = resolveHomeDir(), dryRun = false, now = Date.now,
  readServerUsage, acquireLock = acquirePidLock, taskId, runNumber
}, summary = false) {
  const agentConfig = config.agents?.[agentId] ?? {};
  accounts = accounts === undefined
    ? resolveEffectiveAccounts({ agentId, adapter, config })
    : accounts;
  const aliases = aliasesFor(agentId, accounts, agentConfig, pool, exclude, excludeOrchestrator);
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
      const details = { account, runningTasks: tasks.length, pendingPicks: pending.length };
      if (!quota) return { ...details, source: 'round_robin' };
      const committed = tasks.reduce((sum, task) =>
        sum + nonnegative(task.quotaCost5h, nonnegative(config.roles?.[task.role]?.quotaCost5h, cost)), 0)
        + pending.reduce((sum, pick) => sum + nonnegative(pick.quotaCost5h, cost), 0);
      return { ...quotaItem(rows[index], time, committed, summary ? 0 : cost, weeklyFactor), ...details };
    });
    if (summary) return { agentId, accounts: items, warnings };

    const candidates = quota
      ? items.filter(item => !item.fiveHourShort && !item.weeklyShort).sort((a, b) =>
        Number(a.source === 'unknown') - Number(b.source === 'unknown') || b.score - a.score
        || b.availableWeekly - a.availableWeekly || b.headroom - a.headroom || a.account.localeCompare(b.account))
      : [...items].sort((a, b) => a.runningTasks + a.pendingPicks - b.runningTasks - b.pendingPicks);
    const picked = candidates[0];
    if (!picked) throw exhausted(items, time);
    if (!dryRun) {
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
