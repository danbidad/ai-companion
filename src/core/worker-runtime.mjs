import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROTOCOL_FILE, EVENT_TYPES, FAILURE_TYPES, TASK_STATUS, TERMINAL_STATUSES, makeEvent
} from '../contracts.mjs';
import { signalExitCode, stripBom } from '../utils/fs.mjs';
import { getProcessCreationTime, isProcessAlive, matchesCreationTime, terminateProcessTree } from '../utils/process.mjs';
import { loadConfig, resolveExecutionPlan, resolveHomeDir } from './config.mjs';
import {
  accountHomeFor, hasAccountProfiles, hasQuotaReserve, isAccountDisabled, resolveEffectiveAccounts, selectAccount
} from './account-router.mjs';
import { buildRepairPrompt, buildSchemaInstruction, loadSchema, resolveSchemaPath, validateStructuredOutput } from './schema-validator.mjs';
import {
  addRunPrompt, appendEvent, appendRawLog, createTask, readRawLog, readResult, readTask, taskDir,
  terminalMetaPatch, updateTaskMeta, writeResult
} from './store.mjs';
import { createWatchdog } from './watchdog.mjs';

const executing = new Map();
const runKey = (homeDir, taskId, runNumber) => path.resolve(taskDir(homeDir, taskId)) + ':' + runNumber;

function serializable(value) {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? null : JSON.parse(json);
  } catch {
    return null;
  }
}

export function buildEffectivePrompt({
  promptText, runNumber = 1, roleInstructions, schemaObj, noProtocol = false, protocolFile = DEFAULT_PROTOCOL_FILE
}) {
  const parts = [];
  if (runNumber === 1) {
    if (!noProtocol) parts.push(stripBom(fs.readFileSync(protocolFile, 'utf8')).trim());
    if (roleInstructions) parts.push(String(roleInstructions).trim());
  }
  if (schemaObj) parts.push(buildSchemaInstruction(schemaObj));
  parts.push(promptText);
  return parts.filter(Boolean).join('\n\n');
}

export function prepareNewTask({ promptText, plan, homeDir = resolveHomeDir(), owner = null }) {
  return createTask({ ...plan, owner }, promptText, { homeDir });
}

export function prepareResumeTask(taskId, {
  overrides = {}, homeDir = resolveHomeDir(), config = loadConfig({ homeDir })
}) {
  return updateTaskMeta(taskId, meta => {
    if (!TERMINAL_STATUSES.has(meta.status)) throw new Error('Task is still active: ' + taskId);
    const role = overrides.role === undefined ? meta.role : overrides.role;
    const sameAccount = overrides.account === undefined || overrides.account === meta.account;
    const candidate = {
      agent: meta.agent, account: meta.account, model: meta.model, effort: meta.effort, sandbox: meta.sandbox,
      cwd: meta.cwd, schema: meta.schema, pool: meta.pool, exclude: meta.exclude, excludeOrchestrator: meta.excludeOrchestrator,
      noProtocol: meta.noProtocol,
      ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined))
    };
    // Existing sessions may refer to a role removed from the current config.
    const plan = resolveExecutionPlan({
      ...candidate, config,
      role: role && Object.hasOwn(config.roles ?? {}, role) ? role : null,
      pool: candidate.account ? null : candidate.pool,
      exclude: candidate.account ? null : candidate.exclude,
      excludeOrchestrator: candidate.account ? false : candidate.excludeOrchestrator
    });
    if (overrides.account != null && (overrides.pool != null || overrides.exclude != null || overrides.excludeOrchestrator)) {
      throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
    }
    const runCount = meta.runCount + 1;
    const originalRun = meta.runs.find(run => run.run === 1);
    const originalPrompt = stripBom(fs.readFileSync(
      path.join(taskDir(homeDir, taskId), path.basename(originalRun.promptFile)), 'utf8'
    ));
    const promptText = [
      'Continue the existing task. Use any saved conversation and inspect the current workspace and available results to establish what already finished.',
      'Verify the outcome of any interrupted operation before retrying it. Avoid repeating completed work and continue from the last verified state.',
      'If the task is already complete, report its outcome. If you cannot continue, report the blocker and what remains.',
      'Original task request:\n' + originalPrompt
    ].join('\n\n');
    const promptFile = path.basename(addRunPrompt(taskId, runCount, promptText, { homeDir }));
    const startedAt = new Date().toISOString();
    return {
      ...plan,
      role,
      account: candidate.account === undefined ? plan.account : candidate.account,
      model: candidate.model === undefined ? plan.model : candidate.model,
      effort: candidate.effort === undefined ? plan.effort : candidate.effort,
      quotaCost5h: overrides.quotaCost5h ?? meta.quotaCost5h ?? plan.quotaCost5h,
      instructions: overrides.instructions ?? meta.instructions ?? plan.instructions,
      schemaPath: overrides.schemaPath !== undefined ? overrides.schemaPath
        : overrides.schema !== undefined ? null : meta.schemaPath,
      accountHome: sameAccount && candidate.agent === meta.agent ? meta.accountHome : null,
      agentSessionId: overrides.agentSessionId === undefined ? meta.agentSessionId : overrides.agentSessionId,
      selection: sameAccount && candidate.agent === meta.agent ? meta.selection : null,
      status: TASK_STATUS.STARTING, phase: TASK_STATUS.STARTING, pid: null, pidCreatedAt: null,
      startedAt: null, completedAt: null, exitCode: null, errorMessage: null, lastMessage: null,
      progress: null, warningCount: 0, lastWarning: null, runCount,
      runs: [...meta.runs, { run: runCount, promptFile, startedAt, status: TASK_STATUS.STARTING,
        completedAt: null, exitCode: null }]
    };
  }, { homeDir });
}

function commonFailure(failure) {
  const detail = [failure.message, failure.code, failure.rawInfo, failure.rawLog]
    .map(value => typeof value === 'object' ? JSON.stringify(value) : value).join('\n');
  let type = FAILURE_TYPES.WORKER_FAILED;
  if (/usage[ _-]?limit|quota[ _-]?exceeded|insufficient_quota|no available accounts|hit your .*limit/i.test(detail)) {
    type = FAILURE_TYPES.USAGE_LIMIT;
  } else if (failure.httpStatus === 429 || /rate[ _-]?limit|too many requests|\b429\b/i.test(detail)) {
    type = FAILURE_TYPES.RATE_LIMIT;
  } else if ([401, 403].includes(failure.httpStatus)
    || /unauthorized|forbidden|auth(?:entication)?[ _-]?(?:error|failed|required)|invalid[ _-]?(?:api[ _-]?key|token)|not logged in/i.test(detail)) {
    type = FAILURE_TYPES.AUTH_ERROR;
  }
  return {
    type, usageLimit: type === FAILURE_TYPES.USAGE_LIMIT, retryable: type === FAILURE_TYPES.RATE_LIMIT,
    action: type === FAILURE_TYPES.USAGE_LIMIT ? 'retry_with_other_account' : 'report_to_orchestrator'
  };
}

function notify(callback, arg) {
  try {
    callback?.(arg);
  } catch {
    // Observers cannot invalidate persisted worker state.
  }
}

export async function runTaskWorker(taskId, {
  homeDir = resolveHomeDir(), runNumber, promptText, registry, config = loadConfig({ homeDir }),
  onEvent, onRawLog, exitFn
}) {
  const options = { homeDir };
  const initial = readTask(taskId, options);
  if (!initial) throw new Error('Task not found: ' + taskId);
  runNumber ??= initial.runCount;
  const key = runKey(homeDir, taskId, runNumber);
  const pidCreatedAt = initial.pid === process.pid && initial.pidCreatedAt
    ? initial.pidCreatedAt : getProcessCreationTime(process.pid);
  let claimed = false;
  let meta = updateTaskMeta(taskId, current => {
    if (current.runCount !== runNumber) throw new Error('Task run is no longer current: ' + taskId + ' run ' + runNumber);
    if (TERMINAL_STATUSES.has(current.status)) return null;
    if (current.status !== TASK_STATUS.STARTING || (current.pid && current.pid !== process.pid)) {
      throw new Error('Task run already has a worker: ' + taskId + ' run ' + runNumber);
    }
    claimed = true;
    const startedAt = new Date().toISOString();
    return {
      status: TASK_STATUS.RUNNING, phase: TASK_STATUS.RUNNING, startedAt, pid: process.pid, pidCreatedAt,
      runs: current.runs.map(run => run.run === runNumber ? { ...run, status: TASK_STATUS.RUNNING, startedAt } : run)
    };
  }, options);
  if (!claimed) return readResult(taskId, options);

  const controller = new AbortController();
  executing.set(key, controller);
  let signalName;
  const signals = ['SIGINT', 'SIGTERM'].map(name => [name, () => {
    signalName ??= name;
    controller.abort(new Error('Worker interrupted by ' + name));
  }]);
  for (const [name, handler] of signals) process.on(name, handler);

  let adapter;
  let watchdog;
  let output;
  let validation;
  let failure;
  let repairAttempted = false;
  let sessionId = meta.agentSessionId;

  function persistEvent(event) {
    const normalized = appendEvent(taskId, { ...event, run: runNumber }, options);
    notify(onEvent, normalized);
    return normalized;
  }
  function bindSession(value) {
    if (!value || value === sessionId) return;
    sessionId = value;
    persistEvent(makeEvent(EVENT_TYPES.SESSION_BOUND, taskId, { sessionId }, runNumber));
  }
  function logRaw(line) {
    appendRawLog(taskId, line, options);
    notify(onRawLog, line);
  }
  function emit(event) {
    if (controller.signal.aborted) return;
    if (event.type === EVENT_TYPES.PROGRESS_REPORT && watchdog && watchdog.report(event.text)) return;
    if (event.type === EVENT_TYPES.SESSION_BOUND && event.sessionId) sessionId = event.sessionId;
    watchdog?.touch(event.phase ?? event.type, event.label ?? event.summary ?? event.tool);
    persistEvent(event);
  }

  try {
    adapter = registry.get(meta.agent);
    if (!adapter) throw new Error('No adapter registered for agent: ' + meta.agent);
    if (meta.account && isAccountDisabled(config, meta.agent, meta.account)) {
      throw new Error('Disabled account for ' + meta.agent + ': ' + meta.account);
    }
    const accounts = resolveEffectiveAccounts({ agentId: meta.agent, adapter, config });
    const routing = { agentId: meta.agent, adapter, config, homeDir, taskId, runNumber, quotaCost5h: meta.quotaCost5h };
    if (!meta.account && adapter.capabilities?.multiAccount && hasAccountProfiles(config, meta.agent, accounts)) {
      const selected = await selectAccount({
        ...routing, accounts, pool: meta.pool, exclude: meta.exclude, excludeOrchestrator: meta.excludeOrchestrator
      });
      controller.signal.throwIfAborted();
      meta = updateTaskMeta(taskId, current => current.status === TASK_STATUS.RUNNING && current.runCount === runNumber
        ? { account: selected.account, accountHome: selected.accountHome, selection: selected.selection } : null, options);
      if (meta.status !== TASK_STATUS.RUNNING || meta.runCount !== runNumber) {
        throw new Error('Task stopped during account selection.');
      }
      persistEvent(makeEvent(EVENT_TYPES.AGENT_SELECTED, taskId, {
        agent: meta.agent, account: meta.account, selection: selected.selection
      }, runNumber));
    }
    const configuredAccount = meta.account && Object.hasOwn(accounts, meta.account) ? accounts[meta.account] : null;
    const accountHome = meta.accountHome ?? accountHomeFor(configuredAccount);
    if (initial.account && hasQuotaReserve(configuredAccount)) {
      await selectAccount({ ...routing, accounts: { [meta.account]: { ...configuredAccount, home: accountHome } } });
      controller.signal.throwIfAborted();
    }
    if (meta.account && !accountHome && !configuredAccount && Object.keys(accounts).length) {
      throw new Error('Unknown account for ' + meta.agent + ': ' + meta.account);
    }
    const schemaPath = meta.schemaPath ?? (meta.schema ? resolveSchemaPath(meta.schema, meta.cwd, options).path : null);
    const schema = schemaPath ? loadSchema(schemaPath) : null;
    if (accountHome !== meta.accountHome || schemaPath !== meta.schemaPath) {
      updateTaskMeta(taskId, current => current.status === TASK_STATUS.RUNNING && current.runCount === runNumber
        ? { accountHome, schemaPath } : null, options);
    }

    persistEvent(makeEvent(runNumber === 1 ? EVENT_TYPES.TASK_STARTED : EVENT_TYPES.TASK_RESUMED, taskId, {
      agent: meta.agent, account: meta.account, model: meta.model, sessionId
    }, runNumber));
    const forceExit = exitFn ?? (process.argv[2] === '__worker' ? process.exit : null);
    watchdog = createWatchdog({
      taskId, runNumber,
      config: forceExit ? config : { ...(config.watchdog ?? config), exitGraceMs: -1 },
      onWarning: persistEvent,
      onProgress: persistEvent,
      onForceExit: forceExit ? () => forceExit(readResult(taskId, options)?.exitCode ?? 1) : undefined
    });

    const run = meta.runs.find(entry => entry.run === runNumber);
    promptText ??= stripBom(fs.readFileSync(path.join(taskDir(homeDir, taskId), path.basename(run.promptFile)), 'utf8'));
    const prompt = buildEffectivePrompt({
      promptText, runNumber, roleInstructions: meta.instructions ?? config.roles?.[meta.role]?.instructions,
      schemaObj: schema, noProtocol: meta.noProtocol
    });
    const env = accountHome && adapter.resolveAccountEnv
      ? adapter.resolveAccountEnv({ ...(typeof configuredAccount === 'object' ? configuredAccount : {}), alias: meta.account, home: accountHome })
      : {};
    const context = {
      taskId, runNumber, cwd: meta.cwd, model: meta.model, effort: meta.effort, sandbox: meta.sandbox,
      schema, schemaPath, account: meta.account, accountHome, env, signal: controller.signal, emit, logRaw
    };
    async function execute(turnPrompt) {
      controller.signal.throwIfAborted();
      watchdog.touch('running', 'Executing adapter turn');
      const turn = await adapter.execute({ ...context, prompt: turnPrompt, sessionId });
      controller.signal.throwIfAborted();
      if (!turn || !Number.isInteger(turn.exitCode)) throw new Error('Adapter returned an invalid execution result.');
      bindSession(turn.sessionId);
      return turn;
    }

    output = await execute(prompt);
    if (schema && output.exitCode === 0 && !output.failure) {
      validation = validateStructuredOutput(output.rawOutput, schema);
      if (!validation.valid && adapter.capabilities?.resume && sessionId) {
        repairAttempted = true;
        output = await execute(buildRepairPrompt(output.rawOutput, validation.error, schema));
        if (output.exitCode === 0 && !output.failure) validation = validateStructuredOutput(output.rawOutput, schema);
      }
    }
    if (output.exitCode !== 0 || output.failure) {
      failure = { ...output.failure, message: output.failure?.message ?? 'Adapter exited with code ' + output.exitCode };
    } else if (validation && !validation.valid) {
      failure = { message: validation.error, code: 'invalid_structured_output' };
    }
  } catch (error) {
    failure = { message: error instanceof Error ? error.message : String(error), code: error?.code,
      httpStatus: error?.httpStatus ?? error?.status, rawInfo: error?.rawInfo };
  }

  try {
    let status = failure ? TASK_STATUS.FAILED : TASK_STATUS.COMPLETED;
    let exitCode = failure ? output?.exitCode || 1 : 0;
    let classified = null;
    if (controller.signal.aborted) {
      status = TASK_STATUS.CANCELLED;
      exitCode = signalExitCode(signalName ?? 'SIGTERM', 130);
      failure = { message: controller.signal.reason?.message ?? 'Task cancelled.' };
    } else if (failure) {
      const info = { ...failure, rawLog: readRawLog(taskId, { homeDir, maxBytes: 64 * 1024 }) };
      try {
        classified = adapter?.classifyFailure?.(info);
      } catch {
        // Fall back to the shared classifier if the adapter classifier fails.
      }
      if (!Object.values(FAILURE_TYPES).includes(classified?.type)) {
        classified = commonFailure({ ...info, rawInfo: serializable(info.rawInfo) });
      }
    }

    let finishingEvent;
    let result;
    updateTaskMeta(taskId, current => {
      if (current.runCount !== runNumber || TERMINAL_STATUSES.has(current.status)) return null;
      const completedAt = new Date().toISOString();
      const errorMessage = classified?.message ?? failure?.message ?? null;
      result = {
        taskId, runNumber, status, exitCode, completedAt, sessionId,
        rawOutput: output?.rawOutput ?? '', structuredOutput: validation?.valid ? validation.parsed : null,
        metadata: serializable(output?.metadata), repairAttempted, errorMessage,
        failure: classified ? { ...serializable(failure), ...serializable(classified),
          type: classified.type, message: errorMessage } : null
      };
      writeResult(taskId, result, options);
      const type = status === TASK_STATUS.COMPLETED ? EVENT_TYPES.TASK_COMPLETED
        : status === TASK_STATUS.CANCELLED ? EVENT_TYPES.TASK_CANCELLED : EVENT_TYPES.TASK_FAILED;
      finishingEvent = appendEvent(taskId, makeEvent(type, taskId, {
        exitCode, message: errorMessage, ...(classified ? { failureType: classified.type, failure: result.failure } : {})
      }, runNumber), { ...options, syncMeta: false });
      return terminalMetaPatch(current, status, exitCode, errorMessage, completedAt);
    }, options);
    if (finishingEvent) notify(onEvent, finishingEvent);
    return result ?? readResult(taskId, options);
  } finally {
    for (const [name, handler] of signals) process.removeListener(name, handler);
    executing.delete(key);
    watchdog?.stop();
  }
}

export function cancelTask(taskId, { homeDir = resolveHomeDir(), reason = 'Cancelled by user' } = {}) {
  const options = { homeDir };
  let cancelled;
  const meta = updateTaskMeta(taskId, current => {
    if (TERMINAL_STATUSES.has(current.status)) return null;
    cancelled = current;
    const completedAt = new Date().toISOString();
    const exitCode = signalExitCode('SIGTERM', 130);
    writeResult(taskId, {
      taskId, runNumber: current.runCount, status: TASK_STATUS.CANCELLED, exitCode,
      completedAt, sessionId: current.agentSessionId, errorMessage: reason
    }, options);
    appendEvent(taskId, makeEvent(EVENT_TYPES.TASK_CANCELLED, taskId, { reason, exitCode }, current.runCount),
      { ...options, syncMeta: false });
    return terminalMetaPatch(current, TASK_STATUS.CANCELLED, exitCode, reason, completedAt);
  }, options);

  if (cancelled) {
    executing.get(runKey(homeDir, taskId, cancelled.runCount))?.abort(new Error(reason));
    if (cancelled.pid !== process.pid && isProcessAlive(cancelled.pid)
      && (!cancelled.pidCreatedAt || matchesCreationTime(getProcessCreationTime(cancelled.pid), cancelled.pidCreatedAt))) {
      terminateProcessTree(cancelled.pid);
    }
  }
  return meta;
}
