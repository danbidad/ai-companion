import fs from 'node:fs';
import { taskCommands } from './task-identity.mjs';
import { publicPayload } from './public-output.mjs';

const USAGE_LIMIT = /usage limit|hit your .*limit|insufficient_quota|quota exceeded|usage_limit_reached/i;
const RATE_LIMIT = /rate[_ ]?limit|too many requests|\bhttp\s*429\b|\bstatus\s*429\b/i;

function findMessage(text) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^(?:\[[^\]]*\]\s*)?Codex error:\s*(.*)$/.exec(lines[i]);
    if (match) return match[1].trim().slice(0, 500);
  }
  return null;
}
export function readFailureMessage(logFile, { read, maxBytes = 512 * 1024 } = {}) {
  if (!logFile) return null;
  let fd;
  try {
    if (read) return findMessage(read(logFile));
    fd = fs.openSync(logFile, 'r');
    const size = fs.fstatSync(fd).size;
    const limit = Math.max(0, size - maxBytes);
    let position = size, tail = Buffer.alloc(0);
    while (position > limit) {
      const length = Math.min(65536, position - limit);
      position -= length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, position);
      tail = Buffer.concat([chunk, tail]);
      const text = tail.toString('utf8');
      const firstNl = text.indexOf('\n');
      const complete = position > limit ? (firstNl >= 0 ? text.slice(firstNl + 1) : '') : text;
      const found = findMessage(complete);
      if (found !== null) return found;
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export function taskFailed({ exitCode, payload, job }) {
  if (typeof exitCode === 'number' && exitCode !== 0) return true;
  const status = payload?.status;
  if (typeof status === 'string') {
    const s = status.trim().toLowerCase();
    if (['failed', 'cancelled', 'error'].includes(s) || (s && Number.isFinite(Number(s)) && Number(s) !== 0)) return true;
  } else if (typeof status === 'number' && Number.isFinite(status) && status !== 0) return true;
  return job?.status === 'failed' || job?.status === 'cancelled';
}
function classifyFailure(payload, reason) {
  const failure = payload?.failure ?? {};
  const code = String(failure.code ?? '').toLowerCase();
  const info = failure.codexErrorInfo;
  const infoText = typeof info === 'string' ? info.toLowerCase() : '';
  const quota = ['usagelimitexceeded', 'usage_limit_reached', 'insufficient_quota', 'quota_exceeded'];
  const usage = quota.includes(infoText) || quota.includes(code) || (info && typeof info === 'object' && Object.hasOwn(info, 'usageLimitExceeded'));
  if (usage) return { type: 'usage_limit', usageLimit: true, retryable: false, action: 'retry_with_other_account' };
  if (failure.httpStatus === 429 || code === 'rate_limit_exceeded' || infoText === 'ratelimitexceeded') return { type: 'rate_limit', usageLimit: false, retryable: true, action: 'report_to_orchestrator' };
  if (USAGE_LIMIT.test(reason ?? '')) return { type: 'usage_limit', usageLimit: true, retryable: false, action: 'retry_with_other_account' };
  if (RATE_LIMIT.test(reason ?? '')) return { type: 'rate_limit', usageLimit: false, retryable: true, action: 'report_to_orchestrator' };
  return { type: 'worker_failed', usageLimit: false, retryable: false, action: 'report_to_orchestrator' };
}

export function failureNotice({ identity, taskId, resumeOptions = [], exitCode, payload, job, message, readLog }) {
  const reason = message ?? payload?.failure?.message ?? payload?.failureMessage ?? readFailureMessage(job?.logFile, readLog ? { read: readLog } : undefined);
  const classification = classifyFailure(payload, reason);
  return {
    orchestratorFailure: publicPayload({
      type: classification.type,
      account: identity.account,
      exitStatus: exitCode ?? payload?.status ?? null,
      usageLimit: classification.usageLimit,
      message: reason ?? '실패 사유를 작업 로그에서 찾지 못했습니다. status 로 확인하세요.',
      action: classification.action,
      ...(classification.retryable ? { retryable: true } : {}),
      ...(payload?.failure?.resetsAt ? { resetsAt: payload.failure.resetsAt } : {}),
      ...identity,
      ...(taskId ? { taskId, commands: taskCommands(identity, taskId, resumeOptions) } : {})
    })
  };
}
