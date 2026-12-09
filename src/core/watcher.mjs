import { setTimeout as delay } from 'node:timers/promises';
import { EVENT_TYPES, WARNING_TYPES, TASK_STATUS, TERMINAL_STATUSES, makeEvent } from '../contracts.mjs';
import { atomicWriteJsonSync, readJsonSafe } from '../utils/fs.mjs';
import { isSameProcessAlive } from '../utils/process.mjs';
import { resolveHomeDir } from './config.mjs';
import { closeLostTask, readEvents, readResult, readTask, taskWatchCursorPath, workerStarting } from './store.mjs';

function alertFor(event) {
  if (event.type === EVENT_TYPES.PROGRESS_REPORT && event.sequence === 1) {
    return { ...event, kind: 'initial_report' };
  }
  if (event.type === EVENT_TYPES.WARNING) {
    return { ...event, kind: event.warningType === WARNING_TYPES.WATCH_SILENCE ? 'silence_timeout' : 'warning' };
  }
  return null;
}

export async function watchTasks({
  taskIds, homeDir = resolveHomeDir(), any = true, wakeOnAlert = false, silenceTimeoutMs = 600_000,
  timeoutMs = 0, pollIntervalMs = 400, watcherKey = 'default', onEvent, signal
}) {
  const ids = [...new Set(Array.isArray(taskIds) ? taskIds : [taskIds])];
  if (!ids.length || ids.some(id => id == null)) throw new Error('At least one task ID is required.');
  const started = Date.now();
  const state = ids.map(taskId => {
    const task = readTask(taskId, { homeDir });
    if (!task) throw new Error('Task not found: ' + taskId);
    const cursorFile = taskWatchCursorPath(homeDir, taskId, watcherKey);
    const cursor = readJsonSafe(cursorFile);
    const offset = Number.isSafeInteger(cursor?.offset) && cursor.offset >= 0 ? cursor.offset : 0;
    return { taskId, task, cursorFile, offset, lastActivityAt: started };
  });

  function report(status, triggeredTaskId = null, alerts = [], exitCode = 0) {
    const tasks = state.map(entry => readTask(entry.taskId, { homeDir }) ?? entry.task);
    const results = tasks.map(task => {
      if (!TERMINAL_STATUSES.has(task.status)) return null;
      const result = readResult(task.taskId, { homeDir });
      return result?.runNumber != null && result.runNumber !== task.runCount ? null : result;
    });
    return { status, triggeredTaskId, alerts, tasks, results, exitCode };
  }

  async function drain(entry) {
    for (;;) {
      if (signal?.aborted) return null;
      const fromOffset = entry.offset;
      const { events, nextOffset } = readEvents(entry.taskId, {
        homeDir, fromOffset, limit: wakeOnAlert ? 1 : 256
      });
      if (nextOffset === fromOffset) return null;
      let alert;
      for (const event of events) {
        await onEvent?.(event);
        entry.lastActivityAt = Date.now();
        if (wakeOnAlert) alert = alertFor(event);
      }
      entry.offset = nextOffset;
      atomicWriteJsonSync(entry.cursorFile, { offset: nextOffset }, { compact: true });
      if (alert) return alert;
    }
  }

  for (;;) {
    if (signal?.aborted) return report('aborted');
    const terminal = [];
    for (const entry of state) {
      entry.task = readTask(entry.taskId, { homeDir }) ?? entry.task;
      if (!TERMINAL_STATUSES.has(entry.task.status) && !workerStarting(entry.task)
        && !isSameProcessAlive(entry.task.pid, entry.task.pidCreatedAt)) {
        entry.task = closeLostTask(entry.task, { homeDir });
      }

      const alert = await drain(entry);
      if (alert) return report('alert', entry.taskId, [alert]);
      if (TERMINAL_STATUSES.has(entry.task.status)) {
        if (any) return report(entry.task.status, entry.taskId, [],
          entry.task.exitCode ?? (entry.task.status === TASK_STATUS.COMPLETED ? 0 : 1));
        terminal.push(entry.task);
        continue;
      }

      const silentMs = Date.now() - entry.lastActivityAt;
      if (silenceTimeoutMs > 0 && silentMs >= silenceTimeoutMs) {
        const event = makeEvent(EVENT_TYPES.WARNING, entry.taskId, {
          warningType: WARNING_TYPES.WATCH_SILENCE,
          silentMs, thresholdMs: silenceTimeoutMs,
          message: 'No task events for ' + Math.round(silentMs / 1000) + 's.'
        }, entry.task.runCount);
        await onEvent?.(event);
        entry.lastActivityAt = Date.now();
        if (wakeOnAlert) {
          atomicWriteJsonSync(entry.cursorFile, { offset: entry.offset }, { compact: true });
          return report('alert', entry.taskId, [alertFor(event)]);
        }
      }
    }

    if (terminal.length === state.length) {
      const trigger = terminal.find(task => task.status !== TASK_STATUS.COMPLETED) ?? terminal.at(-1);
      return report(trigger.status, trigger.taskId, [], trigger.exitCode ?? (trigger.status === TASK_STATUS.COMPLETED ? 0 : 1));
    }

    const remaining = timeoutMs > 0 ? started + timeoutMs - Date.now() : Infinity;
    if (remaining <= 0) return report('timeout');
    try {
      await delay(Math.min(Math.max(1, pollIntervalMs), remaining), undefined, { signal });
    } catch (error) {
      if (!signal?.aborted) throw error;
      return report('aborted');
    }
  }
}
