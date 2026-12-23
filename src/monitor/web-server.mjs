import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { APP_NAME, APP_VERSION, EVENT_TYPES, TASK_STATUS } from '../contracts.mjs';
import { validateConfig } from '../core/config.mjs';
import { sessionDir } from '../core/sessions.mjs';
import { taskDir } from '../core/store.mjs';
import { createServices, isRunning, isTaskId, readEventChanges, readOptional, recentEvents, resultForRun, taskIdOf } from './data.mjs';

const pageFile = new URL('../../assets/ui/index.html', import.meta.url);
const loopback = new Set(['127.0.0.1', '::1', 'localhost']);
const configBodyLimit = 256 * 1024;

function isDashboardRequest(request, origin) {
  return (!request.headers.origin || request.headers.origin === origin) && request.headers['sec-fetch-site'] !== 'cross-site';
}

async function readConfigBody(request) {
  if (Number(request.headers['content-length']) > configBodyLimit) {
    request.resume();
    return { status: 413, error: 'Configuration body exceeds 256 KB.' };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > configBodyLimit) {
      request.resume();
      return { status: 413, error: 'Configuration body exceeds 256 KB.' };
    }
    chunks.push(chunk);
  }
  try {
    return { body: size ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) : undefined };
  } catch {
    return { status: 400, error: 'Invalid JSON body.' };
  }
}

async function changeConfig(request, response, { services, origin, reset, validateOnly }) {
  if (!isDashboardRequest(request, origin)) {
    return json(response, 403, { error: 'Configuration changes require a dashboard request.' });
  }
  const { body, status, error } = await readConfigBody(request);
  if (status) {
    if (status === 413) response.setHeader('Connection', 'close');
    return json(response, status, { error });
  }
  try {
    if (reset) {
      if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
        throw new TypeError('Expected an object for reset options.');
      }
      return json(response, 200, { ok: true, ...await services.resetConfig() });
    }
    if (body == null || !Object.hasOwn(body, 'config')) throw new TypeError('Expected a config field in the request body.');
    if (validateOnly) {
      validateConfig(body?.config);
      return json(response, 200, { ok: true });
    }
    return json(response, 200, { ok: true, ...await services.saveConfig(body?.config) });
  } catch (error) {
    if (error instanceof TypeError) return json(response, 400, { error: error.message });
    throw error;
  }
}

function text(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(value);
}

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Serves the prompt sent to a run, or the result document it produced, as plain text for direct viewing.
async function serveTaskFile(response, { task, id, kind, run, homeDir }) {
  const runs = Array.isArray(task.runs) ? task.runs : [];
  const runInfo = run ? runs.find(entry => entry.run === run) : runs.at(-1);
  let file;
  if (kind === 'prompt') {
    const number = runInfo?.run ?? run ?? 1;
    file = path.join(taskDir(homeDir, id), `prompt-${String(number).padStart(2, '0')}.md`);
  } else {
    file = runInfo?.resultDoc ?? task.resultDoc;
    if (!file) return text(response, 404, 'This task has no result document.');
    if (!task.session || !isInside(sessionDir(homeDir, task.session), file)) {
      return text(response, 403, 'Result document is outside the task session folder.');
    }
  }
  try {
    return text(response, 200, await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return text(response, 404, kind === 'prompt' ? 'Prompt file not found.' : 'Result document has not been written yet.');
    throw error;
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

/**
 * Build the platform-specific command and arguments used to open the dashboard URL.
 * Windows uses `cmd.exe /d /c start` because `powershell.exe` exits without running `-Command` when spawned `detached: true`.
 */
export function browserLaunchCommand(url, platform = process.platform, env = process.env) {
  if (platform === 'win32') return [env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '', url]];
  if (platform === 'darwin') return ['open', [url]];
  return ['xdg-open', [url]];
}

function openInBrowser(url) {
  const [program, args] = browserLaunchCommand(url);
  const browser = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true });
  browser.on('error', () => {});
  browser.unref();
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function streamEvents(response, { store, homeDir, eventPollMs, clients }) {
  if (response.destroyed) return;
  let closed = false;
  let polling = false;
  let previous = new Map();
  let cursors = new Map();
  let pollTimer;
  let heartbeat;

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(heartbeat);
    clients.delete(close);
    response.end();
  }

  async function send(type, data) {
    if (closed || response.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)) return;
    await new Promise(resolve => {
      const done = () => {
        response.off('drain', done);
        response.off('close', done);
        resolve();
      };
      response.once('drain', done);
      response.once('close', done);
    });
  }

  async function poll(initial = false) {
    if (polling || closed) return;
    polling = true;
    try {
      const tasks = await store.listTasks({ homeDir });
      const current = new Map(tasks.map(task => [taskIdOf(task), JSON.stringify(task)]));
      const changes = await Promise.all(tasks.map(async task => {
        const id = taskIdOf(task);
        return [id, await readEventChanges(store, id, homeDir, cursors.get(id), { summarize: true })];
      }));
      if (closed) return;
      if (initial) {
        await send('snapshot', { tasks });
      } else {
        const changed = tasks.filter(task => current.get(taskIdOf(task)) !== previous.get(taskIdOf(task)));
        const removed = [...previous.keys()].filter(id => !current.has(id));
        if (changed.length || removed.length) await send('tasks', { tasks: changed, removed });
        for (const [taskId, { events }] of changes) {
          for (const event of events) await send('task_event', { taskId, event });
        }
      }
      previous = current;
      cursors = new Map(changes.map(([taskId, change]) => [taskId, change.cursor]));
    } catch {
      // Reconnecting clients receive a fresh snapshot if the store becomes unavailable.
      close();
    } finally {
      polling = false;
    }
  }

  clients.add(close);
  response.once('close', close);
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  response.flushHeaders();
  pollTimer = setInterval(() => void poll(), eventPollMs);
  heartbeat = setInterval(() => {
    if (!closed && !response.writableNeedDrain) response.write(': heartbeat\n\n');
  }, 15_000);
  void poll(true);
}

export async function startWebServer({
  homeDir, store, cancelTask, getAgents, getRoles, getQuota, getConfig, saveConfig, resetConfig,
  getModels, refreshModels, openAccountShell,
  host = '127.0.0.1', port = 47821,
  openBrowser = false, allowPortFallback = true, eventPollMs = 800
} = {}) {
  if (!loopback.has(host)) throw new Error('The dashboard requires a loopback host.');
  const services = createServices({
    homeDir, store, cancelTask, getAgents, getRoles, getQuota, getConfig, saveConfig, resetConfig,
    getModels, refreshModels, openAccountShell
  });
  const clients = new Set();
  let closing;
  const server = http.createServer(async (request, response) => {
    try {
      response.setHeader('X-Content-Type-Options', 'nosniff');
      const authority = new URL(`http://${request.headers.host}`);
      if (!loopback.has(authority.hostname.replace(/^\[|\]$/g, '')) || authority.username ||
          Number(authority.port || 80) !== request.socket.localPort) {
        return json(response, 403, { error: 'Invalid dashboard host.' });
      }
      const url = new URL(request.url, authority);
      if (url.origin !== authority.origin) return json(response, 400, { error: 'Invalid request target.' });
      const { pathname, searchParams } = url;
      if (request.method === 'GET') {
        if (pathname === '/') {
          const page = await readFile(pageFile, 'utf8');
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'" });
          return response.end(page.replace('__TASK_STATUSES__', JSON.stringify(TASK_STATUS))
            .replace('__EVENT_TYPES__', JSON.stringify(EVENT_TYPES)).replaceAll('__APP_NAME__', APP_NAME));
        }
        if (pathname === '/api/health') return json(response, 200, { ok: true, app: APP_NAME, version: APP_VERSION });
        if (pathname === '/api/config') return json(response, 200, await services.getConfig());
        if (pathname === '/api/roles') return json(response, 200, { roles: await services.roles() });
        if (pathname === '/api/agents') return json(response, 200, { agents: await services.agents({ connections: searchParams.get('connections') === '1' }) });
        if (pathname === '/api/models') return json(response, 200, await services.models());
        if (pathname === '/api/quota') return json(response, 200, { quotas: await services.quotas(searchParams.get('agent') || undefined) });
      }

      if (request.method === 'POST' && pathname === '/api/agents/test-connection') {
        if (!isDashboardRequest(request, authority.origin)) {
          return json(response, 403, { error: 'Connection tests require a dashboard request.' });
        }
        const { body, status, error } = await readConfigBody(request);
        if (status) {
          if (status === 413) response.setHeader('Connection', 'close');
          return json(response, status, { error });
        }
        if (!body || typeof body.agent !== 'string' || !body.agent.trim()
          || (Object.hasOwn(body, 'definition') && Object.hasOwn(body, 'executable'))) {
          return json(response, 400, { error: 'Specify an agent and at most one connection override.' });
        }
        try {
          return json(response, 200, await services.testAgentConnection(body.agent, body));
        } catch (error) {
          if (error instanceof TypeError) return json(response, 400, { error: error.message });
          throw error;
        }
      }

      if (request.method === 'POST' && pathname === '/api/agents/open-shell') {
        if (!isDashboardRequest(request, authority.origin)) {
          return json(response, 403, { error: 'Opening an account shell requires a dashboard request.' });
        }
        const { body, status, error } = await readConfigBody(request);
        if (status) {
          if (status === 413) response.setHeader('Connection', 'close');
          return json(response, status, { error });
        }
        if (!body || typeof body.agent !== 'string' || !body.agent.trim()) {
          return json(response, 400, { error: 'Specify an agent and account home directory.' });
        }
        const agentId = body.agent.trim();
        if (agentId !== 'agy' && (typeof body.home !== 'string' || !body.home.trim())) {
          return json(response, 400, { error: 'Account home directory is required.' });
        }
        try {
          return json(response, 200, await services.openAccountShell(agentId, body));
        } catch (error) {
          if (error instanceof TypeError) return json(response, 400, { error: error.message });
          throw error;
        }
      }

      if (request.method === 'POST' && pathname === '/api/models/refresh') {
        if (!isDashboardRequest(request, authority.origin)) {
          return json(response, 403, { error: 'Model refresh requires a dashboard request.' });
        }
        const { body, status, error } = await readConfigBody(request);
        if (status) {
          if (status === 413) response.setHeader('Connection', 'close');
          return json(response, status, { error });
        }
        if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
          return json(response, 400, { error: 'Expected an object for refresh options.' });
        }
        const agent = body?.agent ?? (searchParams.get('agent') || undefined);
        if (agent !== undefined && typeof agent !== 'string') {
          return json(response, 400, { error: 'agent: expected a string.' });
        }
        return json(response, 200, await services.refreshModels(agent?.trim() || undefined));
      }

      const reset = request.method === 'POST' && pathname === '/api/config/reset';
      const validateOnly = request.method === 'POST' && pathname === '/api/config/validate';
      const save = pathname === '/api/config' && ['PUT', 'POST'].includes(request.method);
      if (save || reset || validateOnly) {
        return await changeConfig(request, response, { services, origin: authority.origin, reset, validateOnly });
      }

      const fileMatch = request.method === 'GET' && /^\/api\/tasks\/([^/]+)\/(prompt|doc)(?:\/(\d+))?$/.exec(pathname);
      if (fileMatch) {
        const fileId = decodeURIComponent(fileMatch[1]);
        if (!isTaskId(fileId)) return json(response, 400, { error: 'Invalid task ID.' });
        const fileOptions = { homeDir: await services.home() };
        const fileStore = await services.store();
        const fileTask = await readOptional((taskId, opts) => fileStore.readTask(taskId, opts), fileId, fileOptions);
        if (!fileTask) return json(response, 404, { error: 'Task not found.' });
        return await serveTaskFile(response, { task: fileTask, id: fileId, kind: fileMatch[2],
          run: fileMatch[3] ? Number(fileMatch[3]) : undefined, homeDir: fileOptions.homeDir });
      }
      const match = /^\/api\/tasks\/([^/]+)(\/cancel)?$/.exec(pathname);
      const list = request.method === 'GET' && pathname === '/api/tasks';
      const events = request.method === 'GET' && pathname === '/api/events';
      const detail = request.method === 'GET' && match && !match[2];
      const cancel = request.method === 'POST' && match?.[2];
      if (!list && !events && !detail && !cancel) return json(response, 404, { error: 'Route not found.' });
      const options = { homeDir: await services.home() };
      const taskStore = await services.store();
      if (events) return streamEvents(response, { store: taskStore, ...options, eventPollMs, clients });
      if (list) {
        const status = searchParams.get('status') || undefined;
        const agent = searchParams.get('agent') || undefined;
        const limit = searchParams.has('limit') ? Number(searchParams.get('limit')) : undefined;
        if ((status && !Object.values(TASK_STATUS).includes(status)) ||
            (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0))) {
          return json(response, 400, { error: 'Invalid status or limit.' });
        }
        const filters = { ...options };
        if (status) filters.status = status;
        if (agent) filters.agent = agent;
        for (const key of ['role', 'account', 'query']) {
          const value = searchParams.get(key);
          if (value) filters[key] = value;
        }
        const days = Number(searchParams.get('days'));
        if (Number.isSafeInteger(days) && days >= 1) filters.days = days;
        if (limit !== undefined) filters.limit = limit;
        const tasks = limit === 0 ? [] : await taskStore.listTasks(filters);
        return json(response, 200, { tasks });
      }

      const id = decodeURIComponent(match[1]);
      if (!isTaskId(id)) return json(response, 400, { error: 'Invalid task ID.' });
      if (cancel && !isDashboardRequest(request, authority.origin)) {
        return json(response, 403, { error: 'Cancellation requires a dashboard request.' });
      }
      const lookup = () => readOptional((taskId, opts) => taskStore.readTask(taskId, opts), id, options);
      const task = await lookup();
      if (!task) return json(response, 404, { error: 'Task not found.' });
      if (cancel) {
        if (!isRunning(task)) return json(response, 200, { cancelled: false, task });
        const result = await services.cancel(id, 'Cancelled from web dashboard');
        const updated = result?.task ?? (result?.status ? result : await lookup()) ?? task;
        const cancelled = result?.cancelled ?? (result === false ? false : updated.status === TASK_STATUS.CANCELLED);
        return json(response, 200, { cancelled, task: updated });
      }
      const [timeline, result] = await Promise.all([
        recentEvents(taskStore, id, { ...options, summarize: true }),
        readOptional((taskId, opts) => taskStore.readResult(taskId, opts), id, options)
      ]);
      return json(response, 200, { task, events: timeline, result: resultForRun(task, result) });
    } catch (error) {
      if (response.headersSent) return response.end();
      return json(response, error instanceof URIError ? 400 : 500, { error: error.message });
    }
  });

  try {
    await listen(server, host, port);
  } catch (error) {
    if (error.code !== 'EADDRINUSE' || !allowPortFallback || port === 0) throw error;
    await listen(server, host, 0);
  }
  const address = server.address();
  const url = `http://${host === '::1' ? '[::1]' : host}:${address.port}`;
  if (openBrowser) openInBrowser(url);
  return {
    url, host, port: address.port, server,
    close() {
      if (closing) return closing;
      for (const close of clients) close();
      closing = new Promise((resolve, reject) => server.close(error => {
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
        else resolve();
      }));
      server.closeAllConnections();
      return closing;
    }
  };
}
