#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { atomicWriteJsonSync, isEntrypoint, signalExitCode, stripBom, terminateChildTree } from './atomic-fs.mjs';
import { COMPANION_OPTIONS, companionOption, parseCompanionOptions } from './cli-options.mjs';
import { resolveTaskReference, taskCommands, resolveWorkspaceStateDir, readWorkspaceJobsFromDir } from './task-identity.mjs';
import { publicPayload, renderPublicOutput } from './public-output.mjs';
import { scanMultipleRunningTasks, acquirePidLock } from './running-tasks.mjs';
import { taskFailed, failureNotice, readFailureMessage } from './task-failure.mjs';
import { SCHEMA_PRESETS, resolveSchemaPath, loadSchema } from './schema-validator.mjs';
import { launchDetachedTask, watchDetachedTask, defaultLogFile, deriveMetaFile } from './detached-runner.mjs';

const WRAPPER_PATH = fileURLToPath(import.meta.url);
const ACCOUNTS_FILE = fileURLToPath(new URL('../references/accounts.json', import.meta.url));
const WORKER_PROTOCOL_FILE = fileURLToPath(new URL('../references/worker-protocol.md', import.meta.url));

// tier는 계정 선택 기준과 생략된 모델·추론 강도의 기본값을 정한다.
const TIERS = {
  hard: { model: 'gpt-6.2-sol', effort: 'high' },
  normal: { model: 'gpt-6.1-terra', effort: 'high' },
  light: { model: 'gpt-6-luna', effort: 'max' }
};
const EXPECTED_FIVE_HOUR = { hard: 20, normal: 10, light: 5 };
const WEEKLY_PERCENT_PER_FULL_FIVE_HOUR = 15;

const CREATION_OPTIONS = { values: ['account', 'tier', 'owner', 'pool', 'log-file'], booleans: ['dry-run', 'exclude-orchestrator', 'no-protocol', 'detach'] };
const QUERY_OPTIONS = { values: ['account', 'owner'], booleans: ['dry-run'] };
const WATCH_OPTIONS = { values: ['pid', 'log-file', 'meta-file', 'poll-interval-ms', 'timeout-ms', 'silence-timeout-ms'], booleans: ['wake-on-alert'] };
const CLI_OPTIONS = {
  task: CREATION_OPTIONS,
  status: QUERY_OPTIONS,
  result: QUERY_OPTIONS,
  cancel: QUERY_OPTIONS,
  watch: WATCH_OPTIONS,
  gc: { values: ['account', 'pool'], booleans: [] },
  help: { values: [], booleans: [] },
  'list-accounts': { values: [], booleans: [] }
};
const COMMAND_HELP = {
  task: { arguments: '[prompt...]', purpose: 'Run a task or continue a task with --resume <taskId>.' },
  status: { arguments: '[taskId]', purpose: 'Show job status with taskId and jobId for each job; --wait waits for one job.' },
  result: { arguments: '[taskId]', purpose: 'Show the latest job result for taskId; without an id, select the latest finished job for the owner.' },
  cancel: { arguments: '[taskId]', purpose: 'Cancel the running job for taskId; without an id, require one active job with a taskId for the owner.' },
  watch: { arguments: '', purpose: 'Wait for a detached task worker to finish without stopping it if watch is cancelled.' },
  gc: { arguments: '', purpose: 'Close jobs whose worker processes have ended.' },
  help: { arguments: '[command]', purpose: 'Show all commands and options, or help for one command.' },
  'list-accounts': { arguments: '', purpose: 'List bundled account aliases and their Codex home paths.' }
};
const OPTION_HELP = {
  'gc.account': 'Clean up jobs for one account.',
  'gc.pool': 'Clean up jobs for comma-separated accounts; default: all bundled accounts.',
  account: 'Fix one account; no quota lookup or pick recording. Required for resume and task queries.',
  pool: 'Comma-separated selection candidates; default: all bundled accounts. Reserve running and pending task estimates, then rank by available weekly quota per hour until reset. Stop with quotas and earliest reset if none qualify.',
  'exclude-orchestrator': 'Exclude CODEX_HOME (default ~/.codex) from selection candidates. New tasks only; cannot combine with --account.',
  tier: 'hard|normal|light. Required for new tasks, optional on resume. Set selection limits and fill missing model/task effort; explicit values take priority.',
  owner: 'Record or select job owner as codex-orchestrator-<id>. Defaults to CODEX_SESSION_ID. Filters status listings and result/cancel lookup without an id. With neither, no owner filter.',
  'dry-run': 'Preview the selected account and task details; do not execute or record a pick.',
  detach: 'Start the task in an independent background process that survives caller cancellation; prints pid, logFile, metaFile, and watchCommand as JSON.',
  'log-file': 'Log file path for task --detach or watch. With task --detach, defaults to a temporary file when omitted.',
  'meta-file': 'Optional metadata JSON file path for watch. Defaults to the sidecar .meta.json derived from --log-file.',
  pid: 'Detached worker PID to watch. Optional when sidecar metadata already records pid.',
  model: 'Model to use; overrides the tier model.',
  effort: 'Reasoning effort: none|low|medium|high|xhigh|max|ultra. Overrides the tier effort.',
  cwd: 'Working directory.',
  'prompt-file': 'Read the task prompt from this file.',
  schema: `JSON Schema preset (${SCHEMA_PRESETS.join('|')}) or path to a JSON Schema file. Enforces structured final output and auto-repairs once on mismatch.`,
  'no-protocol': 'Disable automatic injection of references/worker-protocol.md on new tasks.',
  resume: 'Continue a task using its latest job. Only taskId is accepted.',
  'resume-last': 'Continue the most recent task in the account and workspace.',
  json: 'Print structured JSON output.',
  write: 'Use workspace-write access. Cannot combine with --danger.',
  danger: 'Use danger-full-access and approvalPolicy=never for this call. Cannot combine with --write. Repeat on resume. Parent/OS permissions remain in force.',
  all: 'Include all jobs in the status listing.',
  wait: 'Wait for the selected job to finish.',
  workspace: 'List workspace jobs without the session owner filter.',
  'timeout-ms': 'Maximum wait time in milliseconds.',
  'poll-interval-ms': 'Polling interval in milliseconds.',
  'silence-timeout-ms': 'Emit a watch_silence warning if no log bytes arrive within this duration in milliseconds (default: 600000; 0 disables).',
  'wake-on-alert': 'Return immediately with status=alert when an initial report, orchestratorWarning, or silence timeout occurs while keeping the worker running; saves read offset so re-running watch continues from the next line.'
};

function commandOptions(command) {
  const schema = COMPANION_OPTIONS[command];
  const options = CLI_OPTIONS[command];
  return { values: [...options.values, ...schema.values], booleans: [...options.booleans, ...schema.booleans] };
}

function optionLabels(command) {
  const schema = commandOptions(command);
  return [...schema.values, ...schema.booleans].map(name => ({ name, label: `--${name}${schema.values.includes(name) ? (name === 'resume' ? ' <taskId>' : ' <value>') : ''}` }));
}

function allowedOptions(command) {
  return optionLabels(command).map(option => option.label).join(', ') || '(none)';
}

function renderHelp(target) {
  if (target !== undefined && !Object.hasOwn(COMPANION_OPTIONS, target)) throw new Error(`Unknown command: ${target}. Available commands: ${Object.keys(COMPANION_OPTIONS).join(', ')}.`);
  const commands = target === undefined ? Object.keys(COMPANION_OPTIONS) : [target];
  const lines = ['Usage:', '  node companion.mjs <command> [options] [arguments]', '  node companion.mjs help [command]', '  node companion.mjs --help | -h', ''];
  for (const command of commands) {
    const details = COMMAND_HELP[command];
    const labels = optionLabels(command);
    lines.push(`${command}${details.arguments ? ' ' + details.arguments : ''} - ${details.purpose}`, labels.length ? 'Options:' : 'Options: (none)');
    for (const option of labels) lines.push(`  ${option.label}`, `    ${OPTION_HELP[`${command}.${option.name}`] ?? OPTION_HELP[option.name]}`);
    lines.push('');
  }
  lines.push('Put the command first; options may appear in any order after it. Unknown options are errors. The -- separator is unsupported.');
  const optionCommands = target === undefined ? commands : [target];
  const bareFlags = [...new Set(optionCommands.flatMap(command => CLI_OPTIONS[command].booleans))];
  if (optionCommands.some(command => optionLabels(command).length)) {
    lines.push('Only canonical long option names are accepted. Value options accept --key=value. Use that form when a wrapper option value begins with a dash.');
    lines.push(`Long boolean options accept --key=false${bareFlags.length ? `, except ${bareFlags.map(name => `--${name}`).join(' and ')}, which are bare flags` : ''}.`);
  }
  if (target === undefined || target === 'task') {
    lines.push(
      `Tier defaults: hard=${TIERS.hard.model}/${TIERS.hard.effort} (5h estimate ${EXPECTED_FIVE_HOUR.hard}%), normal=${TIERS.normal.model}/${TIERS.normal.effort} (5h estimate ${EXPECTED_FIVE_HOUR.normal}%), light=${TIERS.light.model}/${TIERS.light.effort} (5h estimate ${EXPECTED_FIVE_HOUR.light}%). Both quotas must cover running, pending and new task estimates. A full 5h quota corresponds to ${WEEKLY_PERCENT_PER_FULL_FIVE_HOUR}% of the weekly quota.`,
      'Without tier on resume, omitted model and effort use task defaults. Keep the original model and effort to preserve cache reuse.',
      'Do not combine --account with --pool or --exclude-orchestrator.',
      'Selection details include account and codexHome; pool selections also include remaining quota, source, runningTasks and pendingPicks.',
      'Default task access is read-only.'
    );
  }
  lines.push(
    'Use taskId to select the task\'s latest job in the account and workspace; cancel selects its running job. Status shows taskId and jobId for each job, but commands accept only taskId. Before task creation, terminate the wrapper process to stop the task.',
    'Accounts come from bundled references/accounts.json.',
    'Dependency: codex CLI and the companion bundled in vendor/codex-companion. Task and task queries require the bundled file.'
  );
  return lines.join('\n');
}

function usage(target) {
  console.log(renderHelp(target));
}

function parse(argv) {
  if (argv.includes('--')) throw new Error('The -- separator is unsupported. Put the subcommand or help flag first.');
  const [first, ...rest] = argv;
  const isHelp = first === '--help' || first === '-h';
  if (!Object.hasOwn(COMPANION_OPTIONS, first) && !isHelp) throw new Error('First argument must be a supported command or --help/-h.');
  const command = isHelp ? 'help' : first;
  if (isHelp && rest.length) throw new Error('Use help <command> for command-specific help.');
  const opts = {};
  const args = [command];
  const values = new Set(CLI_OPTIONS[command].values.map(name => `--${name}`));
  const flags = new Set(CLI_OPTIONS[command].booleans.map(name => `--${name}`));
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = equals < 0 ? arg : arg.slice(0, equals);
    if (flags.has(key)) {
      if (equals >= 0) throw new Error(`${key} does not take a value.`);
      opts[key.slice(2)] = true;
      continue;
    }
    if (values.has(key)) {
      const value = equals < 0 ? rest[++i] : arg.slice(equals + 1);
      if (!value || (equals < 0 && (value.startsWith('--') || value === '-h'))) throw new Error(`Missing value for ${key}.`);
      if (opts[key.slice(2)] !== undefined) throw new Error(`Duplicate option: ${key}.`);
      opts[key.slice(2)] = value;
      continue;
    }
    const option = companionOption(command, arg);
    if (arg.startsWith('-') && !option) throw new Error(`Unknown option for ${command}: ${arg}. Allowed options: ${allowedOptions(command)}.`);
    args.push(arg);
    if (option?.takesValue && !option.inline) {
      if (i + 1 >= rest.length) throw new Error(`Missing value for ${arg}.`);
      args.push(rest[++i]);
    }
  }
  return { opts, args };
}

function loadAccountsConfig() {
  const value = JSON.parse(stripBom(fs.readFileSync(ACCOUNTS_FILE, 'utf8')));
  const accounts = value?.accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) throw new Error('Account config must contain an accounts object mapping aliases to absolute Codex home paths.');
  for (const [alias, home] of Object.entries(accounts)) {
    if (!alias || typeof home !== 'string' || !path.isAbsolute(home)) throw new Error(`Invalid absolute home path for account ${alias}.`);
  }
  return { accounts, usageCommand: value.usageCommand };
}

function loadAccounts() {
  return loadAccountsConfig().accounts;
}

function canonicalHome(home) {
  const real = fs.realpathSync.native(home);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function excludeOrchestratorAccount(aliases, accounts) {
  let orchestratorHome;
  try { orchestratorHome = canonicalHome(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')); } catch { /* Report identification failure below. */ }
  const orchestratorAliases = Object.keys(accounts).filter(alias => {
    try { return orchestratorHome !== undefined && canonicalHome(accounts[alias]) === orchestratorHome; } catch { return false; }
  });
  if (!orchestratorAliases.length) throw new Error('조정자 계정을 식별하지 못했어요. CODEX_HOME(없으면 ~/.codex)의 실제 경로가 accounts.json 계정 경로와 일치해야 사용 계정 집합에서 조정자 계정을 제외할 수 있어요.');
  return aliases.filter(alias => !orchestratorAliases.includes(alias));
}

function diagnosticText(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);
}

const USAGE_EXEC_OPTIONS = {
  encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, windowsHide: true
};

function usageInvocation() {
  const env = process.env;
  const override = env.CODEX_ORCHESTRATOR_USAGE_COMMAND?.trim();
  const command = override?.startsWith('[') ? JSON.parse(override) : (override || loadAccountsConfig().usageCommand);
  if (Array.isArray(command) && command.length && command.every(arg => typeof arg === 'string') &&
      command[0].trim()) {
    return [command[0], command.slice(1), USAGE_EXEC_OPTIONS];
  }
  if (typeof command === 'string' && command.trim()) {
    return [command, [], { ...USAGE_EXEC_OPTIONS, shell: true }];
  }
  if (command !== undefined) throw new Error('usageCommand must be a shell command or a non-empty array of arguments.');
  const bin = env.CODEX_ORCHESTRATOR_SSH_BIN?.trim() || (process.platform === 'win32' ? 'C:/Windows/System32/OpenSSH/ssh.exe' : 'ssh');
  const host = env.CODEX_ORCHESTRATOR_SSH_HOST?.trim() || 'main2';
  const remote = env.CODEX_ORCHESTRATOR_USAGE_REMOTE_CMD?.trim() || 'cd ~ && python3 manage_ai_account.py status --provider codex --json';
  return [bin, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, remote], USAGE_EXEC_OPTIONS];
}

function readUsageResult(result) {
  const reasons = [];
  if (result.error || result.status !== 0) {
    reasons.push(diagnosticText(result.error?.message ?? 'SSH 종료 코드 ' + result.status + ', 신호 ' + (result.signal ?? '없음') + ': ' + (result.stderr || '오류 상세 없음')));
  }
  let pools = null;
  try {
    const value = JSON.parse(stripBom(result.stdout))?.pools;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('서버 응답에 유효한 pools 객체가 없어요.');
    pools = value;
  } catch (error) {
    reasons.push(diagnosticText(error?.message ?? error));
  }
  return { pools, reason: reasons.join('; ') };
}

const usageWarning = reason => ({ type: 'usage_lookup_failed', source: 'server', reason });

export function readServerUsage({ warn = () => {}, run = spawnSync } = {}) {
  let outcome;
  try { outcome = readUsageResult(run(...usageInvocation())); }
  catch (error) { outcome = { pools: null, reason: diagnosticText(error?.message ?? error) }; }
  if (outcome.reason) warn(usageWarning(outcome.reason));
  return outcome.pools;
}

function runUsageAsync(file, args, options) {
  return new Promise(resolve => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({ error, status: error ? (typeof error.code === 'number' ? error.code : null) : 0, signal: error?.signal, stdout, stderr });
    });
  });
}

export async function readServerUsageAsync({
  warn = () => {}, run = runUsageAsync, cacheFile = path.join(resolveStateRoot(), 'usage-cache.json'),
  ttlMs, negativeTtlMs = 15000, now = Date.now
} = {}) {
  const configuredTtl = process.env.CODEX_ORCHESTRATOR_USAGE_CACHE_TTL_MS;
  const effectiveTtl = ttlMs ?? (configuredTtl !== '' && Number.isFinite(Number(configuredTtl)) ? Number(configuredTtl) : 30000);
  const useCache = cacheFile && effectiveTtl > 0;
  if (useCache) {
    try {
      const cached = JSON.parse(stripBom(fs.readFileSync(cacheFile, 'utf8')));
      const age = now() - cached.at;
      if (age >= 0 && cached.ok === true && age < effectiveTtl && cached.pools &&
          typeof cached.pools === 'object' && !Array.isArray(cached.pools)) return cached.pools;
      if (age >= 0 && cached.ok === false && age < negativeTtlMs && typeof cached.reason === 'string') {
        warn({ ...usageWarning(cached.reason), cached: true });
        return null;
      }
    } catch { /* Missing or invalid cache. */ }
  }
  let outcome;
  try { outcome = readUsageResult(await run(...usageInvocation())); }
  catch (error) { outcome = { pools: null, reason: diagnosticText(error?.message ?? error) }; }
  const { pools, reason } = outcome;
  if (reason) warn(usageWarning(reason));
  if (useCache) {
    const record = pools ? { ok: true, pools } : { ok: false, reason };
    try { atomicWriteJsonSync(cacheFile, { ...record, at: now() }, { compact: true }); }
    catch { /* Usage is still available without a writable cache. */ }
  }
  return pools;
}

export function latestRollouts(home, limit = 5) {
  const files = [];
  const dated = /^\d{2}(?:\d{2})?$/;
  function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      try { files.push({ file, modified: fs.statSync(file).mtimeMs }); } catch { /* Session disappeared. */ }
    }
    const children = entries.filter(entry => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name));
    let visitedDate = false;
    for (const entry of children) {
      const isDate = dated.test(entry.name);
      if (isDate && visitedDate && files.length >= limit) continue;
      visit(path.join(dir, entry.name));
      visitedDate ||= isDate;
    }
  }
  if (limit <= 0) return [];
  visit(path.join(home, 'sessions'));
  return files.sort((a, b) => b.modified - a.modified || (a.file < b.file ? 1 : -1)).slice(0, limit).map(item => item.file);
}

export function lastRateLimits(file) {
  // Read backwards in chunks: long session logs need not fit in memory.
  const fd = fs.openSync(file, 'r');
  try {
    let offset = fs.fstatSync(fd).size;
    let pending = Buffer.alloc(0);
    while (offset > 0 || pending.length) {
      const length = Math.min(offset, 65536);
      offset -= length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, offset);
      const buffer = Buffer.concat([chunk, pending]);
      let end = buffer.length;
      while (end > 0) {
        const newline = buffer.lastIndexOf(10, end - 1);
        if (newline < 0 && offset > 0) break;
        const line = buffer.subarray(newline + 1, end).toString('utf8');
        end = newline < 0 ? 0 : newline;
        try {
          const event = JSON.parse(stripBom(line));
          const limits = event?.payload?.rate_limits;
          if (event?.type === 'event_msg' && event.payload?.type === 'token_count' &&
              validWindow(limits?.primary, 'used_percent') && validWindow(limits?.secondary, 'used_percent')) return limits;
        } catch { /* Ignore incomplete or non-JSON lines. */ }
      }
      pending = buffer.subarray(0, end);
    }
    return null;
  } finally { fs.closeSync(fd); }
}

function validWindow(window, field) {
  return Number.isFinite(window?.[field]) && window[field] >= 0 && window[field] <= 100 && Number.isFinite(window.resets_at);
}

export function accountUsage(account, home, pools, now = Date.now(), warnings = []) {
  const five = pools?.[`codex/${account}/codex_5h`];
  const weekly = pools?.[`codex/${account}/codex_weekly`];
  if (validWindow(five, 'remaining_percent') && validWindow(weekly, 'remaining_percent')) {
    return { account, fiveHourRemaining: five.resets_at <= now / 1000 ? 100 : five.remaining_percent,
      weeklyRemaining: weekly.resets_at <= now / 1000 ? 100 : weekly.remaining_percent,
      fiveHourReset: five.resets_at, weeklyReset: weekly.resets_at, source: 'server' };
  }
  const serverReason = pools == null ? '서버 사용량 응답 없음' : '계정의 서버 5시간·주간 사용량 또는 초기화 시각이 없거나 잘못됐어요.';
  let localReason;
  try {
    const files = latestRollouts(home);
    for (const file of files) {
      let limits;
      try { limits = lastRateLimits(file); }
      catch (error) { localReason = `로컬 사용량 읽기 실패: ${diagnosticText(error?.message ?? error)}`; }
      if (!limits) continue;
      const remaining = window => window.resets_at <= now / 1000 ? 100 : 100 - window.used_percent;
      warnings.push({ type: 'usage_fallback', account, source: 'rollout', reason: serverReason });
      return { account, fiveHourRemaining: remaining(limits.primary), weeklyRemaining: remaining(limits.secondary),
        fiveHourReset: limits.primary.resets_at, weeklyReset: limits.secondary.resets_at, source: 'rollout' };
    }
    localReason ??= !files.length ? '로컬 세션 기록 없음' : '로컬 기록에 유효한 5시간·주간 사용량 또는 초기화 시각이 없어요.';
  } catch (error) { localReason = `로컬 사용량 읽기 실패: ${diagnosticText(error?.message ?? error)}`; }
  warnings.push({ type: 'usage_fallback', account, source: 'unknown', reason: `${serverReason}; ${localReason}`,
    assumedFiveHourRemaining: 100, assumedWeeklyRemaining: 100 });
  return { account, fiveHourRemaining: 100, weeklyRemaining: 100, fiveHourReset: null, weeklyReset: null, source: 'unknown' };
}

const legacyStateRoot = () => path.join(os.homedir(), '.claude', 'plugins', 'data', 'codex-orchestrator');
const stateDirOverride = () => process.env.CODEX_ORCHESTRATOR_STATE_DIR?.trim();

export function resolveStateRoot() {
  const override = stateDirOverride();
  return override ? path.resolve(override) : path.join(os.homedir(), '.agents', 'state', 'codex-orchestrator');
}

export function accountDirName(home) {
  let canonical;
  try { canonical = canonicalHome(home); }
  catch {
    canonical = path.resolve(home);
    if (process.platform === 'win32') canonical = canonical.toLowerCase();
  }
  const base = (path.basename(home) || 'account').replace(/[^a-zA-Z0-9._-]+/g, '-') || 'account';
  const hash = createHash('sha256').update(canonical).digest('hex').slice(0, 8);
  return base + '-' + hash;
}

function copyLegacyState(source, target, recursive) {
  if (stateDirOverride() || fs.existsSync(target) || !fs.existsSync(source)) return;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive, force: false, errorOnExist: false });
  } catch { /* Preserve the legacy state if migration fails. */ }
}

export function accountDataDir(home, { migrate = false, accounts = null } = {}) {
  const target = path.join(resolveStateRoot(), 'companion', accountDirName(home));
  const basename = path.basename(home);
  const legacy = path.join(legacyStateRoot(), 'companion', basename);
  if (migrate && !stateDirOverride() && !fs.existsSync(target) && fs.existsSync(legacy)) {
    const normalize = name => process.platform === 'win32' ? name.toLowerCase() : name;
    const legacyNames = Object.values(accounts ?? {}).map(candidate => {
      try { return normalize(path.basename(resolveCodexHome(candidate))); }
      catch { return normalize(path.basename(candidate)); }
    });
    if (legacyNames.filter(name => name === normalize(basename)).length <= 1) {
      copyLegacyState(legacy, target, true);
    }
  }
  return target;
}

function recentPicksFile({ migrate = false } = {}) {
  const target = path.join(resolveStateRoot(), 'recent-picks.json');
  if (migrate) copyLegacyState(path.join(legacyStateRoot(), 'recent-picks.json'), target, false);
  return target;
}

function readRecentPicks(file, now) {
  try {
    const value = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, picks]) => Array.isArray(picks)).map(([alias, picks]) =>
      [alias, picks.filter(pick => Number.isFinite(pick?.time) && pick.time >= 0 &&
        now - pick.time < 60000 && Object.hasOwn(TIERS, pick.tier))]));
  } catch { return {}; }
}

function recordPick(file, picks) {
  atomicWriteJsonSync(file, picks, { compact: true });
}

function candidateAliases(request, accounts) {
  const aliases = request?.split(',') ?? [];
  if (!aliases.length || aliases.some(alias => !alias || !Object.hasOwn(accounts, alias))) {
    throw new Error(`계정 목록이 잘못됐어요. 사용 가능한 계정: ${Object.keys(accounts).join(', ') || '(없음)'}. 한 개 이상의 별칭을 빈 항목 없이 지정해 주세요.`);
  }
  return [...new Set(aliases)];
}

// Consume each running task at most once, earliest start first, so newer
// reservations cannot steal the only matching task from an older reservation.
function pendingPicks(picks, tasks) {
  const starts = tasks.map(task => new Date(task.startedAt).getTime()).sort((a, b) => a - b);
  return [...picks].sort((a, b) => a.time - b.time).filter(pick => {
    const index = starts.findIndex(start => start >= pick.time - 5000);
    if (index < 0) return true;
    starts.splice(index, 1);
    return false;
  });
}

export async function pickAccount(targets, accounts, tier, {
  dryRun = false, picksFile, readUsage = readServerUsageAsync,
  scan, closeDeadJobs = false, now = Date.now, warn = message => console.error(message),
  acquireLock = acquirePidLock
} = {}) {
  // Network usage lookup can take 20s and must never hold the selection lock.
  const warnings = [];
  let pools;
  try {
    pools = await readUsage({ ...(dryRun ? { cacheFile: null } : {}), warn: warning => warnings.push(warning) });
  } catch (error) {
    warnings.push({ type: 'usage_lookup_failed', source: 'server', reason: diagnosticText(error?.message ?? error) });
    pools = null;
  }
  const usageTime = now();
  const usage = new Map(targets.map(alias => [alias, accountUsage(alias, accounts[alias], pools, usageTime, warnings)]));
  const emptyScan = { tasks: [], closed: [] };
  const warnScan = (alias, error) => {
    warn(`codex-orchestrator: 집계 실패(${alias}): ${String(error?.message ?? error).replace(/[\r\n]+/g, ' ')}`);
  };
  const entries = targets.flatMap(alias => {
    try { return [{ key: alias, dataDir: accountDataDir(resolveCodexHome(accounts[alias])) }]; }
    catch (error) { warnScan(alias, error); return []; }
  });
  let scans = new Map();
  if (scan) {
    scans = new Map(await Promise.all(entries.map(async ({ key, dataDir }) => {
      try { return [key, await scan({ dataDir, close: Boolean(closeDeadJobs) })]; }
      catch (error) { warnScan(key, error); return [key, emptyScan]; }
    })));
  } else {
    try { scans = await scanMultipleRunningTasks(entries, { close: false }); }
    catch (error) { for (const { key } of entries) warnScan(key, error); }
  }

  const defaultPicksFile = picksFile === undefined;
  picksFile ??= recentPicksFile();
  let release;
  if (!dryRun) {
    fs.mkdirSync(path.dirname(picksFile), { recursive: true });
    release = await acquireLock(path.join(path.dirname(picksFile), 'recent-picks.lock'), 30000);
    if (!release) warn('codex-orchestrator: 선택 락 대기 초과, 락 없이 진행');
  }
  try {
    if (!dryRun && defaultPicksFile) recentPicksFile({ migrate: true });
    const timestamp = now();
    const recent = readRecentPicks(picksFile, timestamp);
    const items = targets.map(alias => {
      const result = scans.get(alias) ?? emptyScan;
      if (result.closed.length) warn(`codex-orchestrator: 비정상 종료 job 정리 ${alias}: ${result.closed.map(job => job.jobId).join(', ')}`);
      // Retain absorbed records until expiry: otherwise the same running task
      // could absorb a newer reservation on the next selection.
      const pending = pendingPicks(recent[alias] ?? [], result.tasks);
      const runningTiers = result.tasks.map(task => Object.hasOwn(TIERS, task.tier)
        ? task.tier : (Object.keys(TIERS).find(key => TIERS[key].model === task.model) ?? 'hard'));
      const committed = [...runningTiers, ...pending.map(pick => pick.tier)]
        .reduce((sum, key) => sum + EXPECTED_FIVE_HOUR[key], 0);
      const item = { ...usage.get(alias) };
      // A window may expire while waiting for the selection lock.
      if (item.fiveHourReset !== null && item.fiveHourReset <= timestamp / 1000) item.fiveHourRemaining = 100;
      if (item.weeklyReset !== null && item.weeklyReset <= timestamp / 1000) item.weeklyRemaining = 100;
      const fiveHourNeeded = committed + EXPECTED_FIVE_HOUR[tier];
      const weeklyNeeded = fiveHourNeeded * WEEKLY_PERCENT_PER_FULL_FIVE_HOUR / 100;
      const headroom = Math.floor(item.fiveHourRemaining) - committed;
      const availableWeekly = Math.max(0, item.weeklyRemaining - committed * WEEKLY_PERCENT_PER_FULL_FIVE_HOUR / 100);
      const score = item.weeklyReset === null ? 0 : availableWeekly / Math.max((item.weeklyReset * 1000 - timestamp) / 3600000, 1);
      const fiveHourShort = Math.floor(item.fiveHourRemaining) < fiveHourNeeded;
      // Local records derive remaining quota from 100 minus used quota, which can introduce rounding error at equality.
      const weeklyShort = item.weeklyRemaining + Number.EPSILON * 100 < weeklyNeeded;
      const reasons = [];
      if (fiveHourShort) reasons.push('5시간 잔여 부족');
      if (weeklyShort) reasons.push('주간 잔여 부족');
      return { ...item, fiveHourNeeded, weeklyNeeded, headroom, score, fiveHourShort, weeklyShort, reasons, runningTasks: result.tasks.length, pendingPicks: pending.length };
    });
    const candidates = items.filter(item => !item.reasons.length).sort((a, b) =>
      Number(a.source === 'unknown') - Number(b.source === 'unknown') ||
      b.score - a.score || b.headroom - a.headroom || (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
    if (!candidates.length) {
      const blocked = items.flatMap(item => [
        ...(item.fiveHourShort ? [{ account: item.account, window: '5시간', reset: item.fiveHourReset }] : []),
        ...(item.weeklyShort ? [{ account: item.account, window: '주간', reset: item.weeklyReset }] : [])
      ]).filter(item => Number.isFinite(item.reset)).sort((a, b) => a.reset - b.reset);
      const first = blocked[0];
      throw new Error(`사용 가능한 계정이 없어요. ${items.map(item => `${item.account}: 5시간 ${item.fiveHourRemaining}% (필요 ${item.fiveHourNeeded}%), 주간 ${item.weeklyRemaining}% (필요 ${item.weeklyNeeded}%) (${item.source}) — ${item.reasons.join(', ')}`).join('; ') || '균등 분할 대상 계정이 없어요.'}\n가장 빨리 풀리는 창: ${first ? `${first.account} ${first.window}, ${new Date(first.reset * 1000).toLocaleString()} (로컬 시각)` : '확인 가능한 계정·시각이 없어요.'}${warnings.length ? `\n사용량 조회 경고: ${warnings.map(item => `${item.account ?? 'server'} (${item.source}): ${item.reason}`).join('; ')}` : ''}`);
    }
    const picked = candidates[0];
    if (!dryRun) {
      (recent[picked.account] ??= []).push({ time: timestamp, tier });
      recordPick(picksFile, recent);
    }
    return { account: picked.account, selection: { account: picked.account,
      fiveHourRemaining: picked.fiveHourRemaining, weeklyRemaining: picked.weeklyRemaining, source: picked.source,
      runningTasks: picked.runningTasks, pendingPicks: picked.pendingPicks,
      ...(warnings.length ? { warnings } : {}) } };
  } finally { release?.(); }
}

function selectTaskAccount(opts, accounts) {
  const pool = opts.pool === undefined ? Object.keys(accounts) : candidateAliases(opts.pool, accounts);
  const targets = opts['exclude-orchestrator'] ? excludeOrchestratorAccount(pool, accounts) : pool;
  return pickAccount(targets, accounts, opts.tier, { dryRun: Boolean(opts['dry-run']) });
}

function selectSingleAccount(opts, accounts) {
  if (!opts.account || opts.account.includes(',')) throw new Error('고정 실행과 이어가기·조회에는 --account <별칭> 하나가 필요합니다.');
  const account = candidateAliases(opts.account, accounts)[0];
  return { account, selection: { account } };
}

function resolveCodexHome(selected) {
  if (!path.isAbsolute(selected) || !fs.statSync(selected).isDirectory()) throw new Error('Codex home must be an existing absolute directory.');
  return fs.realpathSync.native(selected);
}

function withModel(args, tier, values) {
  if (tier === undefined || args[0] !== 'task') return args;
  const defaults = [];
  if (values.model === undefined) defaults.push('--model', TIERS[tier].model);
  if (values.effort === undefined) defaults.push('--effort', TIERS[tier].effort);
  return [args[0], ...defaults, ...args.slice(1)];
}

function resolveTaskSchema(raw, cwd) {
  if (raw === undefined) return null;
  const resolved = resolveSchemaPath(raw, cwd);
  loadSchema(resolved.path);
  return resolved;
}

function taskExecutionOptions(values, tier) {
  const model = (values.model ?? TIERS[tier]?.model)?.trim() || null;
  const effort = (values.effort ?? TIERS[tier]?.effort)?.trim().toLowerCase() || null;
  return { model, effort, modelSource: model === null ? 'task-default' : 'forwarded',
    effortSource: effort === null ? 'task-default' : 'forwarded' };
}

function taskPermissions(command, { danger = false, write = false }) {
  if (danger && write) throw new Error('Choose either --danger or --write, not both.');
  return { danger, sandbox: command === 'task' ? (danger ? 'danger-full-access' : write ? 'workspace-write' : 'read-only') : null };
}

function jobSessionId(override) {
  const owner = override?.trim() || process.env.CODEX_SESSION_ID?.trim();
  return owner ? `codex-orchestrator-${owner}` : '';
}

function stripDetachArgs(rawArgv) {
  const [command, ...rest] = rawArgv;
  const out = [command];
  const cliValues = new Set(CLI_OPTIONS[command].values.map(name => `--${name}`));
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const key = equals < 0 ? arg : arg.slice(0, equals);
    if (key === '--detach') continue;
    if (key === '--log-file') {
      if (equals < 0) i++;
      continue;
    }
    out.push(arg);
    if (cliValues.has(key) && equals < 0 && i + 1 < rest.length) {
      out.push(rest[++i]);
      continue;
    }
    const option = companionOption(command, arg);
    if (option?.takesValue && !option.inline && i + 1 < rest.length) {
      out.push(rest[++i]);
    }
  }
  return out;
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const { opts, args } = parse(rawArgv);
  const command = args[0];
  const { values, booleans, tokens } = parseCompanionOptions(command, args);
  const newTask = command === 'task' && values.resume === undefined && !booleans['resume-last'];
  const wantsJson = Boolean(booleans.json);
  if (args[0] === 'help') {
    if (args.length > 2) throw new Error('Use help [command] with at most one command.');
    usage(args[1]);
    return;
  }
  if (args[0] === 'watch') {
    if (args.length !== 1 + tokens.length) {
      throw new Error('watch does not accept positional arguments.');
    }
    if (!opts['log-file']) throw new Error('watch requires --log-file <path>.');
    const result = await watchDetachedTask({
      pid: opts.pid !== undefined ? Number(opts.pid) : undefined,
      logFile: opts['log-file'],
      metaFile: opts['meta-file'],
      pollIntervalMs: opts['poll-interval-ms'] !== undefined ? Number(opts['poll-interval-ms']) : undefined,
      timeoutMs: opts['timeout-ms'] !== undefined ? Number(opts['timeout-ms']) : undefined,
      silenceTimeoutMs: opts['silence-timeout-ms'] !== undefined ? Number(opts['silence-timeout-ms']) : undefined,
      wakeOnAlert: Boolean(opts['wake-on-alert']),
      wrapper: WRAPPER_PATH,
      json: wantsJson
    });
    process.exitCode = result.exitCode;
    return;
  }
  if (opts['log-file'] !== undefined && !opts.detach) {
    throw new Error('--log-file on task requires --detach.');
  }
  if (opts.tier !== undefined && !Object.hasOwn(TIERS, opts.tier)) throw new Error('Unknown tier. Use hard, normal, or light.');
  if (opts.account !== undefined && opts.pool !== undefined) throw new Error('Choose either --account or --pool.');
  if (opts.account !== undefined && opts['exclude-orchestrator']) throw new Error('--account cannot combine with --exclude-orchestrator.');
  if (opts['exclude-orchestrator'] && !newTask) {
    throw new Error('--exclude-orchestrator requires a new task; it cannot be used for resume or single-account commands.');
  }
  if (args[0] === 'list-accounts' && args.length > 1) throw new Error('list-accounts does not accept arguments.');
  const sessionId = jobSessionId(opts.owner);
  const accounts = loadAccounts();
  if (args[0] === 'list-accounts') { console.log(JSON.stringify({ accounts }, null, 2)); return; }
  if (command === 'gc') {
    if (args.length !== 1 + tokens.length) throw new Error('gc does not accept positional arguments.');
    const targets = opts.account !== undefined ? [selectSingleAccount(opts, accounts).account]
      : opts.pool !== undefined ? candidateAliases(opts.pool, accounts) : Object.keys(accounts);
    const entries = targets.map(alias => ({
      key: alias,
      dataDir: accountDataDir(resolveCodexHome(accounts[alias]), { migrate: true, accounts })
    }));
    const results = Object.fromEntries(await scanMultipleRunningTasks(entries, { close: true }));
    if (wantsJson) console.log(JSON.stringify({ results }, null, 2));
    else for (const [alias, { closed, tasks }] of Object.entries(results)) {
      console.log(alias + ': closed ' + closed.length + ' job(s), ' + tasks.length + ' running.');
    }
    return;
  }
  if (newTask && opts.tier === undefined) throw new Error('New tasks require --tier hard, normal, or light.');
  const permissions = taskPermissions(command, booleans);
  const forwarded = withModel(args, opts.tier, values);
  const publicArgs = [...forwarded];
  const resolvedCwd = path.resolve(values.cwd ?? process.cwd());
  const taskSchema = resolveTaskSchema(values.schema, resolvedCwd);
  const executionOptions = command === 'task' ? taskExecutionOptions(values, opts.tier) : null;
  const script = fileURLToPath(new URL('../vendor/codex-companion/scripts/codex-companion.mjs', import.meta.url));
  if (!fs.existsSync(script)) throw new Error(`Skill folder is incomplete: bundled codex-companion is missing: ${script}`);
  if (opts.detach && !opts['dry-run']) {
    if (opts.account !== undefined || !newTask) selectSingleAccount(opts, accounts);
    else if (opts.pool !== undefined) candidateAliases(opts.pool, accounts);
    const resolvedLog = path.resolve(opts['log-file'] || defaultLogFile());
    const launched = await launchDetachedTask({
      wrapper: WRAPPER_PATH,
      argv: stripDetachArgs(rawArgv),
      cwd: process.cwd(),
      logFile: resolvedLog,
      metaFile: deriveMetaFile(resolvedLog),
      stateRoot: resolveStateRoot()
    });
    console.log(JSON.stringify(launched, null, 2));
    return;
  }
  const { account, selection } = opts.account === undefined && newTask ? await selectTaskAccount(opts, accounts) : selectSingleAccount(opts, accounts);
  const home = resolveCodexHome(accounts[account]);
  if (selection) selection.codexHome = home;
  if (selection && args[0] === 'task') Object.assign(selection, executionOptions);
  const endpoint = `pipe:\\\\.\\pipe\\codex-orchestrator-no-broker-${randomUUID()}`;
  // 계정별 상태와 broker 우회 환경은 직접 실행하는 companion에 전달한다.
  const dataDir = accountDataDir(home, { migrate: !opts['dry-run'], accounts });
  const reference = resolveTaskReference(forwarded, dataDir, resolvedCwd, sessionId);
  const resumeOptions = args[0] === 'task' ? [
    ...(permissions.danger ? ['--danger'] : permissions.sandbox === 'workspace-write' ? ['--write'] : []),
    ...['model', 'effort'].flatMap(key => selection?.[key] ? [`--${key}`, selection[key]] : []),
    ...(taskSchema ? ['--schema', taskSchema.raw] : [])
  ] : [];
  if (selection && args[0] !== 'task' && reference?.taskId) {
    selection.taskId = reference.taskId;
    selection.commands = taskCommands({ ...selection, wrapper: WRAPPER_PATH, cwd: resolvedCwd }, reference.taskId, resumeOptions);
  }
  const overrides = {
    CODEX_HOME: home,
    CODEX_COMPANION_APP_SERVER_ENDPOINT: endpoint,
    CODEX_COMPANION_SESSION_ID: sessionId,
    CODEX_COMPANION_DATA_DIR: dataDir,
    CLAUDE_PLUGIN_DATA: dataDir,
    // Git Bash 아래에서 companion은 명령을 bash로 실행하고, MSYS 경로 변환이
    // `taskkill /PID`를 파일 경로로 바꿔 cancel을 깨뜨린다.
    MSYS_NO_PATHCONV: '1',
    MSYS2_ARG_CONV_EXCL: '*'
  };
  if (opts['dry-run']) {
    const detachedPreview = opts.detach ? {
      detached: true,
      logFile: path.resolve(opts['log-file'] || defaultLogFile())
    } : {};
    console.log(JSON.stringify({ account: account ?? null, ...(selection ? { selection } : {}), ...detachedPreview, script, args: publicArgs,
      ...(taskSchema ? { schema: taskSchema } : {}),
      sandbox: permissions.sandbox, approvalPolicy: permissions.sandbox ? 'never' : null,
      dangerScope: permissions.danger ? 'Worker sandbox unrestricted for this call; commands and writes can reach outside the workspace. Parent/OS permissions remain in force.' : null,
      cwd: process.cwd(), env: overrides }, null, 2));
    return;
  }
  if (args[0] === 'task') {
    overrides.CODEX_ORCHESTRATOR_MONITOR = fileURLToPath(new URL('./task-monitor.mjs', import.meta.url));
    overrides.CODEX_ORCHESTRATOR_SCHEMA_VALIDATOR = fileURLToPath(new URL('./schema-validator.mjs', import.meta.url));
    if (!opts['no-protocol'] && fs.existsSync(WORKER_PROTOCOL_FILE)) {
      overrides.CODEX_ORCHESTRATOR_WORKER_PROTOCOL_FILE = WORKER_PROTOCOL_FILE;
    }
    overrides.CODEX_ORCHESTRATOR_CONTEXT = JSON.stringify({
      account, codexHome: home, wrapper: WRAPPER_PATH,
      cwd: resolvedCwd,
      tier: opts.tier ?? null, ...executionOptions, selection, resumeOptions, taskId: reference?.taskId ?? null
    });
  }
  if (selection) {
    console.error(JSON.stringify({ orchestratorSelection: selection }));
  }
  // Preserve inline values containing '=' across the vendor's argument parser.
  const executionArgs = [];
  for (let i = 0; i < forwarded.length; i++) {
    const option = i ? companionOption(forwarded[0], forwarded[i]) : null;
    if (option?.name === 'json') continue;
    if (option?.name === 'schema' && taskSchema) {
      executionArgs.push('--schema', taskSchema.path);
      if (!option.inline) i++;
      continue;
    }
    if (option?.takesValue && option.inline && option.value.includes('=')) {
      executionArgs.push('--' + option.name, option.value);
      continue;
    }
    executionArgs.push(forwarded[i]);
    if (option?.takesValue && !option.inline) executionArgs.push(forwarded[++i]);
  }
  executionArgs.push('--json');
  let stdout = '';
  let stderrPending = '';
  const workspaceStateDir = resolveWorkspaceStateDir(dataDir, resolvedCwd);
  let cachedJobs;
  let jobsReadAt = 0;
  const knownJobs = ({ fresh = false } = {}) => {
    if (!fresh && cachedJobs && Date.now() - jobsReadAt < 1000) return cachedJobs;
    cachedJobs = readWorkspaceJobsFromDir(workspaceStateDir);
    jobsReadAt = Date.now();
    return cachedJobs;
  };
  let observedTaskId;
  // Keep failure diagnostics separate from the worker's final message.
  const reportTaskFailure = (exitCode, payload, fallbackMessage) => {
    const taskId = payload?.taskId ?? reference?.taskId ?? observedTaskId ?? null;
    let job;
    try {
      job = knownJobs({ fresh: true })
        .filter(candidate => taskId && (candidate.threadId ?? candidate.targetThreadId) === taskId)
        .sort((a, b) => String(b.createdAt ?? b.startedAt ?? '').localeCompare(String(a.createdAt ?? a.startedAt ?? '')))[0];
    } catch { /* A failure notice can still be emitted without job state. */ }
    if (!taskFailed({ exitCode, payload, job })) return;
    const identity = { account, cwd: resolvedCwd, codexHome: home, wrapper: WRAPPER_PATH, pid: process.pid };
    const message = fallbackMessage ? (readFailureMessage(job?.logFile) ?? fallbackMessage) : undefined;
    try { process.stderr.write(JSON.stringify(failureNotice({ identity, taskId, resumeOptions, exitCode, payload, job, message })) + '\n'); }
    catch { /* Best effort. */ }
  };
  const env = { ...process.env, ...overrides };
  if (opts['no-protocol']) delete env.CODEX_ORCHESTRATOR_WORKER_PROTOCOL_FILE;
  const child = spawn(process.execPath, [script, ...executionArgs], {
    env, detached: process.platform !== 'win32', stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  const writeDiagnostic = line => {
    try {
      const diagnostic = publicPayload(JSON.parse(stripBom(line)), knownJobs(), reference?.taskId);
      observedTaskId ??= diagnostic?.orchestratorProgress?.taskId ?? diagnostic?.orchestratorSelection?.taskId ??
        diagnostic?.orchestratorWarning?.taskId;
      process.stderr.write(JSON.stringify(diagnostic) + '\n');
    }
    catch { process.stderr.write(line + '\n'); }
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrPending += chunk;
    let newline;
    while ((newline = stderrPending.indexOf('\n')) >= 0) {
      writeDiagnostic(stderrPending.slice(0, newline));
      stderrPending = stderrPending.slice(newline + 1);
    }
  });
  const signals = ['SIGINT', 'SIGTERM'];
  const handlers = signals.map(signal => {
    const handler = () => { if (child.exitCode === null) terminateChildTree(child, signal); };
    process.on(signal, handler);
    return handler;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      const childExitCode = code ?? signalExitCode(signal, 1);
      try {
        if (stderrPending) writeDiagnostic(stderrPending);
        if (stdout.trim() || childExitCode === 0) {
          const payload = publicPayload(JSON.parse(stripBom(stdout)), knownJobs({ fresh: true }), reference?.taskId, { status: args[0] === 'status' });
          process.stdout.write(wantsJson ? JSON.stringify(payload, null, 2) + '\n' : renderPublicOutput(args[0], payload));
          if (args[0] === 'task') reportTaskFailure(childExitCode, payload);
        } else if (args[0] === 'task') reportTaskFailure(childExitCode, null);
      } catch (parseError) {
        const reason = parseError instanceof Error ? parseError.message : String(parseError);
        const excerpt = stdout.length <= 4096 ? stdout :
          stdout.slice(0, 2048) + '\n... [truncated ' + (stdout.length - 4096) + ' chars] ...\n' + stdout.slice(-2048);
        process.stderr.write('codex-orchestrator: Could not read structured task output (' + reason + ').\n' + excerpt + '\n');
        const effectiveCode = typeof code === 'number' && code !== 0 ? code : signalExitCode(signal, 1);
        if (command === 'task') reportTaskFailure(effectiveCode, null, 'Could not read structured task output: ' + reason);
        process.exitCode = effectiveCode;
        resolve();
        return;
      }
      process.exitCode = childExitCode;
      resolve();
    });
  }).finally(() => {
    signals.forEach((signal, i) => process.removeListener(signal, handlers[i]));
  });
}

if (isEntrypoint(import.meta.url)) main().catch(error => {
  console.error(`codex-orchestrator: ${error.message}`);
  process.exitCode = 1;
});
