import { randomUUID } from 'node:crypto';
import { APP_NAME, APP_VERSION, SANDBOX_MODES, TASK_STATUS, VALID_EFFORTS } from '../contracts.mjs';
import { detectHostSessionId, generateSessionId } from '../core/sessions.mjs';
import { createServices, isTaskId, readOptional, recentEvents, resultForRun, taskIdOf } from '../monitor/data.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer', minimum: 0 };
const describe = (schema, description) => ({ ...schema, description });
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }
});
const resumeOptions = {
  model: describe(string, 'Model name (required unless provided by role; no default).'),
  effort: describe(string, `Reasoning effort: ${VALID_EFFORTS.join(', ')} (required unless provided by role; no default).`),
  sandbox: describe(string, `Sandbox mode: ${SANDBOX_MODES.join(', ')} (required unless provided by role; no default).`),
  session: describe(string, 'Session workspace ID under ~/.agents/.ai-companion/sessions/<id>/ for document handoff.'),
  doc: describe(string, 'Relative markdown filename inside the session workspace for this run result.'),
  docOnly: describe(boolean, 'With doc, omit rawOutput (null) from the result and return only reportStatus, reportSummary, and resultDoc.'),
  keepAlive: describe(boolean, 'Enable or disable automatic session-aware prompt cache keep-alive for this task.')
};
const tools = [
  tool('run_task', 'Start a new detached agent task and return its taskId immediately (use resume_task to continue an existing task). agent, model, effort, and sandbox are all required—provide them via role or explicit arguments, otherwise the call fails. Follow up with wait_events and get_result.', {
    prompt: describe(string, 'Task prompt sent to the worker agent.'),
    role: describe(string, 'Role preset name from list_roles.'),
    agent: describe(string, 'Agent adapter id from list_agents (required unless provided by role; no default).'),
    ...resumeOptions,
    cwd: describe(string, 'Working directory for the worker agent (defaults to server/role cwd).'),
    account: describe(string, 'Exact account alias to use. Cannot be combined with pool, exclude, or excludeOrchestrator.'),
    pool: describe(string, 'Comma-separated account aliases eligible for quota-aware routing (e.g. "worker-a,worker-b").'),
    exclude: describe(string, 'Comma-separated account aliases to exclude from selection.'),
    excludeOrchestrator: describe(boolean, 'Skip the orchestrator\'s own logged-in account when routing.'),
    noProtocol: describe(boolean, 'Disable injection of the worker [진행 n/N] progress-reporting protocol.')
  }, ['prompt']),
  tool('resume_task', 'Continue an existing task in a detached worker, reusing its native session when supported. Optionally send a follow-up prompt or report.', {
    taskId: describe(string, 'Existing task ID to continue.'),
    prompt: describe(string, 'Optional follow-up prompt or report to send when resuming the task.'),
    ...resumeOptions
  }, ['taskId']),
  tool('wait_events', 'Block until watched tasks finish, report an initial/warning/silence alert, or time out. Cursors are saved per MCP session so re-calling continues cleanly.', {
    taskIds: describe({ type: 'array', items: string, minItems: 1 }, 'One or more task IDs to watch.'),
    any: describe({ ...boolean, default: true }, 'Return as soon as ANY task reaches a terminal state (default true). Set false to wait for all.'),
    wakeOnAlert: describe({ ...boolean, default: true }, 'Also return status "alert" on initial progress report, warnings, or silence timeouts.'),
    silenceTimeoutSec: describe({ ...integer, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000), default: 600 }, 'Seconds without events before raising a watch_silence alert (0 disables).'),
    timeoutSec: describe({ ...integer, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000), default: 0 }, 'Max seconds to wait before returning status "timeout" (0 waits indefinitely).')
  }, ['taskIds']),
  tool('list_tasks', 'List tasks matching optional filters, newest first.', {
    status: describe({ ...string, enum: Object.values(TASK_STATUS) }, 'Filter by task status.'),
    agent: describe(string, 'Filter by agent adapter id.'),
    role: describe(string, 'Filter by exact task role name.'),
    account: describe(string, 'Filter by exact task account alias.'),
    days: describe({ ...integer, minimum: 1 }, 'Include this many local calendar days, including today, plus active tasks.'),
    query: describe(string, 'Search task ID, agent, account, or role by case-insensitive substring.'),
    cwd: describe(string, 'Filter by working directory.'),
    runningOnly: describe(boolean, 'When true, include only starting/running tasks.'),
    limit: describe(integer, 'Maximum number of tasks to return.')
  }),
  tool('get_task', 'Read task metadata and recent events.', {
    taskId: describe(string, 'Task ID to inspect.'),
    eventLimit: describe(integer, 'Maximum number of recent events to return (default 50).')
  }, ['taskId']),
  tool('get_result', 'Read the latest run result (reportStatus, reportSummary, rawOutput, resultDoc, exitCode, errorMessage) for a task. When doc was passed to run_task/resume_task, aic saves the full final report to resultDoc automatically; workers do not write that file directly.', {
    taskId: describe(string, 'Task ID whose result to read.')
  }, ['taskId']),
  tool('cancel_task', 'Request cancellation of an active task and stop its worker process.', {
    taskId: describe(string, 'Task ID to cancel.'),
    reason: describe(string, 'Optional cancellation reason recorded on the task.')
  }, ['taskId']),
  tool('list_roles', 'List configured role presets (agent, model, effort, sandbox, description).'),
  tool('list_agents', 'List registered agent adapters, capabilities, and installation availability.'),
  tool('get_quota', 'Read remaining 5-hour/weekly quota and running task counts per account.', {
    agent: describe(string, 'Optional agent id to filter quota summaries.')
  })
];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validateArguments(schema, args) {
  if (!object(args)) throw new Error('Tool arguments must be an object.');
  for (const name of schema.required) {
    if (!Object.hasOwn(args, name)) throw new Error(`Missing required argument: ${name}`);
  }
  for (const [name, value] of Object.entries(args)) {
    const spec = Object.hasOwn(schema.properties, name) && schema.properties[name];
    if (!spec) throw new Error(`Unknown argument: ${name}`);
    const valid = spec.type === 'array' ? Array.isArray(value) && value.length >= spec.minItems && value.every(isTaskId)
      : spec.type === 'integer' ? Number.isSafeInteger(value) && value >= spec.minimum && value <= (spec.maximum ?? Infinity)
      : typeof value === spec.type && (!spec.enum || spec.enum.includes(value));
    if (!valid || (name === 'taskId' && !isTaskId(value)) || (name === 'prompt' && !value.trim())) {
      throw new Error(`Invalid argument: ${name}`);
    }
  }
}

function response(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }],
    ...(isError ? { isError: true } : {})
  };
}

export function createMcpServer(deps = {}) {
  const services = createServices(deps);
  const session = new AbortController();
  const watcherKey = deps.watcherKey ?? `mcp-${randomUUID()}`;
  const defaultSessionId = deps.sessionId ?? detectHostSessionId(process.env) ?? generateSessionId('mcp');
  let started;
  const runtimeMethod = async name => deps[name] ?? (await services.runtime())[name];
  const launch = async options => {
    const runner = deps.launchDetachedWorker ??
      (deps.detachedRunner ?? (await import('../core/detached-runner.mjs'))).launchDetachedWorker;
    return runner(options);
  };

  async function launchPrepared(prepared, homeDir, fallbackId) {
    const task = prepared.task ?? prepared.meta ?? prepared;
    const taskId = taskIdOf(task) ?? prepared.taskId ?? fallbackId;
    const runNumber = prepared.runNumber ?? task.runNumber ?? task.runCount ?? 1;
    if (!taskId) throw new Error('Task preparation did not return a task ID.');
    const worker = await launch({ taskId, runNumber, homeDir });
    return { task, taskId, runNumber, pid: worker?.pid ?? (typeof worker === 'number' ? worker : task.pid) ?? null,
      status: worker?.status ?? task.status ?? TASK_STATUS.STARTING };
  }

  const handlers = {
    async run_task({ prompt, ...overrides }) {
      const homeDir = await services.home();
      services.invalidateConfig();
      const config = await services.config();
      const prepare = await runtimeMethod('prepareNewTask');
      let plan;
      const create = resolved => {
        plan = resolved;
        return prepare({ promptText: prompt, plan, homeDir, owner: deps.owner });
      };
      let prepared;
      const planArgs = {
        ...overrides,
        ...(overrides.doc && !overrides.session ? { fallbackSession: defaultSessionId } : {})
      };
      if (deps.resolveExecutionPlan) {
        prepared = await create(await deps.resolveExecutionPlan({ config, ...planArgs }));
      } else {
        const options = { config, registry: await services.registry(), homeDir, ...planArgs };
        prepared = deps.resolveExecutionPlanAsync
          ? await create(await deps.resolveExecutionPlanAsync(options))
          : await (await import('../core/execution-plan.mjs')).resolveExecutionPlanAsync({ ...options, prepare: create });
      }
      const { task, taskId, pid, status } = await launchPrepared(prepared, homeDir);
      const { agent, role = null, model = null, effort = null, sandbox, session = null, sessionDir = null, resultDoc = null } = { ...plan, ...task };
      return {
        taskId, agent, role, model, effort, sandbox, pid, status,
        ...(session ? { session, sessionDir, resultDoc } : {})
      };
    },
    async resume_task({ taskId, prompt, ...overrides }) {
      const homeDir = await services.home();
      const prepare = await runtimeMethod('prepareResumeTask');
      const prepared = await prepare(taskId, {
        ...(prompt !== undefined ? { promptText: prompt } : {}),
        overrides, homeDir, config: await services.config()
      });
      const launched = await launchPrepared(prepared, homeDir, taskId);
      const { session = null, sessionDir = null, resultDoc = null } = launched.task ?? {};
      return {
        taskId: launched.taskId, runNumber: launched.runNumber, pid: launched.pid, status: launched.status,
        ...(session ? { session, sessionDir, resultDoc } : {})
      };
    },
    async wait_events({ taskIds, any = true, wakeOnAlert = true, silenceTimeoutSec = 600, timeoutSec = 0 }, context) {
      const watch = deps.watchTasks ?? (deps.watcher ?? (await import('../core/watcher.mjs'))).watchTasks;
      return watch({
        taskIds, any, wakeOnAlert, homeDir: await services.home(),
        silenceTimeoutMs: silenceTimeoutSec * 1000, timeoutMs: timeoutSec * 1000,
        watcherKey, signal: context?.signal
      });
    },
    async list_tasks(filters) {
      const homeDir = await services.home();
      const store = await services.store();
      return { tasks: filters.limit === 0 ? [] : await store.listTasks({ homeDir, ...filters }) };
    },
    async get_task({ taskId, eventLimit = 50 }) {
      const homeDir = await services.home();
      const store = await services.store();
      const task = await readOptional((id, options) => store.readTask(id, options), taskId, { homeDir });
      if (!task) throw new Error(`Task not found: ${taskId}`);
      return { task, events: await recentEvents(store, taskId, { homeDir, limit: eventLimit }) };
    },
    async get_result({ taskId }) {
      const homeDir = await services.home();
      const store = await services.store();
      const result = await readOptional((id, options) => store.readResult(id, options), taskId, { homeDir });
      if (result?.runNumber == null) return result;
      const task = await readOptional((id, options) => store.readTask(id, options), taskId, { homeDir });
      return resultForRun(task, result);
    },
    async cancel_task({ taskId, reason }) {
      return services.cancel(taskId, reason);
    },
    async list_roles() {
      return { roles: await services.roles() };
    },
    async list_agents() {
      return { agents: await services.agents() };
    },
    async get_quota({ agent }) {
      return { quotas: await services.quotas(agent) };
    }
  };

  async function handleMessage(message, context) {
    if (Array.isArray(message)) {
      if (!message.length) return errorResponse(null, -32600, 'Invalid Request');
      const batch = (await Promise.all(message.map(item =>
        Array.isArray(item) ? errorResponse(null, -32600, 'Invalid Request') : handleMessage(item, context)))).filter(Boolean);
      return batch.length ? batch : undefined;
    }
    const { id, method, params } = message ?? {};
    if (!object(message) || message.jsonrpc !== '2.0' || typeof method !== 'string' ||
        (id !== undefined && id !== null && typeof id !== 'string' && !Number.isFinite(id))) {
      return errorResponse(null, -32600, 'Invalid Request');
    }
    if (method === 'notifications/initialized' || id === undefined) return undefined;
    switch (method) {
      case 'initialize':
        return response(id, {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: APP_NAME, version: APP_VERSION }
        });
      case 'ping':
        return response(id, {});
      case 'tools/list':
        return response(id, { tools });
      case 'tools/call': {
        if (!object(params) || typeof params.name !== 'string') return errorResponse(id, -32602, 'Invalid params');
        const definition = tools.find(tool => tool.name === params.name);
        if (!definition) return errorResponse(id, -32602, `Unknown tool: ${params.name}`);
        try {
          const args = params.arguments === undefined ? {} : params.arguments;
          validateArguments(definition.inputSchema, args);
          return response(id, toolResult(await handlers[params.name](args, context)));
        } catch (error) {
          return response(id, toolResult({ error: error?.message ?? String(error) }, true));
        }
      }
      default:
        return errorResponse(id, -32601, 'Method not found');
    }
  }

  return {
    handleMessage,
    start() {
      return started ??= serveStdio({
        input: deps.stdin ?? deps.input ?? process.stdin,
        output: deps.stdout ?? deps.output ?? process.stdout,
        handle: message => handleMessage(message, { signal: session.signal }),
        onEnd: () => session.abort()
      });
    }
  };
}

async function serveStdio({ input, output, handle, onEnd }) {
  let buffer = Buffer.alloc(0);
  const pending = new Set();

  function dispatch(bytes, framed) {
    const operation = (async () => {
      let message;
      let result;
      try {
        message = JSON.parse(bytes.toString('utf8'));
      } catch {
        result = errorResponse(null, -32700, 'Parse error');
      }
      if (!result) result = await handle(message);
      if (result === undefined) return;
      const payload = JSON.stringify(result);
      const wire = framed ? `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}` : `${payload}\n`;
      await new Promise((resolve, reject) => output.write(wire, error => error ? reject(error) : resolve()));
    })();
    pending.add(operation);
    operation.then(() => pending.delete(operation), error => {
      pending.delete(operation);
      if (error.code !== 'EPIPE') process.stderr.write(`${APP_NAME} MCP: ${error.message}\n`);
    });
  }

  try {
    for await (const chunk of input) {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      let newline;
      while ((newline = buffer.indexOf(10)) !== -1) {
        const firstLine = buffer.subarray(0, newline).toString('utf8').trim();
        if (/^Content-Length:/i.test(firstLine)) {
          const header = /\r?\n\r?\n/.exec(buffer.toString('latin1'));
          if (!header) break;
          const start = header.index + header[0].length;
          const count = /^Content-Length:\s*(\d+)$/i.exec(firstLine);
          const size = count ? Number(count[1]) : NaN;
          if (Number.isSafeInteger(size)) {
            if (buffer.length - start < size) break;
            dispatch(buffer.subarray(start, start + size), true);
            buffer = buffer.subarray(start + size);
            continue;
          }
          dispatch(Buffer.alloc(0), true);
          buffer = buffer.subarray(start);
        } else {
          if (firstLine) dispatch(buffer.subarray(0, newline), false);
          buffer = buffer.subarray(newline + 1);
        }
      }
    }
    if (buffer.toString('utf8').trim()) dispatch(buffer, false);
  } finally {
    onEnd();
    await Promise.allSettled(pending);
  }
}
