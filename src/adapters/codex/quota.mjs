import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { WARNING_TYPES } from '../../contracts.mjs';
import { stripBom } from '../../utils/fs.mjs';

const parseJson = text => JSON.parse(stripBom(text));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const diagnostic = value => String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);

function quotaInvocation(config) {
  let command = config?.agents?.codex?.quotaCommand ?? process.env.AI_COMPANION_CODEX_QUOTA_CMD?.trim();
  if (typeof command === 'string' && command.trim().startsWith('[')) command = JSON.parse(command);
  if (Array.isArray(command) && command.every(part => typeof part === 'string') && command[0]?.trim()) {
    return [command[0], command.slice(1), false];
  }
  if (typeof command === 'string' && command.trim()) return [command, [], true];
  if (command != null && command !== '') throw new Error('Invalid Codex quota command');
  return ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'main2',
    'cd ~ && python3 manage_ai_account.py status --provider codex --json'], false];
}

function runQuotaCommand(command, args, options) {
  return new Promise(resolve => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({ error, status: error ? error.code : 0, stdout, stderr });
    });
  });
}

export async function readServerUsageAsync({
  config, homeDir = process.env.AI_COMPANION_HOME || path.join(os.homedir(), '.ai-companion'),
  cacheFile = path.join(homeDir, 'codex-usage-cache.json'), warn = () => {}, run = runQuotaCommand,
  ttlMs = config?.agents?.codex?.quotaCacheTtlMs ?? 30_000, negativeTtlMs = 15_000, now = Date.now
} = {}) {
  let invocation;
  let reason;
  let pools = null;
  const useCache = cacheFile && ttlMs > 0;
  const warning = (message, extra) => warn({ type: WARNING_TYPES.USAGE_LOOKUP_FAILED, source: 'server', reason: message, ...extra });
  try {
    invocation = quotaInvocation(config);
  } catch (error) {
    warning(diagnostic(error.message));
    return null;
  }
  const [command, args, shell] = invocation;
  const key = createHash('sha256').update(JSON.stringify(invocation)).digest('hex');
  if (useCache) {
    let cached;
    try { cached = parseJson(await fs.promises.readFile(cacheFile, 'utf8')); }
    catch { /* A missing or invalid cache is refreshed below. */ }
    const age = now() - cached?.at;
    if (cached?.key === key && age >= 0) {
      if (cached.ok && age < ttlMs && isObject(cached.pools)) return cached.pools;
      if (!cached.ok && age < negativeTtlMs && typeof cached.reason === 'string') {
        warning(cached.reason, { cached: true });
        return null;
      }
    }
  }
  try {
    const result = await run(command, args, {
      shell, windowsHide: true, encoding: 'utf8', timeout: 20_000,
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
    warning(reason);
  }
  if (useCache) {
    const temporary = `${cacheFile}.${randomUUID()}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.promises.writeFile(temporary, JSON.stringify({ at: now(), key, ok: pools !== null, pools, reason }));
      await fs.promises.rename(temporary, cacheFile);
    } catch {
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }
  }
  return pools;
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

function validWindow(window, field) {
  return Number.isFinite(window?.[field]) && window[field] >= 0 && window[field] <= 100
    && Number.isFinite(window.resets_at);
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

export function readAccountUsage({ alias, home, serverPools, now = Date.now(), warnings = [] }) {
  function usage(source, five = null, week = null) {
    const remaining = window => !window || window.resets_at <= now / 1000
      ? 100 : window.remaining_percent ?? 100 - window.used_percent;
    return {
      account: alias, fiveHourRemaining: remaining(five), weeklyRemaining: remaining(week),
      fiveHourReset: five?.resets_at ?? null, weeklyReset: week?.resets_at ?? null, source
    };
  }
  const five = serverPools?.[`codex/${alias}/codex_5h`];
  const week = serverPools?.[`codex/${alias}/codex_weekly`];
  if (validWindow(five, 'remaining_percent') && validWindow(week, 'remaining_percent')) return usage('server', five, week);

  const reason = serverPools ? 'Server pools lack valid account windows' : 'Server usage unavailable';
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

export function createCodexQuotaProvider() {
  return { readServerUsageAsync, readAccountUsage, latestRollouts, lastRateLimits };
}
