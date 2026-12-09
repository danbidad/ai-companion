// Convert companion metadata at the wrapper boundary without rewriting text.
export function publicPayload(value, jobs = [], fallbackTaskId = null, { status = false } = {}) {
  const byId = new Map(jobs.map(job => [job.id, job.threadId ?? job.targetThreadId]));
  const opaque = new Set(['structuredOutput']);
  const wrappers = new Set(['orchestratorSelection', 'orchestratorProgress', 'orchestratorWarning', 'orchestratorFailure']);
  const visit = (item, key = '', depth = 0, parent = '') => {
    if (Array.isArray(item)) return item.map(child => visit(child, key, depth, parent));
    if (!item || typeof item !== 'object') return item;
    const isJob = (depth === 0 || depth === 1 || (depth === 2 && wrappers.has(parent))) && (Object.hasOwn(item, 'jobId') || byId.has(item.id) || ['job', 'storedJob', 'running', 'recent', 'latestFinished'].includes(key));
    const taskId = item.taskId ?? item.threadId ?? item.targetThreadId ?? byId.get(item.jobId ?? item.id) ?? (isJob ? fallbackTaskId : null);
    const output = {};
    for (const [name, child] of Object.entries(item)) {
      if (['jobId', 'turnId', 'targetThreadId', 'jobFile', 'stateFile', 'logFile', 'threadId'].includes(name) || (name === 'id' && isJob)) continue;
      if ((name === 'commands' || name === 'taskId') && !taskId) continue;
      output[name] = opaque.has(name) ? structuredClone(child) : visit(child, name, depth + 1, key);
    }
    if (taskId || (status && isJob)) output.taskId = taskId ?? null;
    if (status && isJob && (item.jobId ?? item.id)) output.jobId = item.jobId ?? item.id;
    return output;
  };
  return visit(value);
}

function formatTaskPayloadText(payload) {
  if (payload?.structuredOutput !== undefined && payload?.structuredOutput !== null) {
    return JSON.stringify(payload.structuredOutput, null, 2);
  }
  const base = payload?.rawOutput ?? payload?.failureMessage ?? payload?.errorMessage ?? 'Job finished.';
  if (payload?.schemaError) {
    return `[Schema validation failed: ${payload.schemaError}]\n${base}`;
  }
  return String(base);
}

export function renderPublicOutput(command, payload) {
  if (command === 'task') return formatTaskPayloadText(payload) + '\n';
  if (command === 'result') {
    const stored = payload.storedJob;
    const structured = stored?.result?.structuredOutput;
    const schemaError = stored?.result?.schemaError;
    const fallbackText = stored?.result?.rawOutput ?? stored?.result?.codex?.stdout ?? stored?.rendered ?? stored?.errorMessage ?? payload.job?.errorMessage ?? 'No captured result.';
    const text = structured !== undefined && structured !== null
      ? JSON.stringify(structured, null, 2)
      : schemaError
        ? `[Schema validation failed: ${schemaError}]\n${fallbackText}`
        : fallbackText;
    const taskId = stored?.taskId ?? payload.job?.taskId ?? payload.taskId;
    return `${taskId ? `Task: ${taskId}\n` : ''}${text}\n`;
  }
  if (command === 'cancel') return `Cancelled running job for taskId ${payload.taskId}.\n`;
  const entries = payload.job ? [payload.job] : [...(payload.running ?? []), ...(payload.latestFinished ? [payload.latestFinished] : []), ...(payload.recent ?? [])];
  const lines = [];
  for (const entry of entries) {
    lines.push(`${entry.taskId ? `Task: ${entry.taskId}` : 'Task not created'} | Job: ${entry.jobId} | ${entry.status ?? 'unknown'}${entry.summary ? ` | ${entry.summary}` : ''}`);
    if (payload.job && entry.errorMessage) lines.push(entry.errorMessage);
  }
  return (lines.join('\n') || 'No jobs recorded.') + '\n';
}
