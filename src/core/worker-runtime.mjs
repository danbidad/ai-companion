import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROTOCOL_FILE, DEFAULT_WATCHDOG, REPORT_GUIDE_FILE, NO_DELEGATION_FILE, EVENT_TYPES, FAILURE_TYPES, TASK_STATUS, TERMINAL_STATUSES, WARNING_TYPES, isToolEvent, makeEvent
} from '../contracts.mjs';
import { signalExitCode, stripBom } from '../utils/fs.mjs';
import { getProcessCreationTime, isProcessAlive, matchesCreationTime, terminateProcessTree } from '../utils/process.mjs';
import { loadConfig, resolveExecutionPlan, resolveHomeDir } from './config.mjs';
import {
  accountAuthModeFor, accountHomeFor, accountIdentityKey, hasAccountProfiles, hasQuotaReserve, isAccountDisabled, matchingAccountHomes, resolveEffectiveAccounts, selectAccount
} from './account-router.mjs';
import { resolveStartupReplacement } from './execution-plan.mjs';
import { buildReportRepairPrompt, parseReportFrontmatter } from './report.mjs';
import { launchDetachedKeepAlive } from './detached-runner.mjs';
import { stopKeepAlive, waitForKeepAlivePingSync } from './keepalive.mjs';
import { ensureResultDocSaved, ensureSession, resolveResultDocPath, touchSessionActivity } from './sessions.mjs';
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

const WORKER_IDENTITY_LINE = '너는 aic가 호출한 작업자다(메인 세션 아님). 사용자가 아니라 호출한 에이전트에게 보고한다.';

export function buildStartupProbePrompt() {
  return '[startup-probe] Liveness check only. Do not read files or run commands. Reply with only PONG.';
}

export function buildEffectivePrompt({
  promptText, runNumber = 1, roleInstructions, noProtocol = false, protocolFile = DEFAULT_PROTOCOL_FILE,
  reportGuideFile = REPORT_GUIDE_FILE, noDelegation = false, noDelegationFile = NO_DELEGATION_FILE
}) {
  const parts = [];
  if (runNumber === 1) {
    if (!noProtocol) {
      parts.push(WORKER_IDENTITY_LINE);
      parts.push(stripBom(fs.readFileSync(protocolFile, 'utf8')).trim());
      parts.push(stripBom(fs.readFileSync(reportGuideFile, 'utf8')).trim());
    }
    if (roleInstructions) parts.push(String(roleInstructions).trim());
  }
  // Repeated on every run: a resume on another account starts a fresh session without the first-run prefix.
  if (noDelegation) parts.push(stripBom(fs.readFileSync(noDelegationFile, 'utf8')).trim());
  parts.push(promptText);
  return parts.filter(Boolean).join('\n\n');
}

export function prepareNewTask({ promptText, plan, homeDir = resolveHomeDir(), owner = null }) {
  const created = createTask({ ...plan, owner }, promptText, { homeDir });
  if (created.session) touchSessionActivity(created.session, { homeDir });
  return created;
}

export function prepareResumeTask(taskId, {
  promptText: customPrompt = null, overrides = {}, homeDir = resolveHomeDir(), config = loadConfig({ homeDir })
}) {
  // Wait briefly if a background cache keep-alive ping is finishing on this task's session.
  waitForKeepAlivePingSync(taskId, { homeDir, timeoutMs: 20_000 });
  const resumed = updateTaskMeta(taskId, meta => {
    if (!TERMINAL_STATUSES.has(meta.status)) throw new Error('Task is still active: ' + taskId);
    const role = overrides.role === undefined ? meta.role : overrides.role;
    const sameAccount = overrides.account === undefined || overrides.account === meta.account;
    const candidate = {
      agent: meta.agent, account: meta.account, model: meta.model, effort: meta.effort, sandbox: meta.sandbox,
      cwd: meta.cwd, pool: meta.pool, exclude: meta.exclude, excludeOrchestrator: meta.excludeOrchestrator,
      noProtocol: meta.noProtocol, session: meta.session, doc: null, docOnly: false, keepAlive: meta.keepAlive,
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
    const nextSessionId = overrides.agentSessionId === undefined ? meta.agentSessionId : overrides.agentSessionId;
    const hasCustomPrompt = typeof customPrompt === 'string' && Boolean(customPrompt.trim());
    const promptText = hasCustomPrompt
      ? (nextSessionId && sameAccount && candidate.agent === meta.agent
          ? customPrompt.trim()
          : [
              'Continue the existing task with the follow-up message below. Inspect the current workspace and available results as needed.',
              'Follow-up message:\n' + customPrompt.trim(),
              'Original task request:\n' + originalPrompt
            ].join('\n\n'))
      : [
          'Continue the existing task. Use any saved conversation and inspect the current workspace and available results to establish what already finished.',
          'Verify the outcome of any interrupted operation before retrying it. Avoid repeating completed work and continue from the last verified state.',
          'If the task is already complete, report its outcome. If you cannot continue, report the blocker and what remains.',
          'Original task request:\n' + originalPrompt
        ].join('\n\n');
    const promptFile = path.basename(addRunPrompt(taskId, runCount, promptText, { homeDir }));
    const startedAt = new Date().toISOString();
    const sessionInfo = plan.session ? ensureSession(plan.session, { cwd: plan.cwd, homeDir }) : null;
    const resultDoc = sessionInfo
      ? resolveResultDocPath({
          sessionId: sessionInfo.sessionId, docName: plan.doc, role, taskId, runNumber: runCount, homeDir
        })
      : null;
    const mergedKeepAlive = plan.keepAlive
      ? {
          ...(meta.keepAlive ?? {}),
          ...plan.keepAlive,
          enabled: true,
          pingCount: 0,
          stopReason: null,
          stoppedAt: null
        }
      : null;
    return {
      ...plan,
      role,
      account: candidate.account === undefined ? plan.account : candidate.account,
      accountPinned: overrides.account !== undefined ? overrides.account !== null : Boolean(meta.accountPinned),
      model: candidate.model === undefined ? plan.model : candidate.model,
      effort: candidate.effort === undefined ? plan.effort : candidate.effort,
      quotaCost5h: overrides.quotaCost5h ?? meta.quotaCost5h ?? plan.quotaCost5h,
      instructions: overrides.instructions ?? meta.instructions ?? plan.instructions,
      noDelegation: overrides.noDelegation ?? meta.noDelegation ?? plan.noDelegation,
      session: sessionInfo?.sessionId ?? null,
      sessionDir: sessionInfo?.dir ?? null,
      resultDoc,
      keepAlive: mergedKeepAlive,
      accountHome: sameAccount && candidate.agent === meta.agent ? meta.accountHome : null,
      agentSessionId: nextSessionId,
      selection: sameAccount && candidate.agent === meta.agent ? meta.selection : null,
      status: TASK_STATUS.STARTING, phase: TASK_STATUS.STARTING, pid: null, pidCreatedAt: null,
      startedAt: null, completedAt: null, exitCode: null, errorMessage: null, lastMessage: null,
      progress: null, warningCount: 0, lastWarning: null, runCount,
      runs: [...meta.runs, { run: runCount, promptFile, resultDoc, startedAt, quotaStartedAt: null, status: TASK_STATUS.STARTING,
        completedAt: null, exitCode: null }]
    };
  }, { homeDir });
  if (resumed.session) touchSessionActivity(resumed.session, { homeDir });
  return resumed;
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
  const tried = new Map();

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
  async function executeAssignment(attempt, reassigned) {
    const signal = AbortSignal.any([controller.signal, attempt.signal]);
    adapter = registry.get(meta.agent);
    if (!adapter) throw new Error('No adapter registered for agent: ' + meta.agent);
    if (meta.account && isAccountDisabled(config, meta.agent, meta.account)) {
      throw new Error('Disabled account for ' + meta.agent + ': ' + meta.account);
    }
    const accounts = resolveEffectiveAccounts({ agentId: meta.agent, adapter, config });
    const routing = { agentId: meta.agent, model: meta.model, adapter, config, homeDir, taskId, runNumber, quotaCost5h: meta.quotaCost5h };
    if (!reassigned && runNumber === 1 && meta.roleSelection) {
      persistEvent(makeEvent(EVENT_TYPES.AGENT_SELECTED, taskId, {
        agent: meta.agent, account: meta.account, roleSelection: meta.roleSelection, selection: meta.selection
      }, runNumber));
    }
    const accountAssigned = Boolean(meta.account);
    if (!accountAssigned && adapter.capabilities?.multiAccount && hasAccountProfiles(config, meta.agent, accounts)) {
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
    if (!reassigned && accountAssigned && hasQuotaReserve(configuredAccount)) {
      await selectAccount({ ...routing, accounts: { [meta.account]: { ...configuredAccount, home: accountHome } }, allowExclusive: true });
      controller.signal.throwIfAborted();
    }
    if (meta.account && !accountHome && !configuredAccount && Object.keys(accounts).length) {
      throw new Error('Unknown account for ' + meta.agent + ': ' + meta.account);
    }
    if (accountHome !== meta.accountHome) {
      meta = updateTaskMeta(taskId, current => current.status === TASK_STATUS.RUNNING && current.runCount === runNumber
        ? { accountHome } : null, options);
    }

    if (!reassigned) {
      persistEvent(makeEvent(runNumber === 1 ? EVENT_TYPES.TASK_STARTED : EVENT_TYPES.TASK_RESUMED, taskId, {
        agent: meta.agent, account: meta.account, model: meta.model, sessionId
      }, runNumber));
    }
    const forceExit = exitFn ?? (process.argv[2] === '__worker' ? process.exit : null);
    const baseWatchdogConfig = forceExit ? config : { ...(config.watchdog ?? config), exitGraceMs: -1 };
    const rawWatchdogConfig = baseWatchdogConfig.watchdog ?? baseWatchdogConfig;
    const isResume = runNumber > 1 || Boolean(sessionId);
    const initialActivityMs = rawWatchdogConfig.initialActivityMs ?? DEFAULT_WATCHDOG.initialActivityMs;

    const run = meta.runs.find(entry => entry.run === runNumber);
    promptText ??= stripBom(fs.readFileSync(path.join(taskDir(homeDir, taskId), path.basename(run.promptFile)), 'utf8'));
    const prompt = buildEffectivePrompt({
      promptText, runNumber, roleInstructions: meta.instructions ?? config.roles?.[meta.role]?.instructions,
      noProtocol: meta.noProtocol,
      noDelegation: (meta.noDelegation ?? config.roles?.[meta.role]?.noDelegation) === true
    });
    const env = {
      AIC_WORKER: '1',
      ...((accountHome || configuredAccount) && adapter.resolveAccountEnv
        ? adapter.resolveAccountEnv({ ...(typeof configuredAccount === 'object' ? configuredAccount : {}), alias: meta.account, home: accountHome })
        : {})
    };
    function emit(event) {
      if (signal.aborted) return;
      if (event.type === EVENT_TYPES.PROGRESS_REPORT && watchdog.report(event.text)) return;
      if (event.type === EVENT_TYPES.SESSION_BOUND && event.sessionId) sessionId = event.sessionId;
      const label = isToolEvent(event) ? event.toolCallId : event.label ?? event.summary ?? event.tool;
      // Session binding alone does not prove the worker started producing output.
      watchdog.touch(event.phase ?? event.type, label, { countsAsActivity: event.type !== EVENT_TYPES.SESSION_BOUND });
      persistEvent(event);
    }
    const context = {
      taskId, runNumber, cwd: meta.cwd, model: meta.model, effort: meta.effort, sandbox: meta.sandbox,
      sessionDir: meta.sessionDir ?? null,
      account: meta.account, accountHome,
      accountProfile: typeof configuredAccount === 'object' ? configuredAccount : null,
      accountAuthMode: accountAuthModeFor(meta.agent, configuredAccount), env, signal, emit, logRaw
    };

    signal.throwIfAborted();
    const quotaStartedAt = new Date().toISOString();
    meta = updateTaskMeta(taskId, current => current.status === TASK_STATUS.RUNNING && current.runCount === runNumber
      ? { runs: current.runs.map(entry => entry.run === runNumber ? {
        ...entry, quotaStartedAt, agent: current.agent, account: current.account, model: current.model,
        quotaCost5h: current.quotaCost5h ?? config.roles?.[current.role]?.quotaCost5h
          ?? config.agents?.[current.agent]?.defaultQuotaCost5h ?? 10
      } : entry) } : null, options);
    if (meta.status !== TASK_STATUS.RUNNING || meta.runCount !== runNumber) {
      throw new Error('Task stopped before execution.');
    }

    // Run a disposable PING -> PONG liveness probe only on fresh runs; resumed runs skip both probe and 45s timeout.
    if (!isResume && initialActivityMs > 0) {
      watchdog = createWatchdog({
        taskId, runNumber,
        config: { ...rawWatchdogConfig, initialActivityMs, exitGraceMs: -1 },
        onWarning(event) {
          persistEvent({ ...event, agent: meta.agent, account: meta.account });
          if (event.warningType === WARNING_TYPES.MISSING_INITIAL_ACTIVITY) {
            attempt.abort(Object.assign(new Error(event.message), { code: event.warningType }));
          }
        },
        onProgress() {}
      });
      const probeEmit = event => {
        if (signal.aborted) return;
        if (event.type === EVENT_TYPES.PROGRESS_REPORT) {
          watchdog.touch('running', 'Startup probe response', { countsAsActivity: true });
          return;
        }
        const label = isToolEvent(event) ? event.toolCallId : event.label ?? event.summary ?? event.tool;
        watchdog.touch(event.phase ?? event.type, label, { countsAsActivity: event.type !== EVENT_TYPES.SESSION_BOUND });
      };
      watchdog.touch('running', 'Executing startup probe', { countsAsActivity: false });
      const probeTurn = await adapter.execute({
        ...context, prompt: buildStartupProbePrompt(), sessionId: null, emit: probeEmit, logRaw: () => {}
      });
      signal.throwIfAborted();
      watchdog.stop({ exiting: false });
      if (!probeTurn || !Number.isInteger(probeTurn.exitCode)) throw new Error('Adapter returned an invalid execution result.');
      if (probeTurn.exitCode !== 0 || probeTurn.failure) {
        output = probeTurn;
        failure = { ...probeTurn.failure, message: probeTurn.failure?.message ?? 'Adapter exited with code ' + probeTurn.exitCode };
        return;
      }
    }

    watchdog = createWatchdog({
      taskId, runNumber,
      config: { ...rawWatchdogConfig, initialActivityMs: 0 },
      onWarning(event) {
        persistEvent({ ...event, agent: meta.agent, account: meta.account });
      },
      onProgress: persistEvent,
      onForceExit: forceExit ? () => forceExit(readResult(taskId, options)?.exitCode ?? 1) : undefined
    });
    async function execute(turnPrompt) {
      signal.throwIfAborted();
      watchdog.touch('running', 'Executing adapter turn', { countsAsActivity: false });
      const turn = await adapter.execute({ ...context, prompt: turnPrompt, sessionId });
      signal.throwIfAborted();
      if (!turn || !Number.isInteger(turn.exitCode)) throw new Error('Adapter returned an invalid execution result.');
      bindSession(turn.sessionId);
      return turn;
    }

    output = await execute(prompt);
    if (!meta.noProtocol && output.exitCode === 0 && !output.failure) {
      validation = parseReportFrontmatter(output.rawOutput);
      if (!validation.valid && adapter.capabilities?.resume && sessionId) {
        repairAttempted = true;
        output = await execute(buildReportRepairPrompt(validation.error));
        if (output.exitCode === 0 && !output.failure) validation = parseReportFrontmatter(output.rawOutput);
      }
    }
    if (output.exitCode !== 0 || output.failure) {
      failure = { ...output.failure, message: output.failure?.message ?? 'Adapter exited with code ' + output.exitCode };
    } else if (validation && !validation.valid) {
      failure = { message: validation.error, code: 'invalid_report_status' };
    }
  }

  try {
    for (let reassigned = false;; reassigned = true) {
      const attempt = new AbortController();
      try {
        await executeAssignment(attempt, reassigned);
        break;
      } catch (error) {
        controller.signal.throwIfAborted();
        if (!attempt.signal.aborted) throw error;
        watchdog.stop({ exiting: false });
        const accounts = resolveEffectiveAccounts({ agentId: meta.agent, adapter, config });
        const skip = tried.get(meta.agent) ?? new Set();
        skip.add(meta.account ?? null);
        if (!adapter.capabilities?.multiAccount) skip.add(null);
        for (const [alias, profile] of Object.entries(accounts)) {
          const sameProfile = meta.agent === 'agy'
            ? accountIdentityKey(meta.agent, profile) === accountIdentityKey(meta.agent, accounts[meta.account])
            : matchingAccountHomes({ [alias]: profile }, meta.accountHome).length > 0;
          if (sameProfile) skip.add(alias);
        }
        tried.set(meta.agent, skip);
        const replacement = await resolveStartupReplacement({ config, registry, homeDir, task: meta, tried, signal: controller.signal });
        controller.signal.throwIfAborted();
        if (!replacement) {
          const { message, code } = attempt.signal.reason;
          throw Object.assign(new Error(`${message} No eligible replacement account or agent.`), { code });
        }

        const previousAgent = meta.agent;
        const previousAccount = meta.account;
        meta = updateTaskMeta(taskId, current => {
          if (current.status !== TASK_STATUS.RUNNING || current.runCount !== runNumber) return null;
          const roleSelection = replacement.roleSelection ?? (current.roleSelection && {
            ...current.roleSelection, account: replacement.account, reason: 'startup_timeout'
          });
          return {
            ...replacement, roleSelection, agentSessionId: null, accountHome: replacement.accountHome ?? null,
            selection: replacement.selection ?? null,
            runs: current.runs.map(run => {
              if (run.run !== runNumber) return run;
              const { quotaStartedAt, agent, account, model, quotaCost5h } = run;
              return { ...run, quotaStartedAt: null, startupAttempts: [...(run.startupAttempts ?? []),
                { quotaStartedAt, agent, account, model, quotaCost5h }] };
            })
          };
        }, options);
        if (meta.status !== TASK_STATUS.RUNNING || meta.runCount !== runNumber) throw new Error('Task stopped during reassignment.');
        sessionId = null;
        persistEvent(makeEvent(EVENT_TYPES.AGENT_SELECTED, taskId, {
          agent: meta.agent, account: meta.account, selection: meta.selection, roleSelection: meta.roleSelection,
          previousAgent, previousAccount, reason: 'startup_timeout',
          message: `Reassigned to ${meta.agent}${meta.account ? '/' + meta.account : ''} after startup timeout.`
        }, runNumber));
      }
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
      const currentRun = current.runs?.find(entry => entry.run === runNumber);
      const targetDoc = currentRun?.resultDoc ?? current.resultDoc ?? null;
      result = {
        taskId, runNumber, status, exitCode, completedAt, sessionId,
        ...(current.session ? { session: current.session, sessionDir: current.sessionDir } : {}),
        rawOutput: output?.rawOutput ?? '',
        reportStatus: validation?.valid ? validation.status : null,
        reportSummary: validation?.valid ? validation.summary : null,
        metadata: serializable(output?.metadata), repairAttempted, errorMessage,
        failure: classified ? { ...serializable(failure), ...serializable(classified),
          type: classified.type, message: errorMessage } : null
      };
      const savedDoc = ensureResultDocSaved({ resultDoc: targetDoc, task: current, result });
      if (savedDoc) {
        result.resultDoc = savedDoc.path;
        result.resultDocSource = savedDoc.source;
        if (current.docOnly) result.rawOutput = null;
      }
      writeResult(taskId, result, options);
      const type = status === TASK_STATUS.COMPLETED ? EVENT_TYPES.TASK_COMPLETED
        : status === TASK_STATUS.CANCELLED ? EVENT_TYPES.TASK_CANCELLED : EVENT_TYPES.TASK_FAILED;
      finishingEvent = appendEvent(taskId, makeEvent(type, taskId, {
        exitCode, message: errorMessage, ...(classified ? { failureType: classified.type, failure: result.failure } : {})
      }, runNumber), { ...options, syncMeta: false });
      return terminalMetaPatch(current, status, exitCode, errorMessage, completedAt);
    }, options);
    if (finishingEvent) notify(onEvent, finishingEvent);
    const finalTask = readTask(taskId, options);
    if (finalTask?.session) touchSessionActivity(finalTask.session, options);
    if (finalTask?.keepAlive?.enabled && status === TASK_STATUS.COMPLETED && finalTask.session && sessionId
      && adapter?.capabilities?.resume && process.argv[2] === '__worker') {
      try {
        await launchDetachedKeepAlive({ taskId, homeDir });
      } catch {
        // Keep-alive launch failure must not fail a completed task.
      }
    }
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
    stopKeepAlive(taskId, { homeDir, reason: 'task_cancelled' });
    executing.get(runKey(homeDir, taskId, cancelled.runCount))?.abort(new Error(reason));
    if (cancelled.pid !== process.pid && isProcessAlive(cancelled.pid)
      && (!cancelled.pidCreatedAt || matchesCreationTime(getProcessCreationTime(cancelled.pid), cancelled.pidCreatedAt))) {
      terminateProcessTree(cancelled.pid);
    }
  }
  return meta;
}
