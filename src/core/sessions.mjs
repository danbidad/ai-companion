import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { TASK_STATUS } from '../contracts.mjs';
import { atomicWriteJsonSync, atomicWriteTextSync, ensureDirSync, readJsonSafe } from '../utils/fs.mjs';
import { isSameProcessAlive } from '../utils/process.mjs';
import { resolveHomeDir } from './config.mjs';

const SESSION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

export const HOST_SESSION_ENV_KEYS = Object.freeze([
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID'
]);

export function detectHostSessionId(env = process.env) {
  if (!env || typeof env !== 'object') return null;
  for (const key of HOST_SESSION_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replace(/[^a-z0-9._-]+/gi, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 72);
    if (cleaned && SESSION_ID_PATTERN.test(cleaned) && !cleaned.includes('..')) {
      return cleaned;
    }
  }
  return null;
}

export const sessionsRoot = homeDir => path.join(homeDir, 'sessions');

export function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId) || sessionId.includes('..')) {
    throw new Error(`Invalid session ID: ${sessionId}`);
  }
  return sessionId;
}

export function sessionDir(homeDir, sessionId) {
  return path.join(sessionsRoot(homeDir), validateSessionId(sessionId));
}

export function sessionPromptsDir(homeDir, sessionId) {
  return path.join(sessionDir(homeDir, sessionId), 'prompts');
}

export const sessionMetaPath = (homeDir, sessionId) => path.join(sessionDir(homeDir, sessionId), 'session.json');

function safeSlug(value, maxLen = 32) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, maxLen);
}

let lastSessionStamp;
let sessionSuffix;
export function generateSessionId(name = null) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
  const slug = safeSlug(name, 28);
  if (slug) return `ses_${stamp}_${slug}`;
  sessionSuffix = stamp === lastSessionStamp ? (sessionSuffix + 1) % 0x1000000 : randomBytes(3).readUIntBE(0, 3);
  lastSessionStamp = stamp;
  return `ses_${stamp}_${sessionSuffix.toString(16).padStart(6, '0')}`;
}

export function readSession(sessionId, { homeDir = resolveHomeDir() } = {}) {
  const dir = sessionDir(homeDir, sessionId);
  const meta = readJsonSafe(sessionMetaPath(homeDir, sessionId));
  if (meta && typeof meta === 'object') {
    return { ...meta, sessionId, dir, promptsDir: sessionPromptsDir(homeDir, sessionId) };
  }
  if (fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return { sessionId, dir, promptsDir: sessionPromptsDir(homeDir, sessionId), cwd: null, createdAt: null };
  }
  return null;
}

export function createSession({ name = null, sessionId = null, cwd = null, homeDir = resolveHomeDir() } = {}) {
  ensureDirSync(sessionsRoot(homeDir));
  let id = sessionId ? validateSessionId(sessionId) : null;
  if (id) {
    const dir = sessionDir(homeDir, id);
    ensureDirSync(dir);
    ensureDirSync(sessionPromptsDir(homeDir, id));
    const existing = readJsonSafe(sessionMetaPath(homeDir, id));
    if (existing) {
      return { ...existing, sessionId: id, dir, promptsDir: sessionPromptsDir(homeDir, id) };
    }
    const meta = {
      sessionId: id,
      cwd: cwd ? path.resolve(cwd) : null,
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString()
    };
    atomicWriteJsonSync(sessionMetaPath(homeDir, id), meta);
    return { ...meta, dir, promptsDir: sessionPromptsDir(homeDir, id) };
  }

  for (let attempt = 0; attempt < 32; attempt++) {
    id = attempt === 0 ? generateSessionId(name) : `${generateSessionId(name)}_${randomBytes(2).toString('hex')}`;
    const dir = sessionDir(homeDir, id);
    try {
      fs.mkdirSync(dir);
      ensureDirSync(sessionPromptsDir(homeDir, id));
      const meta = {
        sessionId: id,
        cwd: cwd ? path.resolve(cwd) : null,
        createdAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString()
      };
      atomicWriteJsonSync(sessionMetaPath(homeDir, id), meta);
      return { ...meta, dir, promptsDir: sessionPromptsDir(homeDir, id) };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Failed to allocate a unique session directory.');
}

export function ensureSession(sessionId, { cwd = null, homeDir = resolveHomeDir() } = {}) {
  validateSessionId(sessionId);
  const existing = readSession(sessionId, { homeDir });
  if (existing) {
    ensureDirSync(existing.dir);
    ensureDirSync(existing.promptsDir);
    return existing;
  }
  return createSession({ sessionId, cwd, homeDir });
}

export function listSessions({ homeDir = resolveHomeDir(), cwd = null, limit } = {}) {
  const root = sessionsRoot(homeDir);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const requestedCwd = cwd ? path.resolve(cwd) : null;
  const sameCwd = value => {
    if (!requestedCwd) return true;
    if (typeof value !== 'string') return false;
    const resolved = path.resolve(value);
    return process.platform === 'win32'
      ? resolved.toLowerCase() === requestedCwd.toLowerCase()
      : resolved === requestedCwd;
  };
  const sessions = entries
    .filter(entry => entry.isDirectory() && SESSION_ID_PATTERN.test(entry.name))
    .map(entry => {
      const info = readSession(entry.name, { homeDir });
      if (!info) return null;
      const files = fs.readdirSync(info.dir, { withFileTypes: true })
        .filter(item => item.isFile() && item.name !== 'session.json')
        .map(item => item.name)
        .sort();
      return { ...info, docCount: files.length, docs: files };
    })
    .filter(item => item && sameCwd(item.cwd))
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
      || b.sessionId.localeCompare(a.sessionId));
  return limit === undefined ? sessions : sessions.slice(0, Math.max(0, limit));
}

function sanitizeDocRelativePath(docName) {
  const trimmed = String(docName ?? '').trim().replace(/\\/g, '/');
  if (!trimmed || trimmed.includes('\0') || path.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid session document name: ${docName}`);
  }
  const normalized = path.posix.normalize(trimmed);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new Error(`Session document name must stay inside the session directory: ${docName}`);
  }
  return /\.[a-z0-9]+$/i.test(normalized) ? normalized : `${normalized}.md`;
}

export function resolveResultDocPath({
  sessionId, docName = null, role = null, taskId, runNumber = 1, homeDir = resolveHomeDir()
}) {
  if (!sessionId) return null;
  const dir = sessionDir(homeDir, sessionId);
  let relative;
  if (typeof docName === 'string' && docName.trim()) {
    relative = sanitizeDocRelativePath(docName);
  } else {
    const prefix = safeSlug(role, 24) || 'task';
    const suffix = runNumber > 1 ? `-r${String(runNumber).padStart(2, '0')}` : '';
    relative = `${prefix}-${taskId}${suffix}.md`;
  }
  const resolved = path.resolve(dir, relative);
  const base = path.resolve(dir);
  const compareBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const compareResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  if (compareResolved !== compareBase && !compareResolved.startsWith(compareBase + path.sep)) {
    throw new Error(`Session document path escapes session directory: ${docName}`);
  }
  return resolved;
}

export function formatResultMarkdown({ task, result }) {
  const raw = typeof result?.rawOutput === 'string' ? result.rawOutput.trim() : '';
  if (raw) return `${raw}\n`;
  if (result?.errorMessage) {
    return `# Task Error (${task?.taskId ?? ''})\n\n${result.errorMessage}\n`;
  }
  return '';
}

export function ensureResultDocSaved({ resultDoc, task, result }) {
  if (!resultDoc) return null;
  const content = formatResultMarkdown({ task, result });
  if (content) {
    ensureDirSync(path.dirname(resultDoc));
    atomicWriteTextSync(resultDoc, content);
    return { path: resultDoc, source: 'aic' };
  }
  try {
    const stat = fs.statSync(resultDoc, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size > 0) {
      return { path: resultDoc, source: 'worker' };
    }
  } catch {
    // No fallback file present.
  }
  return null;
}

export function touchSessionActivity(sessionId, { homeDir = resolveHomeDir(), timestamp = new Date().toISOString() } = {}) {
  if (!sessionId) return null;
  try {
    validateSessionId(sessionId);
    const metaFile = sessionMetaPath(homeDir, sessionId);
    const current = readJsonSafe(metaFile);
    if (!current || typeof current !== 'object') return null;
    const next = { ...current, sessionId, lastActivityAt: timestamp };
    atomicWriteJsonSync(metaFile, next);
    return next;
  } catch {
    return null;
  }
}

export function getSessionActivity(sessionId, {
  homeDir = resolveHomeDir(), tasks = [], excludeTaskId = null, now = Date.now(), isAlive = isSameProcessAlive
} = {}) {
  const info = readSession(sessionId, { homeDir });
  let latestActivityMs = Math.max(
    Date.parse(info?.lastActivityAt ?? 0) || 0,
    Date.parse(info?.createdAt ?? 0) || 0
  );
  const activeTaskIds = [];
  for (const task of tasks) {
    if (!task || task.session !== sessionId) continue;
    // Exclude updatedAt for the keep-alive target task itself so its own ping metadata updates
    // do not reset the session idle timer when intervalMs < idleStopMs.
    const stamps = task.taskId === excludeTaskId
      ? [task.completedAt, task.startedAt, task.createdAt]
      : [task.updatedAt, task.completedAt, task.startedAt, task.createdAt];
    for (const stamp of stamps) {
      const ms = Date.parse(stamp ?? 0);
      if (Number.isFinite(ms) && ms > latestActivityMs) latestActivityMs = ms;
    }
    if (task.taskId === excludeTaskId) continue;
    if (task.status === TASK_STATUS.RUNNING || task.status === TASK_STATUS.STARTING) {
      const startingFresh = task.status === TASK_STATUS.STARTING && !task.pid
        && now - (Date.parse(task.runs?.at(-1)?.startedAt ?? task.updatedAt) || 0) < 60_000;
      if (startingFresh || (task.pid && isAlive(task.pid, task.pidCreatedAt))) {
        activeTaskIds.push(task.taskId);
      }
    }
  }
  return {
    sessionId,
    activeTaskIds,
    activeCount: activeTaskIds.length,
    latestActivityMs,
    latestActivityAt: latestActivityMs > 0 ? new Date(latestActivityMs).toISOString() : null
  };
}
