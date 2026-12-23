/**
 * Shared contracts, constants, and JSDoc types for ai-companion.
 * All modules (core, adapters, monitor, mcp, cli) depend on this file as the single contract.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const ASSETS_DIR = path.join(PACKAGE_ROOT, 'assets');
export const DEFAULT_PROTOCOL_FILE = path.join(ASSETS_DIR, 'protocols', 'worker-protocol.md');
export const REPORT_GUIDE_FILE = path.join(ASSETS_DIR, 'protocols', 'report-guide.md');
export const NO_DELEGATION_FILE = path.join(ASSETS_DIR, 'protocols', 'no-delegation.md');
export const BIN_PATH = path.join(PACKAGE_ROOT, 'bin', 'ai-companion.mjs');

export const APP_NAME = 'ai-companion';
export const APP_VERSION = '0.3.0';

export const TASK_STATUS = Object.freeze({
  STARTING: 'starting',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  LOST: 'lost'
});

export const TERMINAL_STATUSES = Object.freeze(new Set([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.FAILED,
  TASK_STATUS.CANCELLED,
  TASK_STATUS.LOST
]));

export const SANDBOX_MODES = Object.freeze(['read-only', 'workspace-write', 'danger']);

export const VALID_EFFORTS = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export const REPORT_STATUSES = Object.freeze(['completed', 'continue', 'needs_input', 'blocked']);
export const ACCOUNT_PRIORITIES = Object.freeze([1, 2, 3, 4, 5]);
export const DEFAULT_ACCOUNT_PRIORITY = 3;

export const EVENT_TYPES = Object.freeze({
  TASK_STARTED: 'task.started',
  TASK_RESUMED: 'task.resumed',
  AGENT_SELECTED: 'agent.selected',
  SESSION_BOUND: 'session.bound',
  PROGRESS_REPORT: 'progress.report',
  ACTIVITY: 'activity',
  TOOL_START: 'tool.start',
  TOOL_END: 'tool.end',
  WARNING: 'warning',
  KEEPALIVE_STARTED: 'keepalive.started',
  KEEPALIVE_PING: 'keepalive.ping',
  KEEPALIVE_STOPPED: 'keepalive.stopped',
  TASK_COMPLETED: 'task.completed',
  TASK_FAILED: 'task.failed',
  TASK_CANCELLED: 'task.cancelled'
});

export const WARNING_TYPES = Object.freeze({
  WORKER_INACTIVITY: 'worker_inactivity',
  MISSING_INITIAL_ACTIVITY: 'missing_initial_activity',
  MISSING_INITIAL_REPORT: 'missing_initial_report',
  WORKER_NO_REPORT: 'worker_no_report',
  WATCH_SILENCE: 'watch_silence',
  LINGERING_HANDLES: 'lingering_handles',
  USAGE_LOOKUP_FAILED: 'usage_lookup_failed',
  USAGE_FALLBACK: 'usage_fallback'
});

export const FAILURE_TYPES = Object.freeze({
  USAGE_LIMIT: 'usage_limit',
  RATE_LIMIT: 'rate_limit',
  AUTH_ERROR: 'auth_error',
  WORKER_FAILED: 'worker_failed'
});

export const DEFAULT_WATCHDOG = Object.freeze({
  inactivityMs: 240_000,       // 4m without adapter activity
  initialActivityMs: 45_000,   // 45s without first real activity (separate from mid-run inactivityMs)
  initialReportMs: 240_000,    // 4m without first report
  noReportMs: 600_000,         // 10m without subsequent report
  repeatMs: 600_000,           // 10m repeat warning interval
  exitGraceMs: 30_000,         // 30s lingering handle exit grace
  silenceTimeoutMs: 600_000    // 10m watcher complete silence threshold
});

export const DEFAULT_KEEPALIVE = Object.freeze({
  intervalMs: 45 * 60_000,     // 45m cache refresh interval (before 1h TTL expiry)
  idleStopMs: 60 * 60_000,     // 60m without active session tasks or activity -> auto stop (matches 1h main-session cache TTL)
  pollIntervalMs: 30_000,      // 30s state check interval
  maxPings: 12                 // safety cap (12 pings ~= 9h max)
});

export const isToolEvent = event => event.type === EVENT_TYPES.TOOL_START || event.type === EVENT_TYPES.TOOL_END;

const TOOL_SUMMARY_MAX_LENGTH = 160;

function toolSummaryText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function toolSummaryValue(input, ...keys) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  for (const key of keys) {
    for (const [name, value] of Object.entries(input)) {
      if (name.toLowerCase() === key.toLowerCase()) {
        const text = toolSummaryText(value);
        if (text) return text;
      }
    }
  }
  return '';
}

function subagentSummaryPieces(input) {
  if (!input || typeof input !== 'object') return [];
  const pieces = [];
  if (Array.isArray(input.subagents) && input.subagents.length) {
    const subs = input.subagents.filter(entry => entry && typeof entry === 'object');
    const names = subs.map(entry => toolSummaryText(entry.type_name ?? entry.type ?? entry.name ?? entry.subagent_type)).filter(Boolean);
    if (names.length) pieces.push(names.join(', '));
    const first = subs[0] ?? {};
    pieces.push(toolSummaryText(first.title ?? first.description), toolSummaryText(first.role), toolSummaryText(first.model));
    return pieces.filter(Boolean);
  }
  pieces.push(
    toolSummaryValue(input, 'tool'),
    toolSummaryValue(input, 'description', 'title'),
    toolSummaryValue(input, 'subagent_type', 'type_name', 'agent_type'),
    toolSummaryValue(input, 'agentPath', 'agent_path'),
    toolSummaryValue(input, 'name'),
    toolSummaryValue(input, 'model'),
    toolSummaryValue(input, 'reasoningEffort', 'reasoning_effort', 'effort')
  );
  if (!toolSummaryValue(input, 'description', 'title')) pieces.push(toolSummaryText(input.prompt));
  return pieces.filter(Boolean);
}

function isSubagentToolEvent(tool, input) {
  if (/subagent|sub_agent|collab/i.test(tool) || tool === 'Agent') return true;
  if (!input || typeof input !== 'object') return false;
  return Array.isArray(input.subagents)
    || Boolean(toolSummaryValue(input, 'subagent_type', 'type_name', 'agentPath', 'agent_path'));
}

/**
 * Render a tool event as a single-line summary for activity displays:
 * the tool name plus, for subagents, title/type/role/model details, or
 * (with detail enabled) the adapter summary and the main input value.
 * @param {object} event
 * @param {{ includeDetail?: boolean }} [options] - false omits free-form summary/input detail (task-card use)
 * @returns {string}
 */
export function summarizeToolEvent(event, { includeDetail = true } = {}) {
  if (!event || typeof event !== 'object') return '';
  const tool = toolSummaryText(event.tool);
  const input = event.input;
  const summary = toolSummaryText(event.summary);
  const details = [];
  if (isSubagentToolEvent(tool, input)) {
    if (includeDetail && summary && summary !== tool) details.push(summary);
    details.push(...subagentSummaryPieces(input));
  } else if (includeDetail) {
    if (summary) details.push(summary);
    if (typeof input === 'string' || typeof input === 'number') details.push(toolSummaryText(input));
    else if (input && typeof input === 'object') {
      details.push(toolSummaryValue(input,
        'file_path', 'filePath', 'path', 'command', 'query', 'url', 'pattern', 'title', 'description', 'name'));
    }
  }
  const parts = [];
  for (const part of [tool, ...details]) {
    if (part && !parts.includes(part)) parts.push(part);
  }
  const text = parts.join(' · ');
  return text.length > TOOL_SUMMARY_MAX_LENGTH ? `${text.slice(0, TOOL_SUMMARY_MAX_LENGTH - 1)}…` : text;
}

/**
 * Create a normalized event envelope ready for appending to events.jsonl.
 * @param {string} type - One of EVENT_TYPES
 * @param {string} taskId
 * @param {object} [data]
 * @param {number} [run]
 */
export function makeEvent(type, taskId, data = {}, run = 1) {
  return {
    type,
    taskId,
    run,
    timestamp: new Date().toISOString(),
    ...data
  };
}

/**
 * Parse "[진행 n/N] ..." or "[progress n/N] ..." step markers from a worker report text.
 * @param {string} text
 * @returns {{ current: number, total: number, label: string } | null}
 */
export function parseProgressMarker(text) {
  if (typeof text !== 'string') return null;
  const match = /\[(?:진행|progress)\s+(\d+)\s*\/\s*(\d+)\]\s*([^\r\n]*)/i.exec(text);
  if (!match) return null;
  const current = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  if (!Number.isFinite(current) || !Number.isFinite(total) || total <= 0) return null;
  return { current, total, label: (match[3] ?? '').trim() };
}

/**
 * @typedef {object} AdapterCapabilities
 * @property {boolean} streaming
 * @property {boolean} resume
 * @property {Array<'read-only'|'workspace-write'|'danger'>} sandboxModes
 * @property {boolean} multiAccount
 * @property {boolean} quotaAware
 */

/**
 * @typedef {object} AdapterExecutionContext
 * @property {string} taskId
 * @property {number} runNumber
 * @property {string} prompt
 * @property {string} cwd
 * @property {string | null} model
 * @property {string | null} effort
 * @property {'read-only'|'workspace-write'|'danger'} sandbox
 * @property {string | null} sessionId - Existing agent session/thread/conversation ID when resuming
 * @property {string | null} account - Account alias (if any)
 * @property {string | null} accountHome - Account home/profile dir (if any)
 * @property {object | null} [accountProfile] - Configured account profile
 * @property {string | null} [accountAuthMode] - Authentication storage mode, when supported
 * @property {Record<string, string>} env - Extra environment variables
 * @property {AbortSignal} signal - Abort signal for cancellation
 * @property {(event: object) => void} emit - Callback to emit normalized adapter events:
 *   - { type: 'session.bound', sessionId: string, transport?: string }
 *   - { type: 'progress.report', text: string }
 *   - { type: 'activity', phase: string, label: string }
 *   - { type: 'tool.start', tool: string, toolCallId?: string, summary?: string, input?: unknown }
 *   - { type: 'tool.end', tool: string, toolCallId?: string, summary?: string, input?: unknown, ok?: boolean }
 * @property {(line: string) => void} logRaw - Callback to append raw debug log lines
 */

/**
 * @typedef {object} AdapterExecutionResult
 * @property {string} rawOutput
 * @property {string | null} sessionId
 * @property {number} exitCode
 * @property {object | null} [failure] - Optional structured failure info { message, code?, httpStatus?, resetsAt?, rawInfo? }
 * @property {object | null} [metadata] - Optional adapter metadata (touchedFiles, tokenUsage, etc.)
 */

/**
 * @typedef {object} AgentAdapter
 * @property {string} id
 * @property {string} displayName
 * @property {string} kind - 'native' | 'acp' | 'cli' | 'plugin'
 * @property {AdapterCapabilities} capabilities
 * @property {() => Promise<{ available: boolean, binary?: string, version?: string, reason?: string }>} checkAvailability
 * @property {(ctx: AdapterExecutionContext) => Promise<AdapterExecutionResult>} execute
 * @property {(failure: { message?: string, code?: string, httpStatus?: number, rawInfo?: unknown, rawLog?: string }) => { type: string, usageLimit: boolean, retryable: boolean, action: string, message?: string }} [classifyFailure]
 * @property {(accountConfig: { alias: string, home?: string | null, authMode?: string }) => Record<string, string>} [resolveAccountEnv]
 *   Returns environment settings for the selected profile or auth storage mode.
 * @property {(accountConfig: { alias: string, home?: string | null, authMode?: string }) => string[]} [resolveAccountUnset]
 *   Returns inherited environment keys to remove for the selected account.
 * @property {object} [quotaProvider] - Optional QuotaProvider:
 *   - readServerUsageAsync({ config, homeDir, cacheFile, warn }) => Promise<object|null> (optional)
 *   - readAccountUsage({ alias, home, account, serverPools, now, warnings }) => usage object or promise
 *     Usage contains source, fiveHourRemaining, weeklyRemaining, fiveHourReset, weeklyReset,
 *     and optional groups with a name and the same window fields.
 */

/**
 * @typedef {object} TaskMeta
 * @property {string} taskId
 * @property {string} status - TASK_STATUS
 * @property {string} agent - Adapter id
 * @property {string | null} role - Role name if selected via --role
 * @property {string | null} account - Account alias if selected
 * @property {string | null} accountHome - Resolved account home path
 * @property {string | null} model
 * @property {string | null} effort
 * @property {'read-only'|'workspace-write'|'danger'} sandbox
 * @property {string} cwd
 * @property {string | null} owner
 * @property {boolean} noProtocol
 * @property {boolean} noDelegation - Role forbids the worker from using the ai-subagent skill
 * @property {string | null} agentSessionId - Native agent thread/session/conversation ID
 * @property {number | null} pid - Worker process PID
 * @property {string | null} pidCreatedAt - Process creation timestamp for PID reuse protection
 * @property {number} runCount
 * @property {string} phase - Current phase (starting, planning, investigating, editing, running, verifying, completed, failed, cancelled)
 * @property {string | null} lastMessage - Latest short progress/activity summary
 * @property {{ current: number, total: number, label: string } | null} progress
 * @property {number} warningCount
 * @property {string | null} lastWarning
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string | null} startedAt
 * @property {string | null} completedAt
 * @property {number | null} exitCode
 * @property {string | null} errorMessage
 * @property {object | null} selection - Account selection details (remaining quota, source, etc.)
 * @property {Array<{ run: number, promptFile: string, startedAt: string, completedAt: string | null, status: string, exitCode: number | null }>} runs
 */
