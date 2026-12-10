import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_VERSION, EVENT_TYPES, TERMINAL_STATUSES } from '../contracts.mjs';
import { createAdapterRegistry } from '../adapters/registry.mjs';
import {
  accountHomeFor, hasAccountProfiles, hasQuotaReserve, isAccountDisabled, resolveEffectiveAccounts, selectAccount
} from '../core/account-router.mjs';
import { initConfig, listRoles, loadConfig, resolveExecutionPlan, resolveHomeDir } from '../core/config.mjs';
import { resolveExecutionPlanAsync } from '../core/execution-plan.mjs';
import { launchDetachedWorker } from '../core/detached-runner.mjs';
import * as store from '../core/store.mjs';
import { watchTasks } from '../core/watcher.mjs';
import { cancelTask, prepareNewTask, prepareResumeTask, runTaskWorker } from '../core/worker-runtime.mjs';
import { createMcpServer } from '../mcp/server.mjs';
import { createServices, recentEvents, resultForRun } from '../monitor/data.mjs';
import { startTui } from '../monitor/tui.mjs';
import { startWebServer } from '../monitor/web-server.mjs';
import { stripBom } from '../utils/fs.mjs';
import { parseArgs } from './args.mjs';
import { helpData } from './help.mjs';
import { openAccountShell } from './shell.mjs';
import {
  renderAccountsTable, renderAgentsTable, renderEventLine, renderHelp, renderQuotaReport,
  renderResultOutput, renderRolesTable, renderTaskDetail, renderTaskTable
} from './format.mjs';

const print = text => process.stdout.write(`${text}\n`);
const printJson = value => print(JSON.stringify(value, null, 2));
const liveEvents = new Set([EVENT_TYPES.PROGRESS_REPORT, EVENT_TYPES.WARNING, EVENT_TYPES.ACTIVITY,
  EVENT_TYPES.TOOL_START, EVENT_TYPES.TOOL_END]);

function printOutput(text) {
  if (text) process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
}

async function readPrompt(words, promptFile) {
  let prompt;
  if (words.length) prompt = words.join(' ');
  else if (promptFile !== undefined) prompt = await readFile(promptFile, 'utf8');
  else if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    prompt = Buffer.concat(chunks).toString('utf8');
  }
  prompt = stripBom(prompt);
  if (!prompt.trim()) throw new Error('A prompt is required. Pass text, use --prompt-file, or pipe text on stdin.');
  return prompt;
}

function executionOverrides(options) {
  const { agent, role, model, effort, schema, account, pool, exclude, excludeOrchestrator, cwd, noProtocol } = options;
  let { sandbox } = options;
  if ([sandbox !== undefined, options.write, options.danger].filter(Boolean).length > 1) {
    throw new Error('Choose one of --sandbox, --write, and --danger.');
  }
  if (account !== undefined && (pool !== undefined || exclude !== undefined || excludeOrchestrator)) {
    throw new Error('--account cannot be combined with --pool, --exclude, or --exclude-orchestrator.');
  }
  if (options.write) sandbox = 'workspace-write';
  if (options.danger) sandbox = 'danger';
  return { agent, role, model, effort, sandbox, schema, account, pool, exclude, excludeOrchestrator, cwd, noProtocol };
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

async function runCommand(command, positionals, options, homeDir) {
  const overrides = executionOverrides(options);
  const config = loadConfig({ homeDir });
  const registry = await loadRegistry(homeDir, config);
  const resuming = command === 'resume';
  if (!resuming) resolveExecutionPlan({ config, ...overrides });
  const previous = resuming ? requireTask(positionals[0], homeDir) : null;
  if (resuming) requireAdapter(registry, overrides.agent ?? previous.agent);
  const promptText = resuming ? null : await readPrompt(positionals, options.promptFile);
  const plan = resuming ? null : await resolveExecutionPlanAsync({ config, registry, homeDir, ...overrides });
  const adapter = requireAdapter(registry, overrides.agent ?? (previous ?? plan).agent);

  if (options.dryRun) {
    if (plan.account && isAccountDisabled(config, plan.agent, plan.account)) {
      throw new Error('Disabled account for ' + plan.agent + ': ' + plan.account);
    }
    const accounts = resolveEffectiveAccounts({ agentId: plan.agent, adapter, config });
    const profile = plan.account && Object.hasOwn(accounts, plan.account) ? accounts[plan.account] : null;
    let selection;
    if (hasQuotaReserve(profile)
      || (!plan.account && adapter.capabilities.multiAccount && hasAccountProfiles(config, plan.agent, accounts))) {
      selection = await selectAccount({ agentId: plan.agent, adapter,
        accounts: plan.account ? { [plan.account]: profile } : accounts, pool: plan.pool,
        exclude: plan.exclude, excludeOrchestrator: plan.excludeOrchestrator,
        quotaCost5h: plan.quotaCost5h, config, homeDir, dryRun: true });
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
    ? prepareResumeTask(previous.taskId, { overrides, config, homeDir })
    : prepareNewTask({ promptText, plan, homeDir, owner: options.owner });
  const { taskId, runCount: runNumber } = task;
  if (options.detach) {
    const launch = await launchDetachedWorker({ taskId, runNumber, homeDir });
    const { agent, role, model, effort, sandbox, cwd, status } = requireTask(taskId, homeDir);
    const watchCommand = `aic watch ${taskId}`;
    const watchAlertCommand = `${watchCommand} --wake-on-alert`;
    const info = { ...launch, agent, role, model, effort, sandbox, cwd, status, watchCommand, watchAlertCommand };
    if (options.json) printJson(info);
    else print(`Started ${taskId} with ${agent} (PID ${launch.pid}, ${status}).\n${watchCommand}\n${watchAlertCommand}`);
    return;
  }

  const result = await runTaskWorker(taskId, {
    homeDir, runNumber, registry, config,
    onEvent: options.json ? undefined : event => {
      if (liveEvents.has(event.type)) process.stderr.write(`${renderEventLine(event, process.stderr)}\n`);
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
    case '__worker': {
      const config = loadConfig({ homeDir });
      const registry = await loadRegistry(homeDir, config);
      const result = await runTaskWorker(argument, { homeDir, runNumber: options.run, registry, config });
      process.exitCode = result?.exitCode ?? requireTask(argument, homeDir).exitCode ?? 1;
      return;
    }
    case 'ps': {
      const { agent, cwd, owner, status, running, all } = options;
      const limit = options.limit ?? (all ? undefined : 20);
      return output(store.listTasks({ homeDir, agent, cwd, owner, status, limit, runningOnly: running }), renderTaskTable);
    }
    case 'show':
    case 'result': {
      const task = requireTask(argument, homeDir);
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
      if (!home?.trim()) throw new Error(`No profile directory configured for '${agentId}/${alias}'.`);
      const env = adapter.resolveAccountEnv?.({
        ...(typeof account === 'object' ? account : {}), alias, home: path.resolve(home)
      });
      if (!env || !Object.keys(env).length) {
        throw new Error(`Adapter '${agentId}' does not define an account environment.`);
      }
      return openAccountShell({ agentId, alias, env });
    }
    case 'quota':
      return output(await createServices({ homeDir }).quotas(argument), renderQuotaReport);
    case 'gc':
      return output(await store.gcTasks({ homeDir }), value =>
        `Closed ${value.closed.length} lost task(s). ${value.alive.length} active task(s).`);
    case 'init':
      initConfig({ homeDir, importCodex: !options.noImportCodex, force: options.force });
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
