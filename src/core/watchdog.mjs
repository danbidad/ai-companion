import { DEFAULT_WATCHDOG, EVENT_TYPES, WARNING_TYPES, makeEvent, parseProgressMarker } from '../contracts.mjs';

export function createWatchdog({
  taskId, runNumber = 1, config = DEFAULT_WATCHDOG, now = Date.now, onWarning, onProgress, onForceExit
}) {
  const settings = { ...DEFAULT_WATCHDOG, ...(config.watchdog ?? config) };
  const startedAt = now();
  let lastActivityAt = startedAt;
  let hasInitialActivity = false;
  let lastReportAt = null;
  let sequence = 0;
  let activity = {};
  let stopped = false;
  let exitScheduled = false;
  const lastWarnings = new Map();
  const thresholds = [
    [WARNING_TYPES.WORKER_INACTIVITY, settings.inactivityMs, 'No worker activity'],
    [WARNING_TYPES.MISSING_INITIAL_ACTIVITY, settings.initialActivityMs, 'No initial worker activity'],
    [WARNING_TYPES.MISSING_INITIAL_REPORT, settings.initialReportMs, 'No initial progress report'],
    [WARNING_TYPES.WORKER_NO_REPORT, settings.noReportMs, 'No subsequent progress report']
  ];

  function emit(type, details, timestamp) {
    return makeEvent(type, taskId, { ...details, timestamp: new Date(timestamp).toISOString() }, runNumber);
  }

  function check() {
    if (stopped) return;
    const timestamp = now();
    for (const [warningType, thresholdMs, description] of thresholds) {
      if (!(thresholdMs > 0)) continue;
      let baseline = lastActivityAt;
      if (warningType === WARNING_TYPES.MISSING_INITIAL_ACTIVITY) {
        if (hasInitialActivity) continue;
        baseline = startedAt;
      } else if (warningType === WARNING_TYPES.MISSING_INITIAL_REPORT) {
        if (lastReportAt !== null) continue;
        baseline = startedAt;
      } else if (warningType === WARNING_TYPES.WORKER_NO_REPORT) {
        if (lastReportAt === null) continue;
        baseline = lastReportAt;
      }
      const silentMs = timestamp - baseline;
      const previous = lastWarnings.get(warningType);
      if (silentMs < thresholdMs || (previous !== undefined && timestamp - previous < settings.repeatMs)) continue;
      lastWarnings.set(warningType, timestamp);
      onWarning?.(emit(EVENT_TYPES.WARNING, {
        warningType, message: description + ' for ' + Math.round(silentMs / 1000) + 's.',
        silentMs, thresholdMs, repeated: previous !== undefined, ...activity
      }, timestamp));
    }
  }

  const intervalMs = Math.min(...thresholds.map(([, ms]) => ms).filter(ms => ms > 0)) / 4;
  const timer = Number.isFinite(intervalMs)
    ? setInterval(check, Math.max(1, Math.min(intervalMs, 15_000))).unref()
    : null;

  function touch(phase, label, { countsAsActivity = true } = {}) {
    if (stopped) return;
    lastActivityAt = now();
    activity = { phase, label };
    lastWarnings.delete(WARNING_TYPES.WORKER_INACTIVITY);
    if (countsAsActivity) {
      hasInitialActivity = true;
      lastWarnings.delete(WARNING_TYPES.MISSING_INITIAL_ACTIVITY);
    }
  }

  function report(text) {
    if (stopped || typeof text !== 'string' || !text.trim()) return null;
    lastReportAt = now();
    lastActivityAt = lastReportAt;
    hasInitialActivity = true;
    lastWarnings.clear();
    const event = emit(EVENT_TYPES.PROGRESS_REPORT, {
      sequence: ++sequence, text, progress: parseProgressMarker(text)
    }, lastReportAt);
    onProgress?.(event);
    return event;
  }

  function stop({ exiting = true } = {}) {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
    }
    if (!exiting || exitScheduled || settings.exitGraceMs < 0 || (!onWarning && !onForceExit)) return;
    exitScheduled = true;
    // An unref'ed timer only fires if another resource is keeping the event loop alive.
    setTimeout(() => {
      const handles = process.getActiveResourcesInfo().filter(type => type !== 'PipeWrap' && type !== 'TTYWrap');
      try {
        onWarning?.(emit(EVENT_TYPES.WARNING, {
          warningType: WARNING_TYPES.LINGERING_HANDLES,
          message: 'The process is still active after the worker exit grace period.',
          graceMs: settings.exitGraceMs, handles
        }, now()));
      } finally {
        onForceExit?.();
      }
    }, settings.exitGraceMs).unref();
  }

  return { touch, report, check, stop };
}
