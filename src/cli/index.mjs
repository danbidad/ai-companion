import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_VERSION, EVENT_TYPES, TERMINAL_STATUSES, isToolEvent } from '../contracts.mjs';
import { createAdapterRegistry } from '../adapters/registry.mjs';
import {
  accountHomeFor, hasAccountProfiles, hasQuotaReserve, isAccountDisabled, resolveEffectiveAccounts, selectAccount
} from '../core/account-router.mjs';
import { initConfig, listRoles, loadConfig, resolveExecutionPlan, resolveHomeDir } from '../core/config.mjs';
import { resolveExecutionPlanAsync } from '../core/execution-plan.mjs';
import { launchDetachedWorker } from '../core/detached-runner.mjs';
import { runKeepAliveDaemon, stopKeepAlive } from '../core/keepalive.mjs';
import * as sessions from '../core/sessions.mjs';
import * as store from '../core/store.mjs';
import { watchTasks } from '../core/watcher.mjs';
import { cancelTask, prepareNewTask, prepareResumeTask, runTaskWorker } from '../core/worker-runtime.mjs';
import { createMcpServer } from '../mcp/server.mjs';
import { createServices, recentEvents, resultForRun } from '../monitor/data.mjs';
import { startTui } from '../monitor/tui.mjs';
import { startWebServer } from '../monitor/web-server.mjs';
import { stripBom } from '../utils/fs.mjs';
import { isProcessAlive } from '../utils/process.mjs';
import { parseArgs } from './args.mjs';
import { helpData } from './help.mjs';
import { openAccountShell } from './shell.mjs';
import {
  renderAccountsTable, renderAgentsTable, renderEventLine, renderHelp, renderQuotaReport,
  renderResultOutput, renderRolesTable, renderSessionsTable, renderTaskDetail, renderTaskTable
} from './format.mjs';

const print = text => process.stdout.write(`${text}\n`);
const printJson = value => print(JSON.stringify(value, null, 2));
const liveEvents = new Set([EVENT_TYPES.PROGRESS_REPORT, EVENT_TYPES.WARNING, EVENT_TYPES.ACTIVITY,
  EVENT_TYPES.TOOL_START, EVENT_TYPES.TOOL_END]);

function printOutput(text) {
  if (text) process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

async function readPrompt(words, { prompt: inlinePrompt, promptFile }) {
  if (inlinePrompt !== undefined) return inlinePrompt;
  let prompt;
  if (words.length) prompt = words.join(' ');
  else if (promptFile !== undefined) prompt = await readFile(promptFile, 'utf8');
  else if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    prompt = Buffer.concat(chunks).toString('utf8');
  }
  prompt = stripBom(prompt);
  if (!prompt.trim()) throw new Error('A prompt is required. Use --prompt, --prompt-file, or pipe text on stdin.');
  return prompt;
}

function executionOverrides(options) {
  const {
    agent, role, model, effort, account, pool, exclude, excludeOrchestrator, cwd, noProtocol, session, doc, docOnly,
    keepAlive, keepAliveIntervalMs, keepAliveIdleMs
  } = options;
  let { sandbox } = options;
  if ([sandbox !== undefined, options.write, options.danger].filter(Boolean).length > 1) {
    throw new Error('Choose one of --sandbox, --write, and --danger.');
  }
  if (account !== undefined && (pool !== undefined || exclude !== undefined || excludeOrchestrator)) {
    throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
  }
  if (options.write) sandbox = 'workspace-write';
  if (options.danger) sandbox = 'danger';
  return {
    agent, role, model, effort, sandbox, account, pool, exclude, excludeOrchestrator, cwd, noProtocol, session, doc, docOnly,
    keepAlive, keepAliveIntervalMs, keepAliveIdleMs
  };
}

async function loadRegistry(homeDir, config) {
  const registry = createAdapterRegistry({ homeDir, config });
  await registry.loadExternal();
  return registry;
}

function requireAdapter(registry, id) {
  const adapter = registry.get(id);
  if (!adapter) throw new Error(`No adapter registered for agent '${id}'. See aic agents.`);
  return adapter;
}

function requireTask(taskId, homeDir) {
  const task = store.readTask(taskId, { homeDir });
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

async function waitForDetachedAssignment({ taskId, runNumber, pid }, homeDir) {
  let task = requireTask(taskId, homeDir);
  for (;;) {
    if (task.runCount !== runNumber) throw new Error(`Task run is no longer current: ${taskId} run ${runNumber}`);
    const run = task.runs.find(entry => entry.run === runNumber);
    // This run records its account after routing and validation, just before executing the adapter.
    const assignment = run?.quotaStartedAt ? run : null;
    if (assignment || TERMINAL_STATUSES.has(task.status)) return { task, assignment };
    if (!isProcessAlive(pid)) {
      task = store.closeLostTask(task, { homeDir });
      continue;
    }
    await delay(50);
    task = requireTask(taskId, homeDir);
  }
}

async function runCommand(command, positionals, options, homeDir) {
  const overrides = executionOverrides(options);
  const config = loadConfig({ homeDir });
  const registry = await loadRegistry(homeDir, config);
  const resuming = command === 'resume';
  if (!resuming) resolveExecutionPlan({ config, ...overrides });
  const previous = resuming ? requireTask(positionals[0], homeDir) : null;
  if (resuming) requireAdapter(registry, overrides.agent ?? previous.agent);
  const hasResumePrompt = resuming && (positionals.length > 1 || options.prompt !== undefined || options.promptFile !== undefined);
  const promptText = resuming
    ? (hasResumePrompt ? await readPrompt(positionals.slice(1), options) : null)
    : await readPrompt(positionals, options);
  const planOptions = {
    config, registry, homeDir, ...overrides,
    ...(overrides.doc && !overrides.session ? { fallbackSession: sessions.generateSessionId() } : {})
  };

  if (options.dryRun) {
    const plan = await resolveExecutionPlanAsync(planOptions);
    const adapter = requireAdapter(registry, plan.agent);
    if (plan.account && isAccountDisabled(config, plan.agent, plan.account)) {
      throw new Error('Disabled account for ' + plan.agent + ': ' + plan.account);
    }
    const accounts = resolveEffectiveAccounts({ agentId: plan.agent, adapter, config });
    const profile = plan.account && Object.hasOwn(accounts, plan.account) ? accounts[plan.account] : null;
    let selection;
    if (!plan.roleSelection && (hasQuotaReserve(profile)
      || (!plan.account && adapter.capabilities.multiAccount && hasAccountProfiles(config, plan.agent, accounts)))) {
      selection = await selectAccount({ agentId: plan.agent, model: plan.model, adapter,
        accounts: plan.account ? { [plan.account]: profile } : accounts, pool: plan.pool,
        exclude: plan.exclude, excludeOrchestrator: plan.excludeOrchestrator,
        quotaCost5h: plan.quotaCost5h, config, homeDir, dryRun: true,
        allowExclusive: Boolean(plan.account) });
    }
    const preview = { dryRun: true, plan, ...selection };
    if (options.json) printJson(preview);
    else {
      print('Execution plan');
      printJson({ ...plan, ...selection });
    }
    return;
  }

  if (resuming) {
    const changesAgent = overrides.agent !== undefined && overrides.agent !== previous.agent;
    const reroutesAccount = overrides.pool !== undefined || overrides.exclude !== undefined || overrides.excludeOrchestrator === true;
    if (overrides.account === undefined && (changesAgent || reroutesAccount)) overrides.account = null;
    if (changesAgent || (overrides.account !== undefined && overrides.account !== previous.account)) {
      overrides.agentSessionId = null;
    }
  }
  const task = resuming
    ? prepareResumeTask(previous.taskId, { promptText, overrides, config, homeDir })
    : await resolveExecutionPlanAsync({ ...planOptions, prepare: plan => {
      requireAdapter(registry, plan.agent);
      return prepareNewTask({ promptText, plan, homeDir, owner: options.owner });
    } });
  const { taskId, runCount: runNumber } = task;
  if (options.detach) {
    const launch = await launchDetachedWorker({ taskId, runNumber, homeDir });
    const { task: current, assignment } = await waitForDetachedAssignment(launch, homeDir);
    const { agent, role, model, effort, sandbox, cwd, status, session, sessionDir, resultDoc } = current;
    const account = assignment?.account ?? null;
    const errorMessage = assignment ? null : current.errorMessage;
    const watchCommand = `aic watch ${taskId}`;
    const watchAlertCommand = `${watchCommand} --wake-on-alert`;
    const info = {
      ...launch, agent: assignment?.agent ?? agent, account, role, model, effort, sandbox, cwd, status,
      ...(session ? { session, sessionDir, resultDoc } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      watchCommand, watchAlertCommand
    };
    if (options.json) printJson(info);
    else if (assignment) {
      print(`Started ${taskId} with ${info.agent}${account ? '/' + account : ''} (PID ${launch.pid}, ${status}).\n${watchCommand}\n${watchAlertCommand}`);
    } else {
      process.stderr.write(`Could not start ${taskId} (${status}): ${errorMessage ?? 'Account assignment did not finish.'}\n`);
    }
    if (!assignment) process.exitCode = current.exitCode || 1;
    return;
  }

  const result = await runTaskWorker(taskId, {
    homeDir, runNumber, registry, config,
    onEvent: options.json ? undefined : event => {
      if (liveEvents.has(event.type) || (event.type === EVENT_TYPES.AGENT_SELECTED && event.reason === 'startup_timeout')) {
        process.stderr.write(`${renderEventLine(event, process.stderr)}\n`);
      }
    }
  });
  const current = requireTask(taskId, homeDir);
  if (options.json) printJson({ task: current, result });
  else {
    printOutput(renderResultOutput(result));
    if (result?.errorMessage) process.stderr.write(`${result.errorMessage}\n`);
  }
  process.exitCode = result?.exitCode ?? current.exitCode ?? 1;
}

async function withSignals(names, action) {
  const controller = new AbortController();
  const handlers = names.map(name => [name, () => {
    process.exitCode = name === 'SIGINT' ? 130 : 143;
    controller.abort();
  }]);
  for (const [name, handler] of handlers) process.on(name, handler);
  try {
    return await action(controller.signal);
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}

async function logs(taskId, options, homeDir) {
  requireTask(taskId, homeDir);
  if (options.toolCall !== undefined) {
    if (options.raw || options.follow) throw new Error('--tool-call cannot be combined with --raw or --follow.');
    const { events } = store.readEvents(taskId, { homeDir });
    const matches = events.filter(event => isToolEvent(event) && String(event.toolCallId ?? '') === options.toolCall);
    if (!matches.length) throw new Error(`No events found for tool call '${options.toolCall}' in task '${taskId}'.`);
    return printJson(matches);
  }
  if (options.raw && !options.follow) {
    process.stdout.write(store.readRawLog(taskId, { homeDir }));
    return;
  }
  if (!options.follow) {
    for (const event of store.readEvents(taskId, { homeDir }).events) print(renderEventLine(event));
    return;
  }

  let offset = 0;
  const rawFile = options.raw ? store.taskRawLogPath(homeDir, taskId) : null;
  await withSignals(['SIGINT', 'SIGTERM'], async signal => {
    while (!signal.aborted) {
      const task = requireTask(taskId, homeDir);
      if (rawFile) {
        const size = (await stat(rawFile).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        }))?.size ?? 0;
        if (size > offset) {
          for await (const chunk of createReadStream(rawFile, { start: offset, end: size - 1, signal })) {
            if (!process.stdout.write(chunk)) await once(process.stdout, 'drain', { signal });
          }
          offset = size;
        }
      } else {
        const { events, nextOffset } = store.readEvents(taskId, { homeDir, fromOffset: offset, limit: 256 });
        for (const event of events) {
          if (!print(renderEventLine(event))) await once(process.stdout, 'drain', { signal });
        }
        if (nextOffset !== offset) {
          offset = nextOffset;
          continue;
        }
      }
      if (TERMINAL_STATUSES.has(task.status)) return;
      await delay(200, undefined, { signal });
    }
  }).catch(error => {
    if (error.name !== 'AbortError') throw error;
  });
}

async function watch(taskIds, options, homeDir) {
  await withSignals(['SIGINT', 'SIGTERM'], async signal => {
    const report = await watchTasks({
      homeDir, taskIds, any: options.all ? false : options.any ?? true, wakeOnAlert: options.wakeOnAlert,
      silenceTimeoutMs: options.silenceTimeoutMs, timeoutMs: options.timeoutMs,
      pollIntervalMs: options.pollIntervalMs, watcherKey: options.watcherKey, signal,
      onEvent: options.json ? undefined : event => process.stderr.write(`${renderEventLine(event, process.stderr)}\n`)
    });
    if (options.json) printJson(report);
    else if (report.status === 'alert') {
      for (const alert of report.alerts) print(`Alert (${alert.kind}) ${renderEventLine(alert)}`);
      const key = options.watcherKey;
      const command = `aic watch ${taskIds.join(' ')} --wake-on-alert${options.all ? ' --all' : options.any === false ? ' --no-any' : ''}`;
      if (key && !/^[\w-]+$/.test(key)) print('Run the same watch command again to continue from the saved cursor.');
      else print(`Continue watching: ${command}${key ? ` --watcher-key=${key}` : ''}`);
    } else {
      print(`Watch: ${report.status}`);
      print(renderTaskTable(report.tasks));
    }
    if (!signal.aborted) process.exitCode = report.exitCode;
  });
}

async function serveUi(homeDir, options) {
  await withSignals(['SIGINT', 'SIGTERM'], async signal => {
    const dashboard = await startWebServer({ homeDir, port: options.port, host: options.host, openBrowser: !options.noOpen });
    try {
      print(`Dashboard: ${dashboard.url}`);
      if (!signal.aborted) await once(signal, 'abort');
    } finally {
      await dashboard.close();
    }
  });
}

export async function main(argv = process.argv.slice(2)) {
  const { command, positionals, options } = parseArgs(argv);
  if (options.version) return print(APP_VERSION);
  if (options.help || command === 'help') {
    const query = command === 'help' ? positionals.join(' ') : command;
    return options.json ? printJson(helpData(query)) : print(renderHelp(query));
  }
  const homeDir = path.resolve(resolveHomeDir());
  const [argument] = positionals;
  const output = (value, render) => options.json ? printJson(value) : print(render(value));

  switch (command) {
    case 'run':
    case 'resume':
      return runCommand(command, positionals, options, homeDir);
    case 'session': {
      const [subcommand, target] = positionals;
      if (subcommand === 'list') {
        const items = sessions.listSessions({ homeDir, cwd: options.cwd ?? null, limit: options.limit ?? 20 });
        return output(items, renderSessionsTable);
      }
      if (subcommand === 'path') {
        const sessionId = target ?? sessions.detectHostSessionId(process.env);
        if (!sessionId) throw new Error('Expected aic session path <sessionId> (no host session ID detected in environment).');
        const info = sessions.readSession(sessionId, { homeDir });
        if (!info) throw new Error(`Session not found: ${sessionId}`);
        return output(info, value => value.dir);
      }
      throw new Error(`Unknown session subcommand '${subcommand}'. Use list or path.`);
    }
    case 'keepalive': {
      const [subcommand, taskId] = positionals;
      const task = requireTask(taskId, homeDir);
      if (subcommand === 'status') {
        const payload = { taskId: task.taskId, session: task.session, keepAlive: task.keepAlive ?? null };
        return output(payload, value => value.keepAlive
          ? `${value.taskId}: ${value.keepAlive.status ?? (value.keepAlive.enabled ? 'enabled' : 'disabled')} (pings=${value.keepAlive.pingCount ?? 0}${value.keepAlive.stopReason ? `, reason=${value.keepAlive.stopReason}` : ''})`
          : `${value.taskId}: disabled`);
      }
      if (subcommand === 'stop') {
        const updated = stopKeepAlive(taskId, { homeDir, reason: options.reason ?? 'stopped_by_user' });
        return output({ taskId: updated.taskId, keepAlive: updated.keepAlive ?? null }, value => `${value.taskId}: keep-alive stopped`);
      }
      throw new Error(`Unknown keepalive subcommand '${subcommand}'. Use status or stop.`);
    }
    case '__worker': {
      const config = loadConfig({ homeDir });
      const registry = await loadRegistry(homeDir, config);
      const result = await runTaskWorker(argument, { homeDir, runNumber: options.run, registry, config });
      process.exitCode = result?.exitCode ?? requireTask(argument, homeDir).exitCode ?? 1;
      return;
    }
    case '__keepalive': {
      const config = loadConfig({ homeDir });
      const registry = await loadRegistry(homeDir, config);
      await runKeepAliveDaemon(argument, { homeDir, registry, config });
      return;
    }
    case 'ps': {
      const { agent, role, account, cwd, owner, status, query, running, all } = options;
      const days = options.days ?? (all || options.limit !== undefined || running ? undefined : 2);
      const limit = options.limit ?? (all || days !== undefined ? undefined : 20);
      const tasks = store.listTasks({ homeDir, agent, role, account, cwd, owner, status, days, query, limit, runningOnly: running });
      if (!options.json) return print(renderTaskTable(tasks));
      return printJson(tasks.map(task => ({
        taskId: task.taskId,
        status: task.status,
        agent: task.agent,
        role: task.role,
        account: task.account,
        model: task.model,
        effort: task.effort,
        cwd: task.cwd,
        owner: task.owner,
        updatedAt: task.updatedAt
      })));
    }
    case 'show':
    case 'result': {
      const task = requireTask(argument, homeDir);
      if (command === 'result' && task.session) sessions.touchSessionActivity(task.session, { homeDir });
      const result = resultForRun(task, store.readResult(argument, { homeDir }));
      if (command === 'show') {
        const events = await recentEvents(store, argument, { homeDir, limit: 50 });
        return output({ task, events, result }, () => renderTaskDetail(task, events, result));
      }
      if (options.json) return printJson(result);
      if (!result) throw new Error(`No result yet for ${argument}.`);
      const text = renderResultOutput(result, { raw: options.raw });
      if (options.raw) return process.stdout.write(text);
      return printOutput(text || result.errorMessage);
    }
    case 'logs':
      return logs(argument, options, homeDir);
    case 'watch':
      return watch(positionals, options, homeDir);
    case 'cancel':
      return output(cancelTask(argument, { homeDir, reason: options.reason }), task => `${task.taskId}: ${task.status}`);
    case 'top':
      return startTui({ homeDir });
    case 'ui':
      return serveUi(homeDir, options);
    case 'mcp':
      return createMcpServer({ homeDir }).start();
    case 'roles':
      return output(listRoles(loadConfig({ homeDir })), renderRolesTable);
    case 'agents':
      return output(await createServices({ homeDir }).agents(), renderAgentsTable);
    case 'accounts': {
      const config = loadConfig({ homeDir });
      const registry = await loadRegistry(homeDir, config);
      const agentIds = new Set(Object.keys(config.agents ?? {}));
      if (argument && !agentIds.has(argument)) {
        requireAdapter(registry, argument);
        agentIds.add(argument);
      }
      const selectedIds = argument ? [argument] : [...agentIds];
      const accountsByAgent = Object.fromEntries(selectedIds.map(agent => [
        agent,
        resolveEffectiveAccounts({ agentId: agent, adapter: registry.get(agent), config })
      ]));
      return output(accountsByAgent, renderAccountsTable);
    }
    case 'shell': {
      const [agentId, alias] = positionals;
      const config = loadConfig({ homeDir });
      const registry = await loadRegistry(homeDir, config);
      const adapter = requireAdapter(registry, agentId);
      const accounts = resolveEffectiveAccounts({ agentId, adapter, config });
      if (!Object.hasOwn(accounts, alias)) {
        throw new Error(`Unknown account '${alias}' for '${agentId}'. See aic accounts ${agentId}.`);
      }
      const account = accounts[alias];
      const home = accountHomeFor(account);
      if (agentId !== 'agy' && !home?.trim()) {
        throw new Error(`No profile directory configured for '${agentId}/${alias}'.`);
      }
      const profile = { ...(typeof account === 'object' ? account : {}), alias,
        home: agentId === 'agy' ? home : path.resolve(home) };
      if (agentId === 'agy') {
        const { syncAgyHomeForShell } = await import('../adapters/agy/home.mjs');
        for (const { name, code } of await syncAgyHomeForShell(profile)) {
          process.stderr.write(`AGY home link: ${JSON.stringify(name)} (${code})\n`);
        }
      }
      const env = adapter.resolveAccountEnv?.(profile);
      const unset = agentId === 'agy' ? adapter.resolveAccountUnset?.(profile) ?? [] : [];
      if (!env || (agentId !== 'agy' && !Object.keys(env).length && !unset.length)) {
        throw new Error(`Adapter '${agentId}' does not define an account environment.`);
      }
      return openAccountShell({ agentId, alias, env, unset });
    }
    case 'quota':
      return output(await createServices({ homeDir }).quotas(argument), renderQuotaReport);
    case 'gc':
      return output(await store.gcTasks({ homeDir }), value =>
        `Closed ${value.closed.length} lost task(s). ${value.alive.length} active task(s).`);
    case 'init':
      initConfig({ homeDir, force: options.force });
      return output(
        {
          path: path.join(homeDir, 'config.json'),
          rolesPath: path.join(homeDir, 'roles.json'),
          accountsPath: path.join(homeDir, 'accounts.json')
        },
        value => `Configuration: ${value.path}\nRoles: ${value.rolesPath}\nAccounts: ${value.accountsPath}`
      );
  }
}
