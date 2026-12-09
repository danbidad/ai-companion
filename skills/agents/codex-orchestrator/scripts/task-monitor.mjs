import process from 'node:process';
import { taskCommands } from './task-identity.mjs';
import { publicPayload } from './public-output.mjs';

const WARN_MS = 240000;
const INITIAL_REPORT_MS = 240000;
const REPORT_WARN_MS = 600000;
const REPEAT_MS = 600000;
const EXIT_GRACE_MS = 30000;

// Loaded by the companion only for tasks launched through the orchestrator.
export function createTaskMonitor({ job, logFile, jobFile, stateFile }, options = {}) {
  const context = JSON.parse(process.env.CODEX_ORCHESTRATOR_CONTEXT ?? '{}');
  const now = options.now ?? Date.now;
  const write = options.write ?? (line => process.stderr.write(line));
  const warnMs = options.warnMs ?? WARN_MS;
  const initialReportMs = options.initialReportMs ?? INITIAL_REPORT_MS;
  const reportWarnMs = options.reportWarnMs ?? REPORT_WARN_MS;
  const repeatMs = options.repeatMs ?? REPEAT_MS;
  const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
  const exit = options.exit ?? (() => process.exit());
  const startedAt = now();
  let lastReport = null;
  let lastActivity = null;
  let sequence = 0;
  let activitiesSinceReport = 0;
  const warnings = Object.fromEntries([
    ['worker_inactivity', warnMs], ['missing_initial_report', initialReportMs], ['worker_no_report', reportWarnMs]
  ].map(([type, thresholdMs]) => [type, { thresholdMs, lastWarnAt: null, warnCount: 0 }]));
  const reset = type => {
    warnings[type].lastWarnAt = null;
    warnings[type].warnCount = 0;
  };
  let threadId = job.threadId ?? job.targetThreadId ?? context.taskId ?? null;
  let transport = null;
  const identity = {
    account: context.account ?? null,
    cwd: context.cwd ?? job.workspaceRoot, workspaceRoot: job.workspaceRoot,
    codexHome: context.codexHome ?? null, sessionId: job.sessionId ?? null,
    pid: process.pid,
    wrapper: context.wrapper ?? null, model: context.model ?? null, effort: context.effort ?? null
  };
  const emit = (key, value) => {
    // A closed output pipe must not terminate the worker.
    try { write(`${JSON.stringify({ [key]: publicPayload(value) })}\n`); } catch { /* best effort */ }
  };
  const commands = () => taskCommands(identity, threadId, context.resumeOptions);
  const publicReference = () => threadId ? { taskId: threadId, commands: commands() } : {};
  const selection = () => {
    if (threadId) emit('orchestratorSelection', { ...context.selection, ...identity, ...publicReference() });
  };
  function check() {
    const timestamp = now();
    for (const [type, warning] of Object.entries(warnings)) {
      const { thresholdMs, lastWarnAt } = warning;
      if (thresholdMs <= 0) continue;
      if (type === 'missing_initial_report' && lastReport !== null) continue;
      if (type === 'worker_no_report' && lastReport === null) continue;
      const baseline = type === 'worker_inactivity' ? lastActivity?.timestamp : lastReport?.timestamp;
      const silentMs = timestamp - (baseline ?? startedAt);
      if (silentMs < thresholdMs || (lastWarnAt !== null && timestamp - lastWarnAt < repeatMs)) continue;
      warning.lastWarnAt = timestamp;
      warning.warnCount++;
      // Decision fields first: notification previews truncate long lines.
      emit('orchestratorWarning', {
        type, account: identity.account, repeated: warning.warnCount > 1,
        warnCount: warning.warnCount, silentMs, thresholdMs, activitiesSinceReport, lastActivity, lastReport,
        ...identity, ...publicReference(), transport,
        timestamp: new Date(timestamp).toISOString(), startedAt: new Date(startedAt).toISOString(),
        warnMs, repeatMs, action: 'report_to_orchestrator'
      });
    }
  }
  const thresholds = Object.values(warnings).map(warning => warning.thresholdMs).filter(value => value > 0);
  const enabled = thresholds.length > 0;
  const timer = enabled ? setInterval(check, options.checkIntervalMs ?? Math.max(250, Math.min(Math.min(...thresholds) / 4, 15000))) : null;
  timer?.unref?.();
  return {
    enabled,
    check,
    start(value) { transport = value; selection(); },
    touch(label) {
      const timestamp = now();
      lastActivity = { label, timestamp, at: new Date(timestamp).toISOString() };
      activitiesSinceReport++;
      reset('worker_inactivity');
    },
    report(event) {
      if (!event || typeof event !== 'object') return;
      const previousThreadId = threadId;
      threadId = event.threadId ?? threadId;
      if (threadId !== previousThreadId) selection();
      if (!event.workerReport?.text) return;
      const timestamp = now();
      // sequence leads for truncated previews and is always the monitor's own count.
      lastReport = { sequence: null, ...event.workerReport, timestamp, at: new Date(timestamp).toISOString() };
      lastReport.sequence = ++sequence;
      activitiesSinceReport = 0;
      reset('missing_initial_report');
      reset('worker_no_report');
      emit('orchestratorProgress', { account: identity.account, report: lastReport, ...identity, ...publicReference() });
    },
    stop() {
      if (timer) clearInterval(timer);
      // stop() runs once the turn is over. A descendant that inherited the app-server
      // pipes (e.g. a detached browser daemon) can keep the companion alive forever,
      // so force the exit if the loop has not drained after the grace period.
      setTimeout(() => {
        const handles = process._getActiveHandles?.()
          .filter(handle => handle !== process.stdout && handle !== process.stderr && handle.fd !== 1 && handle.fd !== 2)
          .map(handle => ({ type: handle.constructor?.name ?? null, handle: handle._handle?.constructor?.name ?? null, pid: handle.pid ?? null })) ?? [];
        emit('orchestratorWarning', {
          type: 'lingering_handles', account: identity.account, graceMs: exitGraceMs, handles,
          ...identity, ...publicReference(), timestamp: new Date(now()).toISOString(), action: 'forced_exit'
        });
        exit();
      }, exitGraceMs).unref?.();
    }
  };
}
