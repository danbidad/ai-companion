import fs from 'node:fs';
import path from 'node:path';
import { isEntrypoint, atomicWriteJsonSync } from './atomic-fs.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const exec = promisify(execFile);
const validPid = pid => Number.isInteger(pid) && pid > 0;
const reason = '비정상 종료로 정리됨(프로세스 없음)';

function isAlive(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

const defaultInspector = {
  isAlive,
  async commandLines(pids) {
    const lines = new Map(pids.map(pid => [pid, null]));
    const livePids = pids.filter(isAlive);
    if (!livePids.length) return lines;
    try {
      if (process.platform === 'win32') {
        const filter = livePids.map(pid => `ProcessId = ${pid}`).join(' OR ');
        const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter '${filter}' | Select-Object ProcessId,CommandLine)`;
        const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024
        });
        for (const row of JSON.parse(stdout || '[]')) {
          if (lines.has(row.ProcessId)) lines.set(row.ProcessId, row.CommandLine ?? null);
        }
      } else {
        const { stdout } = await exec('ps', ['-o', 'pid=,args=', '-p', livePids.join(',')], {
          encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024
        });
        for (const line of stdout.split('\n')) {
          const match = line.match(/^\s*(\d+)\s+(.*)$/);
          if (match && lines.has(Number(match[1]))) lines.set(Number(match[1]), match[2]);
        }
      }
    } catch { /* Unavailable command lines must never cause a close. */ }
    return lines;
  }
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  // A missing or corrupt file must not abort the whole census.
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}

// Compatible with the plugin's acquirePidLockAsync: wx, PID ownership,
// 25ms retries, 60s expiry, and rename/link protection when stealing locks.
export async function acquirePidLock(lockPath, timeoutMs = 5000) {
  const holderAlive = pid => {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  };
  const deadline = Date.now() + timeoutMs;
  let retryDelay = 5;
  while (true) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      return () => {
        try {
          if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath);
        } catch { /* Already removed or replaced. */ }
      };
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    let busy = false;
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const expired = Date.now() - fs.statSync(lockPath).mtimeMs > 60000;
      busy = holderAlive(Number.parseInt(raw.trim(), 10)) && !expired;
      if (!busy) {
        const stolen = `${lockPath}.stale-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        fs.renameSync(lockPath, stolen);
        try {
          const stolenRaw = fs.readFileSync(stolen, 'utf8');
          if (stolenRaw !== raw && holderAlive(Number.parseInt(stolenRaw.trim(), 10))) {
            try { fs.linkSync(stolen, lockPath); } catch { /* A successor owns the path. */ }
          }
        } finally {
          try { fs.unlinkSync(stolen); } catch { /* Best effort, as in the plugin. */ }
        }
      }
    } catch { /* Transient read/rename failure: retry within the deadline. */ }
    if (Date.now() >= deadline) return null;
    await delay(busy ? 25 : retryDelay);
    if (!busy) retryDelay = Math.min(25, retryDelay * 2);
  }
}

function acquireStateLock(lockPath) {
  const configured = Number.parseInt(process.env.CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS ?? '', 10);
  return acquirePidLock(lockPath, configured > 0 ? configured : 5000);
}

function commandInfo(line) {
  // Preserve backslashes in Windows paths while accepting quoted argument values.
  const tokens = (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [])
    .map(token => token.replace(/["']/g, ''));
  const script = tokens.findIndex(token => token.includes('codex-companion.mjs'));
  if (script < 0 || !tokens.slice(script + 1).includes('task')) return null;
  const args = tokens.slice(script + 1);
  const index = args.findIndex(token => token === '--model' || token.startsWith('--model='));
  const value = index < 0 ? null : args[index].startsWith('--model=')
    ? args[index].slice(8) : args[index + 1];
  return { model: value && !value.startsWith('--') ? value : null };
}

async function closeJob(candidate, timestamp, result) {
  const { job, dir, jobFile } = candidate;
  let release;
  try { release = await acquireStateLock(path.join(dir, 'state.lock')); }
  catch (error) {
    result.skipped.push({ jobId: job.id, reason: `state_lock_failed: ${error.message}` });
    return;
  }
  if (!release) {
    result.skipped.push({ jobId: job.id, reason: 'state_lock_timeout' });
    return;
  }
  try {
    const stateFile = path.join(dir, 'state.json');
    const state = readJson(stateFile);
    const indexed = state?.jobs?.find(item => item.id === job.id);
    const stored = readJson(jobFile);
    const current = stored ?? indexed;
    if (current?.status !== 'running') return;
    const patch = { status: 'failed', phase: 'failed', pid: null,
      completedAt: timestamp, errorMessage: reason };
    // Never resurrect an index entry removed by the plugin while waiting.
    if (!indexed) {
      result.skipped.push({ jobId: job.id, reason: 'index_entry_missing' });
      return;
    }
    fs.mkdirSync(path.dirname(jobFile), { recursive: true });
    atomicWriteJsonSync(jobFile, { ...current, ...patch });
    Object.assign(indexed, patch);
    atomicWriteJsonSync(stateFile, state);
    result.closed.push({ jobId: job.id, taskId: job.threadId ?? job.targetThreadId ?? null,
      workspaceRoot: job.workspaceRoot ?? null, pid: job.pid ?? null, reason });
  } finally { release(); }
}

function collectCandidates(dataDir) {
  const groups = new Map();
  const pids = new Set();
  const root = path.join(dataDir, 'state');
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return { groups, pids }; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const stateFile = path.join(dir, 'state.json');
    const state = readJson(stateFile);
    for (const indexed of state?.jobs ?? []) {
      if (indexed.status !== 'running') continue;
      const jobFile = path.join(dir, 'jobs', `${path.basename(indexed.id)}.json`);
      const stored = readJson(jobFile);
      const job = { ...indexed, ...stored, id: indexed.id };
      if (job.status !== 'running') continue;
      const startedAt = job.startedAt ?? job.createdAt;
      const taskId = job.threadId ?? job.targetThreadId ?? null;
      const key = taskId === null ? Symbol(job.id) : taskId;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ job, dir, jobFile, startedAt });
      if (validPid(job.pid)) pids.add(job.pid);
    }
  }
  return { groups, pids };
}
async function evaluateCandidates(groups, lines, { timestamp, close, inspector, nullPidGraceMs }) {
  const result = { count: 0, tasks: [], closed: [], skipped: [] };
  for (const candidates of groups.values()) {
    candidates.sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
    for (const candidate of candidates) {
      const { job, startedAt } = candidate;
      if (!validPid(job.pid) && nullPidGraceMs > 0 && startedAt && Number.isFinite(new Date(startedAt).getTime()) && timestamp.getTime() - new Date(startedAt).getTime() < nullPidGraceMs) {
        result.skipped.push({ jobId: job.id, reason: 'pid_pending_grace' });
        continue;
      }
      if (validPid(job.pid) && await inspector.isAlive(job.pid)) {
        const line = lines.get(job.pid);
        const info = line == null ? { model: null } : commandInfo(line);
        if (info) {
          if (line == null) result.skipped.push({ jobId: job.id, reason: 'command_line_unavailable' });
          result.tasks.push({ taskId: job.threadId ?? job.targetThreadId ?? null,
            jobId: job.id, workspaceRoot: job.workspaceRoot ?? null, pid: job.pid,
            model: info.model, startedAt: startedAt ?? null, ...(job.tier ? { tier: job.tier } : {}) });
          break;
        }
      }
      if (close) await closeJob(candidate, timestamp.toISOString(), result);
    }
  }
  result.count = result.tasks.length;
  return result;
}

export async function scanMultipleRunningTasks(entries, { now = () => new Date(), close = false, inspector = defaultInspector, nullPidGraceMs = 60_000 } = {}) {
  const timestamp = now();
  const collected = entries.map(entry => ({ ...entry, ...collectCandidates(entry.dataDir) }));
  const pids = new Set(collected.flatMap(entry => [...entry.pids]));
  let lines;
  try { lines = pids.size ? await inspector.commandLines([...pids]) : new Map(); } catch { lines = new Map(); }
  const results = new Map();
  for (const entry of collected) results.set(entry.key, await evaluateCandidates(entry.groups, lines, { timestamp, close, inspector, nullPidGraceMs }));
  return results;
}
export async function scanRunningTasks({ dataDir, now = () => new Date(), close = true, inspector = defaultInspector, nullPidGraceMs = 60_000 }) {
  return (await scanMultipleRunningTasks([{ key: 'single', dataDir }], { now, close, inspector, nullPidGraceMs })).get('single');
}

if (isEntrypoint(import.meta.url)) {
  const [dataDir, ...flags] = process.argv.slice(2);
  if (!dataDir || flags.some(flag => flag !== '--close')) {
    console.error('Usage: node scripts/running-tasks.mjs <dataDir> [--close]');
    process.exitCode = 1;
  } else {
    try { console.log(JSON.stringify(await scanRunningTasks({ dataDir, close: flags.includes('--close') }), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
