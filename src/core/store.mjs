import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { EVENT_TYPES, TASK_STATUS, makeEvent, parseProgressMarker, summarizeToolEvent } from '../contracts.mjs';
import { atomicWriteJsonSync, atomicWriteTextSync, ensureDirSync, readJsonSafe, unlinkIfPresent } from '../utils/fs.mjs';
import { acquirePidLockSync } from '../utils/lock.mjs';
import { getProcessCreationTime, isProcessAlive, isSameProcessAlive, matchesCreationTime } from '../utils/process.mjs';
import { resolveHomeDir } from './config.mjs';
import { ensureSession, resolveResultDocPath } from './sessions.mjs';

const startingGraceMs = 60_000;
const active = meta => meta.status === TASK_STATUS.RUNNING || meta.status === TASK_STATUS.STARTING;

export const tasksRoot = homeDir => path.join(homeDir, 'tasks');
export function taskDir(homeDir, taskId) {
  if (typeof taskId !== 'string' || !/^[a-z0-9_-]+$/i.test(taskId)) throw new Error('Invalid task ID: ' + taskId);
  return path.join(tasksRoot(homeDir), taskId);
}
export const taskMetaPath = (homeDir, taskId) => path.join(taskDir(homeDir, taskId), 'meta.json');
export const taskEventsPath = (homeDir, taskId) => path.join(taskDir(homeDir, taskId), 'events.jsonl');
export const taskResultPath = (homeDir, taskId) => path.join(taskDir(homeDir, taskId), 'result.json');
export const taskRawLogPath = (homeDir, taskId) => path.join(taskDir(homeDir, taskId), 'raw.log');
export function taskWatchCursorPath(homeDir, taskId, watcherKey = 'default') {
  const key = String(watcherKey);
  const name = /^[a-z0-9_-]+$/.test(key) && key.length <= 80
    ? key : 'hash.' + createHash('sha256').update(key).digest('hex');
  return path.join(taskDir(homeDir, taskId), 'watch-cursor-' + name + '.json');
}
export const indexPath = homeDir => path.join(homeDir, 'index.json');
const dirtyPath = homeDir => indexPath(homeDir) + '.dirty';

let lastStamp;
let suffix;
export function generateTaskId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  suffix = stamp === lastStamp ? (suffix + 1) % 0x1000000 : randomBytes(3).readUIntBE(0, 3);
  lastStamp = stamp;
  return 'tsk_' + stamp + '_' + suffix.toString(16).padStart(6, '0');
}

function withStoreLock(homeDir, action) {
  const release = acquirePidLockSync(indexPath(homeDir) + '.lock');
  if (!release) throw new Error('Timed out acquiring task store lock in ' + homeDir);
  try {
    return action();
  } finally {
    release();
  }
}

function readIndex(homeDir) {
  if (fs.existsSync(dirtyPath(homeDir))) return null;
  const entries = readJsonSafe(indexPath(homeDir));
  // Check the marker again to avoid returning an old index during a commit.
  return Array.isArray(entries) && entries.every(entry => entry?.taskId && entry.createdAt)
    && !fs.existsSync(dirtyPath(homeDir)) ? entries : null;
}

function scanTasks(homeDir) {
  try {
    return fs.readdirSync(tasksRoot(homeDir), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[a-z0-9_-]+$/i.test(entry.name))
      .map(entry => readTask(entry.name, { homeDir }))
      .filter(Boolean);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function commitMeta(homeDir, meta) {
  const tasks = readIndex(homeDir) ?? scanTasks(homeDir);
  const index = tasks.filter(entry => entry.taskId !== meta.taskId);
  index.push(meta);
  // Each rename is atomic. The marker makes an interrupted two-file update recoverable.
  atomicWriteTextSync(dirtyPath(homeDir), '');
  atomicWriteJsonSync(taskMetaPath(homeDir, meta.taskId), meta);
  atomicWriteJsonSync(indexPath(homeDir), index, { compact: true });
  unlinkIfPresent(dirtyPath(homeDir));
  return meta;
}

function promptName(runNumber) {
  if (!Number.isSafeInteger(runNumber) || runNumber <= 0) throw new Error('Invalid run number: ' + runNumber);
  return 'prompt-' + String(runNumber).padStart(2, '0') + '.md';
}

export function createTask(metaInput, promptText, { homeDir = resolveHomeDir() } = {}) {
  return withStoreLock(homeDir, () => {
    ensureDirSync(tasksRoot(homeDir));
    let taskId;
    for (;;) {
      taskId = generateTaskId();
      try {
        fs.mkdirSync(taskDir(homeDir, taskId));
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }

    const now = new Date().toISOString();
    const sessionInfo = metaInput?.session
      ? ensureSession(metaInput.session, { cwd: metaInput?.cwd ?? process.cwd(), homeDir })
      : null;
    const resultDoc = sessionInfo
      ? (metaInput?.resultDoc ?? resolveResultDocPath({
          sessionId: sessionInfo.sessionId, docName: metaInput?.doc ?? null,
          role: metaInput?.role ?? null, taskId, runNumber: 1, homeDir
        }))
      : null;
    const meta = {
      status: TASK_STATUS.STARTING, agent: 'codex', role: null, account: null,
      accountHome: null, model: null, effort: null, sandbox: 'read-only', cwd: process.cwd(),
      owner: null, noProtocol: false, noDelegation: false, agentSessionId: null,
      session: null, sessionDir: null, doc: null, docOnly: false, resultDoc: null, keepAlive: null,
      pid: null, pidCreatedAt: null, phase: TASK_STATUS.STARTING, lastMessage: null,
      progress: null, warningCount: 0, lastWarning: null, startedAt: null, completedAt: null,
      exitCode: null, errorMessage: null, selection: null,
      ...metaInput,
      ...(sessionInfo ? { session: sessionInfo.sessionId, sessionDir: sessionInfo.dir, resultDoc } : {}),
      taskId, createdAt: now, updatedAt: now, runCount: 1,
      runs: [{ run: 1, promptFile: promptName(1), resultDoc, startedAt: metaInput?.startedAt ?? now,
        quotaStartedAt: metaInput?.startedAt ?? null,
        completedAt: metaInput?.completedAt ?? null, status: metaInput?.status ?? TASK_STATUS.STARTING,
        exitCode: metaInput?.exitCode ?? null }]
    };
    addRunPrompt(taskId, 1, promptText, { homeDir });
    fs.writeFileSync(taskEventsPath(homeDir, taskId), '', { flag: 'wx' });
    return commitMeta(homeDir, meta);
  });
}

export function readTask(taskId, { homeDir = resolveHomeDir() } = {}) {
  return readJsonSafe(taskMetaPath(homeDir, taskId));
}

export function updateTaskMeta(taskId, patchOrFn, { homeDir = resolveHomeDir() } = {}) {
  return withStoreLock(homeDir, () => {
    const current = readTask(taskId, { homeDir });
    if (!current) throw new Error('Task not found: ' + taskId);
    const patch = typeof patchOrFn === 'function' ? patchOrFn(current) : patchOrFn;
    if (patch == null || patch === current) return current;
    return commitMeta(homeDir, {
      ...current, ...patch, taskId, createdAt: current.createdAt, updatedAt: new Date().toISOString()
    });
  });
}

const GENERIC_ACTIVITY_LABELS = new Set(['Agent message', 'Thinking', 'agentMessage', 'userMessage']);

function eventPatch(event, meta) {
  switch (event.type) {
    case EVENT_TYPES.SESSION_BOUND:
      return event.sessionId ? { agentSessionId: event.sessionId } : null;
    case EVENT_TYPES.PROGRESS_REPORT:
      return {
        lastMessage: event.text ?? meta.lastMessage,
        progress: event.progress ?? parseProgressMarker(event.text) ?? meta.progress
      };
    case EVENT_TYPES.TOOL_START:
      return {
        phase: event.phase ?? 'running',
        // Card label: tool name (plus subagent title/model when present), never a bare call ID.
        lastMessage: summarizeToolEvent(event, { includeDetail: false }) || meta.lastMessage || event.toolCallId || null
      };
    case EVENT_TYPES.ACTIVITY: {
      const label = event.label ?? event.message;
      const keepExisting = meta.lastMessage && GENERIC_ACTIVITY_LABELS.has(label);
      return {
        phase: event.phase ?? meta.phase,
        lastMessage: keepExisting ? meta.lastMessage : (label ?? meta.lastMessage)
      };
    }
    case EVENT_TYPES.WARNING:
      return {
        warningCount: (meta.warningCount ?? 0) + 1,
        lastWarning: event.message ?? event.warningType ?? EVENT_TYPES.WARNING
      };
    default:
      return null;
  }
}

export function appendEvent(taskId, event, { homeDir = resolveHomeDir(), syncMeta = true } = {}) {
  const append = run => {
    const normalized = makeEvent(event.type, taskId, { ...event, taskId }, run);
    fs.appendFileSync(taskEventsPath(homeDir, taskId), JSON.stringify(normalized) + '\n', 'utf8');
    return normalized;
  };
  if (!syncMeta) return append(event.run ?? readTask(taskId, { homeDir })?.runCount ?? 1);

  let normalized;
  updateTaskMeta(taskId, meta => {
    normalized = append(meta.runCount);
    return normalized.run === meta.runCount ? eventPatch(normalized, meta) : null;
  }, { homeDir });
  return normalized;
}

export function readEvents(taskId, { homeDir = resolveHomeDir(), fromOffset = 0, limit = Infinity } = {}) {
  if (!Number.isSafeInteger(fromOffset) || fromOffset < 0) throw new Error('Invalid event byte offset: ' + fromOffset);
  const events = [];
  let nextOffset = fromOffset;
  if (limit <= 0) return { events, nextOffset };

  let fd;
  try {
    fd = fs.openSync(taskEventsPath(homeDir, taskId), 'r');
    const end = fs.fstatSync(fd).size;
    let position = fromOffset;
    let pieces = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (position < end) {
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
      if (!length) break;
      let start = 0;
      const chunk = buffer.subarray(0, length);
      for (;;) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline === -1) break;
        pieces.push(chunk.subarray(start, newline));
        const line = Buffer.concat(pieces).toString('utf8').trim();
        pieces = [];
        start = newline + 1;
        nextOffset = position + start;
        if (line) {
          try {
            const event = JSON.parse(line);
            if (event && typeof event.type === 'string') events.push(event);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        if (events.length >= limit) return { events, nextOffset };
      }
      if (start < length) pieces.push(Buffer.from(chunk.subarray(start)));
      position += length;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return { events, nextOffset };
}

export function writeResult(taskId, resultPayload, { homeDir = resolveHomeDir() } = {}) {
  atomicWriteJsonSync(taskResultPath(homeDir, taskId), resultPayload);
  return resultPayload;
}

export function readResult(taskId, { homeDir = resolveHomeDir() } = {}) {
  return readJsonSafe(taskResultPath(homeDir, taskId));
}

export function appendRawLog(taskId, line, { homeDir = resolveHomeDir() } = {}) {
  const text = String(line);
  fs.appendFileSync(taskRawLogPath(homeDir, taskId), text.endsWith('\n') ? text : text + '\n', 'utf8');
}

export function readRawLog(taskId, { homeDir = resolveHomeDir(), maxBytes } = {}) {
  let fd;
  try {
    fd = fs.openSync(taskRawLogPath(homeDir, taskId), 'r');
    const size = fs.fstatSync(fd).size;
    const length = maxBytes === undefined ? size : Math.min(size, Math.max(0, maxBytes));
    const buffer = Buffer.alloc(length);
    const count = fs.readSync(fd, buffer, 0, length, size - length);
    let start = 0;
    if (length < size) while (start < count && (buffer[start] & 0xc0) === 0x80) start++;
    return buffer.toString('utf8', start, count);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function addRunPrompt(taskId, runNumber, promptText, { homeDir = resolveHomeDir() } = {}) {
  const file = path.join(taskDir(homeDir, taskId), promptName(runNumber));
  atomicWriteTextSync(file, promptText);
  return file;
}

export function cutoffMsForDays(days, now = Date.now()) {
  if (!Number.isInteger(days) || days < 1) return null;
  const today = new Date(now);
  return today.setHours(0, 0, 0, 0) - (days - 1) * 86_400_000;
}

export function listTasks({
  homeDir = resolveHomeDir(), status, agent, role, account, cwd, owner, days, since, query, limit, runningOnly = false, now
} = {}) {
  const cutoffMs = since !== undefined
    ? (typeof since === 'number' ? since : Date.parse(since))
    : cutoffMsForDays(days, now);
  const search = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const requestedPath = cwd == null ? null : path.resolve(cwd);
  const sameCwd = value => {
    if (typeof value !== 'string') return false;
    const absolute = path.resolve(value);
    return process.platform === 'win32'
      ? absolute.toLowerCase() === requestedPath.toLowerCase()
      : absolute === requestedPath;
  };
  const tasks = readIndex(homeDir) ?? withStoreLock(homeDir, () => {
    const entries = readIndex(homeDir);
    if (entries) return entries;
    const recovered = scanTasks(homeDir);
    atomicWriteJsonSync(indexPath(homeDir), recovered, { compact: true });
    unlinkIfPresent(dirtyPath(homeDir));
    return recovered;
  });
  const result = tasks.filter(meta =>
    (!runningOnly || active(meta)) && (status === undefined || meta.status === status)
    && (agent === undefined || meta.agent === agent) && (requestedPath === null || sameCwd(meta.cwd))
    && (owner === undefined || meta.owner === owner)
    && (role === undefined || meta.role === role) && (account === undefined || meta.account === account)
    && (!Number.isFinite(cutoffMs) || active(meta) || Date.parse(meta.updatedAt ?? meta.createdAt ?? '') >= cutoffMs)
    && (!search || [meta.taskId, meta.agent, meta.account, meta.role].some(value =>
      typeof value === 'string' && value.toLowerCase().includes(search)))
  ).sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt)
    || b.createdAt.localeCompare(a.createdAt) || b.taskId.localeCompare(a.taskId));
  return limit === undefined ? result : result.slice(0, Math.max(0, limit));
}

export function terminalMetaPatch(meta, status, exitCode, errorMessage, completedAt) {
  return {
    status, phase: status, exitCode, errorMessage, completedAt,
    runs: (meta.runs ?? []).map(run => run.run === meta.runCount
      ? { ...run, status, exitCode, completedAt }
      : run)
  };
}

export function closeLostTask(snapshot, { homeDir = resolveHomeDir() } = {}) {
  return updateTaskMeta(snapshot.taskId, current => {
    if (!active(current) || current.pid !== snapshot.pid || current.pidCreatedAt !== snapshot.pidCreatedAt
      || current.runCount !== snapshot.runCount || current.status !== snapshot.status) return null;
    const completedAt = new Date().toISOString();
    const errorMessage = 'Worker process exited without recording a terminal status.';
    const patch = terminalMetaPatch(current, TASK_STATUS.LOST, 1, errorMessage, completedAt);
    writeResult(snapshot.taskId, { taskId: snapshot.taskId, runNumber: current.runCount,
      status: patch.status, exitCode: 1, errorMessage, completedAt }, { homeDir });
    return patch;
  }, { homeDir });
}

export function workerStarting(meta) {
  return meta.status === TASK_STATUS.STARTING && !meta.pid
    && Date.now() - Date.parse(meta.runs?.at(-1)?.startedAt ?? meta.updatedAt) < startingGraceMs;
}

async function inspectProcess(inspector, pid, createdAt) {
  if (!inspector) return isSameProcessAlive(pid, createdAt);
  if (typeof inspector === 'function') return inspector(pid, createdAt);
  if (inspector.isSameProcessAlive) return inspector.isSameProcessAlive(pid, createdAt);
  if (!await (inspector.isProcessAlive ?? inspector.isAlive ?? isProcessAlive)(pid)) return false;
  if (!createdAt) return true;
  const observed = await (inspector.getProcessCreationTime ?? inspector.getCreationTime ?? getProcessCreationTime)(pid);
  return observed == null || matchesCreationTime(observed, createdAt);
}

export async function gcTasks({ homeDir = resolveHomeDir(), inspector } = {}) {
  const closed = [];
  const alive = [];
  for (const meta of listTasks({ homeDir, runningOnly: true })) {
    if (workerStarting(meta) || await inspectProcess(inspector, meta.pid, meta.pidCreatedAt)) {
      alive.push(meta);
      continue;
    }
    const current = closeLostTask(meta, { homeDir });
    if (current.status === TASK_STATUS.LOST) closed.push(current);
    else if (active(current)) alive.push(current);
  }
  return { closed, alive };
}
