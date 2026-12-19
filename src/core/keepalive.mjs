import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_KEEPALIVE, EVENT_TYPES, FAILURE_TYPES, TASK_STATUS, makeEvent } from '../contracts.mjs';
import { acquirePidLock, acquirePidLockSync } from '../utils/lock.mjs';
import { getProcessCreationTime, isSameProcessAlive, terminateProcessTree } from '../utils/process.mjs';
import { accountAuthModeFor, accountHomeFor, resolveEffectiveAccounts } from './account-router.mjs';
import { loadConfig, resolveHomeDir } from './config.mjs';
import { getSessionActivity } from './sessions.mjs';
import { appendEvent, listTasks, readResult, readTask, taskDir, updateTaskMeta } from './store.mjs';

const PING_LOCK_FILE = 'keepalive-ping.lock';
const DAEMON_LOCK_FILE = 'keepalive.lock';

export function keepAliveDaemonLockPath(homeDir, taskId) {
  return path.join(taskDir(homeDir, taskId), DAEMON_LOCK_FILE);
}

export function keepAlivePingLockPath(homeDir, taskId) {
  return path.join(taskDir(homeDir, taskId), PING_LOCK_FILE);
}

export function normalizeKeepAliveConfig(value, overrides = {}) {
  const hasExplicit = value !== undefined && value !== null;
  const hasOverride = overrides.intervalMs !== undefined || overrides.idleStopMs !== undefined || overrides.maxPings !== undefined;
  if (!hasExplicit && !hasOverride) return null;
  if (value === false) return null;
  const base = typeof value === 'object' && value !== null ? value : {};
  if (base.enabled === false) return null;
  const intervalMs = overrides.intervalMs ?? base.intervalMs ?? DEFAULT_KEEPALIVE.intervalMs;
  const idleStopMs = overrides.idleStopMs ?? base.idleStopMs ?? DEFAULT_KEEPALIVE.idleStopMs;
  const pollIntervalMs = overrides.pollIntervalMs ?? base.pollIntervalMs ?? DEFAULT_KEEPALIVE.pollIntervalMs;
  const maxPings = overrides.maxPings ?? base.maxPings ?? DEFAULT_KEEPALIVE.maxPings;
  return {
    enabled: true,
    intervalMs: Math.max(1_000, Number(intervalMs) || DEFAULT_KEEPALIVE.intervalMs),
    idleStopMs: Math.max(1_000, Number(idleStopMs) || DEFAULT_KEEPALIVE.idleStopMs),
    pollIntervalMs: Math.max(50, Number(pollIntervalMs) || DEFAULT_KEEPALIVE.pollIntervalMs),
    maxPings: Math.max(1, Number(maxPings) || DEFAULT_KEEPALIVE.maxPings)
  };
}

export function buildKeepAlivePingPrompt() {
  return '[keep-alive] Cache refresh ping only. Do not read files or run commands. Reply with only OK.';
}

/**
 * Pure decision function for whether a task's keep-alive loop should continue and/or ping now.
 */
export function evaluateKeepAlive({ task, result, sessionActivity, now = Date.now() }) {
  if (!task) return { active: false, shouldPing: false, reason: 'task_missing' };
  const ka = task.keepAlive;
  if (!ka?.enabled) return { active: false, shouldPing: false, reason: 'disabled' };
  if ([TASK_STATUS.CANCELLED, TASK_STATUS.LOST, TASK_STATUS.FAILED].includes(task.status)) {
    return { active: false, shouldPing: false, reason: `task_${task.status}` };
  }
  if (!task.agentSessionId) return { active: false, shouldPing: false, reason: 'no_agent_session' };
  if (!task.session) return { active: false, shouldPing: false, reason: 'no_doc_session' };
  if (task.status === TASK_STATUS.RUNNING || task.status === TASK_STATUS.STARTING) {
    return { active: true, shouldPing: false, reason: 'task_running' };
  }
  const maxPings = ka.maxPings ?? DEFAULT_KEEPALIVE.maxPings;
  if ((ka.pingCount ?? 0) >= maxPings) {
    return { active: false, shouldPing: false, reason: 'max_pings' };
  }

  const idleStopMs = ka.idleStopMs ?? DEFAULT_KEEPALIVE.idleStopMs;
  const activeCount = sessionActivity?.activeCount ?? 0;
  const latestActivityMs = Math.max(
    sessionActivity?.latestActivityMs ?? 0,
    Date.parse(task.completedAt ?? 0) || 0
  );
  if (activeCount === 0) {
    const idleMs = Math.max(0, now - latestActivityMs);
    if (idleMs >= idleStopMs) {
      return { active: false, shouldPing: false, reason: 'session_idle', idleMs };
    }
  }

  const intervalMs = ka.intervalMs ?? DEFAULT_KEEPALIVE.intervalMs;
  const lastTouchMs = Math.max(
    Date.parse(task.completedAt ?? 0) || 0,
    Date.parse(ka.lastPingAt ?? 0) || 0
  );
  const elapsedMs = Math.max(0, now - lastTouchMs);
  return {
    active: true,
    shouldPing: elapsedMs >= intervalMs,
    nextPingInMs: Math.max(0, intervalMs - elapsedMs),
    activeSessionTasks: activeCount,
    reason: activeCount > 0 ? 'session_active_tasks' : 'session_recent_activity'
  };
}

export function waitForKeepAlivePingSync(taskId, { homeDir = resolveHomeDir(), timeoutMs = 20_000 } = {}) {
  const lockPath = keepAlivePingLockPath(homeDir, taskId);
  const release = acquirePidLockSync(lockPath, timeoutMs);
  if (release) release();
}

export async function waitForKeepAlivePing(taskId, { homeDir = resolveHomeDir(), timeoutMs = 20_000 } = {}) {
  const lockPath = keepAlivePingLockPath(homeDir, taskId);
  const release = await acquirePidLock(lockPath, timeoutMs);
  if (release) release();
}

export function stopKeepAlive(taskId, { homeDir = resolveHomeDir(), reason = 'stopped_by_user' } = {}) {
  const options = { homeDir };
  const current = readTask(taskId, options);
  if (!current?.keepAlive) return current;
  let shouldEmit = false;
  let daemonPid;
  let daemonCreatedAt;
  const updated = updateTaskMeta(taskId, meta => {
    if (!meta.keepAlive) return null;
    const keepAlive = meta.keepAlive;
    if (keepAlive.status === 'stopped' && keepAlive.enabled === false && !keepAlive.daemonPid) return null;
    daemonPid = keepAlive.daemonPid;
    daemonCreatedAt = keepAlive.daemonPidCreatedAt;
    shouldEmit = true;
    return {
      keepAlive: {
        ...meta.keepAlive,
        enabled: false,
        status: 'stopped',
        stopReason: reason,
        stoppedAt: new Date().toISOString(),
        daemonPid: null,
        daemonPidCreatedAt: null
      }
    };
  }, options);
  if (shouldEmit) {
    appendEvent(taskId, makeEvent(EVENT_TYPES.KEEPALIVE_STOPPED, taskId, {
      reason, message: `Keep-alive stopped (${reason})`
    }, updated.runCount), { ...options, syncMeta: false });
  }
  if (daemonPid && daemonPid !== process.pid && isSameProcessAlive(daemonPid, daemonCreatedAt)) {
    terminateProcessTree({ pid: daemonPid, exitCode: null, signalCode: null, kill: sig => process.kill(daemonPid, sig) });
  }
  return updated;
}

export async function executeKeepAlivePing(taskId, {
  homeDir = resolveHomeDir(), config = loadConfig({ homeDir }), registry, signal, now = Date.now
} = {}) {
  const options = { homeDir };
  const release = await acquirePidLock(keepAlivePingLockPath(homeDir, taskId), 5_000);
  if (!release) return { skipped: true, reason: 'ping_lock_busy' };
  try {
    const task = readTask(taskId, options);
    if (!task || task.status !== TASK_STATUS.COMPLETED || !task.keepAlive?.enabled || !task.agentSessionId) {
      return { skipped: true, reason: 'task_not_eligible' };
    }
    const adapter = registry.get(task.agent);
    if (!adapter?.capabilities?.resume) {
      return { ok: false, fatal: true, error: `Adapter '${task.agent}' does not support resume.` };
    }
    const accounts = resolveEffectiveAccounts({ agentId: task.agent, adapter, config });
    const configuredAccount = task.account && Object.hasOwn(accounts, task.account) ? accounts[task.account] : null;
    const accountHome = task.accountHome ?? accountHomeFor(configuredAccount);
    const env = (accountHome || configuredAccount) && adapter.resolveAccountEnv
      ? adapter.resolveAccountEnv({ ...(typeof configuredAccount === 'object' ? configuredAccount : {}), alias: task.account, home: accountHome })
      : {};
    // Preserve exact model, effort, and sandbox so provider prompt cache prefix stays identical.
    const pingPrompt = buildKeepAlivePingPrompt(task);
    const turn = await adapter.execute({
      taskId: task.taskId,
      runNumber: task.runCount,
      prompt: pingPrompt,
      cwd: task.cwd,
      model: task.model,
      effort: task.effort,
      sandbox: task.sandbox,
      sessionId: task.agentSessionId,
      account: task.account,
      accountHome,
      accountProfile: typeof configuredAccount === 'object' ? configuredAccount : null,
      accountAuthMode: accountAuthModeFor(task.agent, configuredAccount),
      env,
      signal: signal ?? new AbortController().signal,
      emit() {},
      logRaw() {}
    });
    if (turn.exitCode !== 0 || turn.failure) {
      const classified = adapter.classifyFailure?.(turn.failure ?? { message: `exit ${turn.exitCode}` });
      const fatal = classified?.type === FAILURE_TYPES.USAGE_LIMIT || classified?.type === FAILURE_TYPES.AUTH_ERROR;
      return { ok: false, fatal, error: turn.failure?.message ?? `Keep-alive ping exited with ${turn.exitCode}` };
    }
    const pingAt = new Date(now()).toISOString();
    const tokenUsage = turn.metadata?.tokenUsage ?? null;
    const cacheReadTokens = tokenUsage?.cache_read_tokens ?? tokenUsage?.cached_input_tokens ?? null;
    const updated = updateTaskMeta(taskId, current => {
      if (!current.keepAlive) return null;
      return {
        keepAlive: {
          ...current.keepAlive,
          lastPingAt: pingAt,
          pingCount: (current.keepAlive.pingCount ?? 0) + 1,
          lastCacheReadTokens: cacheReadTokens,
          lastPingError: null
        }
      };
    }, options);
    appendEvent(taskId, makeEvent(EVENT_TYPES.KEEPALIVE_PING, taskId, {
      pingCount: updated.keepAlive?.pingCount ?? 1,
      cacheReadTokens,
      message: `Cache keep-alive ping #${updated.keepAlive?.pingCount ?? 1}${cacheReadTokens != null ? ` (cache_read=${cacheReadTokens})` : ''}`
    }, task.runCount), { ...options, syncMeta: false });
    return { ok: true, pingCount: updated.keepAlive?.pingCount ?? 1, cacheReadTokens };
  } finally {
    release();
  }
}

export async function runKeepAliveDaemon(taskId, {
  homeDir = resolveHomeDir(), registry, config = loadConfig({ homeDir }),
  now = Date.now, sleep = (ms, signal) => delay(ms, undefined, { signal }),
  isAlive = isSameProcessAlive, signal
} = {}) {
  const options = { homeDir };
  const daemonPid = process.pid;
  const daemonPidCreatedAt = getProcessCreationTime(daemonPid);
  let claimed = false;
  let initial;
  updateTaskMeta(taskId, current => {
    if (!current?.keepAlive?.enabled) return null;
    const existingPid = current.keepAlive.daemonPid;
    if (existingPid && existingPid !== daemonPid && isAlive(existingPid, current.keepAlive.daemonPidCreatedAt)) {
      return null;
    }
    claimed = true;
    initial = current;
    return {
      keepAlive: {
        ...current.keepAlive,
        status: 'active',
        daemonPid,
        daemonPidCreatedAt,
        startedAt: current.keepAlive.startedAt ?? new Date(now()).toISOString(),
        stopReason: null
      }
    };
  }, options);
  if (!claimed) return { started: false, reason: 'already_running_or_disabled' };

  const controller = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const onSignal = () => controller.abort(new Error('Keep-alive daemon interrupted'));
  const signals = ['SIGINT', 'SIGTERM'];
  for (const name of signals) process.on(name, onSignal);

  let stopReason = 'stopped';
  let consecutiveFailures = 0;
  try {
    appendEvent(taskId, makeEvent(EVENT_TYPES.KEEPALIVE_STARTED, taskId, {
      session: initial.session,
      intervalMs: initial.keepAlive.intervalMs,
      idleStopMs: initial.keepAlive.idleStopMs,
      message: `Keep-alive started (interval ${Math.round((initial.keepAlive.intervalMs ?? DEFAULT_KEEPALIVE.intervalMs) / 60_000)}m, idle stop ${Math.round((initial.keepAlive.idleStopMs ?? DEFAULT_KEEPALIVE.idleStopMs) / 60_000)}m)`
    }, initial.runCount), { ...options, syncMeta: false });

    while (!combinedSignal.aborted) {
      const task = readTask(taskId, options);
      const result = task ? readResult(taskId, options) : null;
      const tasks = task?.session ? listTasks({ homeDir }) : [];
      const sessionActivity = task?.session
        ? getSessionActivity(task.session, { homeDir, tasks, excludeTaskId: taskId, now: now(), isAlive })
        : null;
      const decision = evaluateKeepAlive({ task, result, sessionActivity, now: now() });
      if (!decision.active) {
        stopReason = decision.reason;
        break;
      }
      if (decision.shouldPing) {
        const outcome = await executeKeepAlivePing(taskId, { homeDir, config, registry, signal: combinedSignal, now });
        if (outcome.ok) {
          consecutiveFailures = 0;
        } else if (!outcome.skipped) {
          consecutiveFailures += 1;
          updateTaskMeta(taskId, current => current.keepAlive ? {
            keepAlive: { ...current.keepAlive, lastPingError: outcome.error }
          } : null, options);
          if (outcome.fatal || consecutiveFailures >= 2) {
            stopReason = 'ping_failed';
            break;
          }
        }
      }
      const pollMs = task?.keepAlive?.pollIntervalMs ?? DEFAULT_KEEPALIVE.pollIntervalMs;
      try {
        await sleep(pollMs, combinedSignal);
      } catch (error) {
        if (combinedSignal.aborted || error?.name === 'AbortError') {
          stopReason = 'aborted';
          break;
        }
        throw error;
      }
    }
    if (combinedSignal.aborted && stopReason === 'stopped') stopReason = 'aborted';
    return { started: true, stopReason };
  } finally {
    for (const name of signals) process.off(name, onSignal);
    let shouldEmit = false;
    const updated = updateTaskMeta(taskId, current => {
      const keepAlive = current?.keepAlive;
      if (!keepAlive || (keepAlive.daemonPid && keepAlive.daemonPid !== daemonPid)) return null;
      if (keepAlive.status === 'stopped' && !keepAlive.enabled) {
        return keepAlive.daemonPid === daemonPid
          ? { keepAlive: { ...keepAlive, daemonPid: null, daemonPidCreatedAt: null } }
          : null;
      }
      shouldEmit = true;
      return {
        keepAlive: {
          ...current.keepAlive,
          status: 'stopped',
          stopReason,
          stoppedAt: new Date(now()).toISOString(),
          daemonPid: null,
          daemonPidCreatedAt: null
        }
      };
    }, options);
    if (shouldEmit) {
      appendEvent(taskId, makeEvent(EVENT_TYPES.KEEPALIVE_STOPPED, taskId, {
        reason: stopReason,
        message: `Keep-alive stopped (${stopReason})`
      }, updated.runCount), { ...options, syncMeta: false });
    }
  }
}
