import { randomUUID } from 'node:crypto';
import { APP_NAME, APP_VERSION, TASK_STATUS } from '../contracts.mjs';
import { createServices, isTaskId, readOptional, recentEvents, resultForRun, taskIdOf } from '../monitor/data.mjs';

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer', minimum: 0 };
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }
});
const resumeOptions = { model: string, effort: string, sandbox: string, schema: string };
const tools = [
  tool('run_task', 'Start a detached agent task.', {
    prompt: string, role: string, agent: string, ...resumeOptions, cwd: string, account: string,
    pool: string, excludeOrchestrator: boolean, noProtocol: boolean
  }, ['prompt']),
  tool('resume_task', 'Continue an existing task in a detached worker.',
    { taskId: string, prompt: string, ...resumeOptions }, ['taskId', 'prompt']),
  tool('wait_events', 'Wait for progress, alerts, silence, or completion across tasks.', {
    taskIds: { type: 'array', items: string, minItems: 1 },
    any: { ...boolean, default: true }, wakeOnAlert: { ...boolean, default: true },
    silenceTimeoutSec: { ...integer, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000), default: 600 },
    timeoutSec: { ...integer, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 1000), default: 0 }
  }, ['taskIds']),
  tool('list_tasks', 'List tasks matching the supplied filters.', {
    status: { ...string, enum: Object.values(TASK_STATUS) }, agent: string, cwd: string, runningOnly: boolean, limit: integer
  }),
  tool('get_task', 'Read task metadata and recent events.', { taskId: string, eventLimit: integer }, ['taskId']),
  tool('get_result', 'Read the final task result.', { taskId: string }, ['taskId']),
  tool('cancel_task', 'Request cancellation of a task.', { taskId: string, reason: string }, ['taskId']),
  tool('list_roles', 'List configured roles and their descriptions.'),
  tool('list_agents', 'List registered agents, capabilities, and availability.'),
  tool('get_quota', 'Read account quota summaries.', { agent: string })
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
      const resolvePlan = deps.resolveExecutionPlan ?? (await services.configApi()).resolveExecutionPlan;
      const plan = await resolvePlan({ config: await services.config(), ...overrides });
      const prepare = await runtimeMethod('prepareNewTask');
      const prepared = await prepare({ promptText: prompt, plan, homeDir, owner: deps.owner });
      const { task, taskId, pid, status } = await launchPrepared(prepared, homeDir);
      const { agent, role = null, model = null, effort = null, sandbox } = { ...plan, ...task };
      return { taskId, agent, role, model, effort, sandbox, pid, status };
    },
    async resume_task({ taskId, prompt, ...overrides }) {
      const homeDir = await services.home();
      const prepare = await runtimeMethod('prepareResumeTask');
      const prepared = await prepare(taskId, { promptText: prompt, overrides, homeDir, config: await services.config() });
      const launched = await launchPrepared(prepared, homeDir, taskId);
      return { taskId: launched.taskId, runNumber: launched.runNumber, pid: launched.pid, status: launched.status };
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
