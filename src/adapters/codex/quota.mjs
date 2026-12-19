import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { APP_NAME, APP_VERSION, WARNING_TYPES } from '../../contracts.mjs';
import { resolveHomeDir } from '../../core/config.mjs';
import { readJsonSafe, stripBom } from '../../utils/fs.mjs';
import { spawnAgentProcess } from '../common.mjs';
import { runStdioRpc } from '../stdio-rpc.mjs';

const FIVE_HOUR_MINUTES = 5 * 60;
const WEEK_MINUTES = 7 * 24 * 60;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_CONCURRENCY = 4;

const parseJson = text => JSON.parse(stripBom(text));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const diagnostic = value => String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);
const accountHome = entry => (typeof entry === 'string' ? entry : entry?.home ?? null);
const windowDuration = item => Math.trunc(Number(item?.windowDurationMins) || 0);

function explicitQuotaCommand(config) {
  let command = config?.agents?.codex?.quotaCommand ?? process.env.AI_COMPANION_CODEX_QUOTA_CMD?.trim();
  if (command == null || command === '') return null;
  if (typeof command === 'string' && command.trim().startsWith('[')) command = JSON.parse(command);
  if (Array.isArray(command) && command.every(part => typeof part === 'string') && command[0]?.trim()) {
    return [command[0], command.slice(1), false];
  }
  if (typeof command === 'string' && command.trim()) return [command, [], true];
  throw new Error('Invalid Codex quota command');
}

function runQuotaCommand(command, args, options) {
  return new Promise(resolve => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({ error, status: error ? error.code : 0, stdout, stderr });
    });
  });
}

function parseRpcWindow(window, defaultDuration) {
  const used = window?.usedPercent;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) {
    throw new Error(`Invalid Codex usedPercent value: ${String(used)}`);
  }
  const resetsAt = window.resetsAt ?? null;
  if (resetsAt !== null && (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt))) {
    throw new Error(`Invalid Codex resetsAt value: ${String(resetsAt)}`);
  }
  return {
    used_percent: used,
    remaining_percent: Number((100 - used).toFixed(4)),
    resets_at: resetsAt,
    window_minutes: windowDuration(window) || defaultDuration,
    source: 'codex-rpc'
  };
}

export function parseCodexRateLimits(response) {
  const payload = isObject(response?.result) ? response.result : response;
  if (!isObject(payload)) throw new Error('Codex quota response has no result object');
  const snapshots = payload.rateLimitsByLimitId;
  let snapshot = isObject(snapshots) && isObject(snapshots.codex) ? snapshots.codex : null;
  if (!snapshot && isObject(payload.rateLimits)) snapshot = payload.rateLimits;
  if (!snapshot) throw new Error('Codex quota response has no rateLimits');

  const candidates = [snapshot.primary, snapshot.secondary].filter(isObject);
  const fiveHour = candidates.find(item => windowDuration(item) === FIVE_HOUR_MINUTES) ?? null;
  const weekly = candidates.reduce((best, item) =>
    !best || windowDuration(item) > windowDuration(best) ? item : best, null);
  if (!fiveHour) throw new Error('Codex quota response is missing the 5-hour window');
  if (!weekly || weekly === fiveHour) throw new Error('Codex quota response is missing the weekly window');
  const weeklyDuration = windowDuration(weekly);
  if (weeklyDuration < WEEK_MINUTES - 60) {
    throw new Error(`Codex quota response has no weekly window: ${weeklyDuration}m`);
  }
  return {
    codex_5h: parseRpcWindow(fiveHour, FIVE_HOUR_MINUTES),
    codex_weekly: parseRpcWindow(weekly, WEEK_MINUTES)
  };
}

export async function fetchAccountRateLimits({
  command = 'codex', home, spawnCommand = spawnAgentProcess, timeoutMs = DEFAULT_TIMEOUT_MS, env
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Codex quota request timed out')), timeoutMs);
  timer.unref?.();
  let limits;
  try {
    const response = await runStdioRpc({ cwd: process.cwd(), signal: controller.signal }, {
      command,
      args: ['app-server', '--stdio'],
      spawnCommand,
      version: null,
      ignoreNonJsonLines: true,
      env: { ...process.env, ...(home ? { CODEX_HOME: home } : {}), ...env },
      getOutput: () => '',
      getSessionId: () => null,
      async run(rpc) {
        await rpc.request('initialize', {
          clientInfo: { name: APP_NAME, title: APP_NAME, version: APP_VERSION }
        });
        controller.signal.throwIfAborted();
        rpc.notify('initialized', {});
        const result = await rpc.request('account/rateLimits/read', null);
        limits = parseCodexRateLimits(result);
        const accountResult = await rpc.request('account/read', { refreshToken: false }).catch(() => null);
        const email = accountResult?.account?.email;
        if (typeof email === 'string' && email.trim()) limits.identity = email.trim();
        return { ok: true };
      }
    });
    if (!response?.ok && !limits) {
      throw new Error(response?.failure?.message || 'Codex app-server quota request failed');
    }
    return limits;
  } finally {
    clearTimeout(timer);
  }
}

async function readCacheEntry(cacheFile, key, ttlMs, negativeTtlMs, now) {
  let cached;
  try { cached = parseJson(await fs.promises.readFile(cacheFile, 'utf8')); }
  catch { return null; }
  const age = now() - cached?.at;
  if (cached?.key !== key || age < 0) return null;
  if (cached.ok && age < ttlMs && isObject(cached.pools)) return { hit: true, ok: true, pools: cached.pools };
  if (!cached.ok && age < negativeTtlMs && typeof cached.reason === 'string') {
    return { hit: true, ok: false, reason: cached.reason };
  }
  return null;
}

async function writeCacheEntry(cacheFile, entry) {
  const temporary = `${cacheFile}.${randomUUID()}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
    await fs.promises.writeFile(temporary, JSON.stringify(entry));
    await fs.promises.rename(temporary, cacheFile);
  } catch {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

export async function readServerUsageAsync({
  config, accounts, aliases,
  homeDir = resolveHomeDir(),
  cacheFile = path.join(homeDir, 'codex-usage-cache.json'),
  warn = () => {}, run = runQuotaCommand, fetchAccount = fetchAccountRateLimits,
  command = 'codex', spawnCommand = spawnAgentProcess,
  timeoutMs = DEFAULT_TIMEOUT_MS, concurrency = DEFAULT_CONCURRENCY,
  ttlMs = config?.agents?.codex?.quotaCacheTtlMs ?? 30_000, negativeTtlMs = 15_000, now = Date.now
} = {}) {
  let invocation;
  const useCache = cacheFile && ttlMs > 0;
  const warning = (source, message, extra) =>
    warn({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source, reason: message, ...extra });

  try {
    invocation = explicitQuotaCommand(config);
  } catch (error) {
    warning('server', diagnostic(error.message));
    return null;
  }

  if (invocation) {
    const [cmd, args, shell] = invocation;
    const key = createHash('sha256').update(JSON.stringify(invocation)).digest('hex');
    if (useCache) {
      const cached = await readCacheEntry(cacheFile, key, ttlMs, negativeTtlMs, now);
      if (cached?.hit) {
        if (cached.ok) return cached.pools;
        warning('server', cached.reason, { cached: true });
        return null;
      }
    }
    let pools = null;
    let reason;
    try {
      const result = await run(cmd, args, {
        shell, windowsHide: true, encoding: 'utf8', timeout: timeoutMs,
        killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024
      });
      if (result.error || result.status !== 0) {
        throw new Error(result.error?.message || result.stderr || `Quota command exited with ${result.status}`);
      }
      const data = parseJson(result.stdout)?.pools;
      if (!isObject(data)) throw new Error('The quota response has no valid pools object');
      pools = data;
    } catch (error) {
      reason = diagnostic(error.message ?? error);
      warning('server', reason);
    }
    if (useCache) await writeCacheEntry(cacheFile, { at: now(), key, ok: pools !== null, pools, reason });
    return pools;
  }

  const configuredAccounts = accounts ?? config?.agents?.codex?.accounts ?? {};
  const targetAliases = (aliases ?? Object.keys(configuredAccounts))
    .filter(alias => Object.hasOwn(configuredAccounts, alias))
    .sort((a, b) => a.localeCompare(b));
  if (!targetAliases.length) return {};

  const entries = targetAliases.map(alias => [alias, accountHome(configuredAccounts[alias])]);
  const key = createHash('sha256').update(JSON.stringify(['codex-rpc', command, entries])).digest('hex');
  if (useCache) {
    const cached = await readCacheEntry(cacheFile, key, ttlMs, negativeTtlMs, now);
    if (cached?.hit) {
      if (cached.ok) return cached.pools;
      warning('codex-rpc', cached.reason, { cached: true });
      return null;
    }
  }

  const pools = {};
  const errors = [];
  await mapWithConcurrency(entries, concurrency, async ([alias, home]) => {
    try {
      const limits = await fetchAccount({ command, home, spawnCommand, timeoutMs });
      pools[`codex/${alias}/codex_5h`] = limits.codex_5h;
      pools[`codex/${alias}/codex_weekly`] = limits.codex_weekly;
      if (limits.identity) pools[`codex/${alias}/identity`] = limits.identity;
    } catch (error) {
      const reason = diagnostic(error.message ?? error);
      errors.push(`${alias}: ${reason}`);
      warning('codex-rpc', reason, { account: alias });
    }
  });

  const ok = Object.keys(pools).length > 0;
  const resultPools = ok ? pools : null;
  const failureReason = ok ? undefined : errors.join('; ') || 'Codex quota lookup failed';
  if (useCache) {
    await writeCacheEntry(cacheFile, { at: now(), key, ok, pools: resultPools, reason: failureReason });
  }
  return resultPools;
}

export function latestRollouts(codexHome, limit = 5) {
  if (!codexHome || limit <= 0) return [];
  const dirs = [path.join(codexHome, 'sessions')];
  const files = [];
  while (dirs.length) {
    const dir = dirs.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(file);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        try { files.push({ file, modified: fs.statSync(file).mtimeMs }); }
        catch { /* Session was removed during enumeration. */ }
      }
    }
  }
  return files.sort((a, b) => b.modified - a.modified || b.file.localeCompare(a.file))
    .slice(0, limit).map(({ file }) => file);
}

function validWindow(window, field, { allowNullReset = false } = {}) {
  return Number.isFinite(window?.[field]) && window[field] >= 0 && window[field] <= 100
    && ((allowNullReset && window.resets_at == null) || Number.isFinite(window.resets_at));
}

function limitsFromLine(line) {
  try {
    const event = parseJson(line);
    const limits = event?.payload?.rate_limits;
    if (event?.type === 'event_msg' && event.payload?.type === 'token_count'
      && validWindow(limits?.primary, 'used_percent') && validWindow(limits?.secondary, 'used_percent')) return limits;
  } catch { /* A rollout can end with an incomplete JSON line. */ }
  return null;
}

export function lastRateLimits(file) {
  const fd = fs.openSync(file, 'r');
  try {
    let offset = fs.fstatSync(fd).size;
    let fragments = [];
    while (offset > 0) {
      const size = Math.min(offset, 64 * 1024);
      offset -= size;
      const chunk = Buffer.allocUnsafe(size);
      let length = 0;
      while (length < size) {
        const read = fs.readSync(fd, chunk, length, size - length, offset + length);
        if (!read) break;
        length += read;
      }
      let end = length;
      while (end > 0) {
        const newline = chunk.lastIndexOf(10, end - 1);
        const part = chunk.subarray(newline + 1, end);
        if (part.length) fragments.push(part);
        if (newline >= 0 || offset === 0) {
          const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse());
          const limits = limitsFromLine(line);
          if (limits) return limits;
          fragments = [];
        }
        if (newline < 0) break;
        end = newline;
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function readCodexLocalIdentity(home) {
  if (!home) return null;
  try {
    const token = readJsonSafe(path.join(home, 'auth.json'))?.tokens?.id_token;
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
    const { email } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof email === 'string' ? email.trim() || null : null;
  } catch {
    return null;
  }
}

export function readAccountUsage({ alias, home, serverPools, now = Date.now(), warnings = [] }) {
  const serverIdentity = serverPools?.[`codex/${alias}/identity`];
  const identity = (typeof serverIdentity === 'string' && serverIdentity.trim()) || readCodexLocalIdentity(home);
  function usage(source, five = null, week = null) {
    const remaining = window => !window || (Number.isFinite(window.resets_at) && window.resets_at <= now / 1000)
      ? 100 : window.remaining_percent ?? 100 - window.used_percent;
    return {
      account: alias, fiveHourRemaining: remaining(five), weeklyRemaining: remaining(week),
      fiveHourReset: five?.resets_at ?? null, weeklyReset: week?.resets_at ?? null, source,
      ...(identity ? { identity } : {})
    };
  }
  const five = serverPools?.[`codex/${alias}/codex_5h`];
  const week = serverPools?.[`codex/${alias}/codex_weekly`];
  if (validWindow(five, 'remaining_percent', { allowNullReset: true })
    && validWindow(week, 'remaining_percent', { allowNullReset: true })) {
    return usage(five.source ?? week.source ?? 'server', five, week);
  }

  const reason = serverPools ? 'Quota pools lack valid account windows' : 'Direct quota lookup unavailable';
  const files = latestRollouts(home);
  for (const file of files) {
    let limits;
    try { limits = lastRateLimits(file); }
    catch { continue; }
    if (limits) {
      warnings.push({ type: WARNING_TYPES.USAGE_FALLBACK, account: alias, source: 'rollout', reason });
      return usage('rollout', limits.primary, limits.secondary);
    }
  }
  warnings.push({
    type: WARNING_TYPES.USAGE_FALLBACK, account: alias, source: 'unknown',
    reason: `${reason}. ${files.length ? 'Rollouts lack valid usage windows' : 'No local rollouts found'}`,
    assumedFiveHourRemaining: 100, assumedWeeklyRemaining: 100
  });
  return usage('unknown');
}

export function createCodexQuotaProvider(options = {}) {
  return {
    readServerUsageAsync: (request = {}) => readServerUsageAsync({
      command: options.command ?? 'codex',
      spawnCommand: options.spawnCommand ?? spawnAgentProcess,
      ...request
    }),
    readAccountUsage,
    latestRollouts,
    lastRateLimits,
    parseCodexRateLimits,
    fetchAccountRateLimits
  };
}
