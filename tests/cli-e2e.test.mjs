import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { BIN_PATH, APP_VERSION, EVENT_TYPES, TASK_STATUS } from '../src/contracts.mjs';
import { appendEvent, createTask, indexPath, taskMetaPath } from '../src/core/store.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 5_000
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}

function runProcess(command, args, { homeDir, input, timeoutMs = 15_000, children, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: path.dirname(BIN_PATH),
      env: { ...process.env, ...env, AI_COMPANION_HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    children?.add(child);
    let stdout = '';
    let stderr = '';
    let timer;
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      children?.delete(child);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      children?.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
    timer = setTimeout(() => killProcessTree(child.pid), timeoutMs);
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

async function cli(homeDir, args, options = {}) {
  const result = await runProcess(process.execPath, [BIN_PATH, ...args], { homeDir, ...options });
  assert.equal(result.code, 0,
    `node ${path.relative(process.cwd(), BIN_PATH)} ${args.join(' ')} exited ${result.code}\n${result.stderr}\n${result.stdout}`);
  return result;
}

async function cliJson(homeDir, args, options) {
  const { stdout } = await cli(homeDir, args, options);
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`Expected JSON from aic ${args.join(' ')}; got:\n${stdout}`, { cause: error });
  }
}

test('detached run and resume return the assigned account and report assignment failure', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-detached-account-'));
  const workerPids = new Set();
  t.after(async () => {
    for (const pid of workerPids) killProcessTree(pid);
    await rm(homeDir, { recursive: true, force: true });
  });
  const adapterDir = path.join(homeDir, 'adapters');
  await mkdir(adapterDir);
  await writeFile(path.join(homeDir, 'accounts.json'), JSON.stringify({
    'mock-account': { default: { home: homeDir } }
  }));
  await writeFile(path.join(adapterDir, 'mock-account.mjs'), `
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    export default () => ({
      id: 'mock-account', displayName: 'Account fixture', kind: 'plugin',
      capabilities: { streaming: false, multiAccount: true, resume: true, quotaAware: false, sandboxModes: ['read-only'] },
      async checkAvailability() { return { available: true }; },
      async execute({ cwd, runNumber }) {
        while (!existsSync(cwd + '/finish-' + runNumber)) await delay(25);
        return { rawOutput: 'done', exitCode: 0, sessionId: 'fixture-session' };
      }
    });
  `);
  const flags = ['-a', 'mock-account', '-m', 'fixture', '-e', 'medium', '--sandbox', 'read-only',
    '--cwd', homeDir, '--no-protocol', '-d', '--json'];
  const started = await cliJson(homeDir, ['run', 'fixture prompt', ...flags]);
  workerPids.add(started.pid);
  assert.equal(started.account, 'default');
  assert.equal(started.status, 'running');
  await writeFile(path.join(homeDir, 'finish-1'), '');
  await cli(homeDir, ['watch', started.taskId, '--timeout-ms', '5000']);
  workerPids.delete(started.pid);

  const resumed = await cliJson(homeDir, ['resume', started.taskId, '-d', '--json']);
  workerPids.add(resumed.pid);
  assert.equal(resumed.account, 'default');
  assert.equal(resumed.runNumber, 2);
  assert.equal(resumed.status, 'running');
  await writeFile(path.join(homeDir, 'finish-2'), '');
  await cli(homeDir, ['watch', resumed.taskId, '--timeout-ms', '5000']);
  workerPids.delete(resumed.pid);

  const failed = await runProcess(process.execPath,
    [BIN_PATH, 'run', 'fixture prompt', ...flags, '--exclude', 'default'], { homeDir });
  assert.equal(failed.code, 1);
  const info = JSON.parse(failed.stdout);
  assert.equal(info.account, null);
  assert.equal(info.status, 'failed');
  assert.match(info.errorMessage, /No available accounts/);
});

test('ps defaults to recent and active tasks and supports history and search filters', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-ps-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const fields = { agent: 'agy', role: 'reviewer', account: 'worker-a' };
  const recent = createTask({ ...fields, status: TASK_STATUS.COMPLETED }, 'recent', { homeDir });
  const old = createTask({ ...fields, status: TASK_STATUS.COMPLETED }, 'old', { homeDir });
  const active = createTask({ status: TASK_STATUS.RUNNING }, 'active', { homeDir });
  for (const task of [old, active]) {
    await writeFile(taskMetaPath(homeDir, task.taskId), JSON.stringify({
      ...task, updatedAt: '2020-01-01T00:00:00.000Z'
    }));
  }
  await rm(indexPath(homeDir));
  const ids = async (...args) => (await cliJson(homeDir, ['ps', ...args, '--json'])).map(task => task.taskId);
  assert.deepEqual(await ids(), [recent.taskId, active.taskId]);
  assert.deepEqual(await ids('--all'), [recent.taskId, active.taskId, old.taskId]);
  assert.deepEqual(await ids('--limit', '3', '-a', 'agy'), [recent.taskId, old.taskId]);
  assert.deepEqual(await ids('--days', '1', '-r', 'reviewer', '--account', 'worker-a', '-q', 'WORKER'), [recent.taskId]);
});

test('tool logs show call IDs and reveal details only for the selected call', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-tool-logs-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const options = { homeDir };
  const { taskId } = createTask({ status: TASK_STATUS.COMPLETED }, 'inspect calls', options);
  for (const [type, toolCallId, summary] of [
    [EVENT_TYPES.TOOL_START, 'call-1', 'first full command'],
    [EVENT_TYPES.TOOL_START, 'call-2', 'second full command'],
    [EVENT_TYPES.TOOL_END, 'call-2', 'second full command'],
    [EVENT_TYPES.TOOL_END, 'call-1', 'first full command'],
    [EVENT_TYPES.TOOL_START, undefined, 'legacy full command']
  ]) {
    appendEvent(taskId, { type, toolCallId, tool: 'commandExecution', summary }, options);
  }

  const logs = await cli(homeDir, ['logs', taskId]);
  assert.deepEqual([...logs.stdout.matchAll(/tool\.(start|end) commandExecution (call-[12])/g)].map(match => match[0]),
    ['tool.start commandExecution call-1', 'tool.start commandExecution call-2',
      'tool.end commandExecution call-2', 'tool.end commandExecution call-1']);
  assert.doesNotMatch(logs.stdout, /full command/);
  const watch = await cli(homeDir, ['watch', taskId]);
  assert.match(watch.stderr, /tool\.start commandExecution call-1/);
  assert.doesNotMatch(watch.stderr, /full command/);
  const show = await cliJson(homeDir, ['show', taskId, '--json']);
  assert.equal(show.events[0].tool, 'commandExecution');
  assert.equal(show.events[0].toolCallId, 'call-1');
  assert.doesNotMatch(JSON.stringify(show), /full command/);
  const response = await createMcpServer({ homeDir }).handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_task', arguments: { taskId } }
  });
  const mcp = JSON.parse(response.result.content[0].text);
  assert.deepEqual(mcp.events, show.events);

  const details = await cliJson(homeDir, ['logs', taskId, '--tool-call', 'call-2']);
  assert.deepEqual(details.map(event => [event.type, event.summary]), [
    ['tool.start', 'second full command'],
    ['tool.end', 'second full command']
  ]);
});

test('account shell applies the selected profile and returns the shell exit code', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'aic-shell-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const profile = path.join(homeDir, 'worker profile');
  await writeFile(path.join(homeDir, 'accounts.json'), JSON.stringify({ codex: { worker: { home: profile } } }));
  const windows = process.platform === 'win32';
  const input = windows ? '[Console]::WriteLine($env:CODEX_HOME)\r\nexit 7\r\n' : 'printf "%s\\n" "$CODEX_HOME"\nexit 7\n';
  const result = await runProcess(process.execPath, [BIN_PATH, 'shell', 'codex', 'worker'], {
    homeDir, input, env: { CODEX_HOME: 'inherited-profile', SHELL: '/bin/sh' }
  });
  assert.equal(result.code, 7, result.stderr);
  assert.ok(result.stdout.includes(profile), result.stdout);

  const missing = await runProcess(process.execPath, [BIN_PATH, 'shell', 'codex', 'missing'], { homeDir });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Unknown account 'missing' for 'codex'/);
});

async function readCalls(homeDir) {
  try {
    const text = await readFile(path.join(homeDir, 'mjs-calls.jsonl'), 'utf8');
    return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function waitForCall(homeDir, predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let calls = [];
  while (Date.now() < deadline) {
    calls = await readCalls(homeDir);
    if (calls.some(predicate)) return calls;
    await delay(25);
  }
  assert.fail(`Timed out waiting for mock adapter call; observed ${JSON.stringify(calls)}`);
}

function createMcpClient(homeDir, children) {
  const child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
    cwd: path.dirname(BIN_PATH),
    env: { ...process.env, AI_COMPANION_HOME: homeDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  children.add(child);
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  const early = new Map();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  lines.on('line', line => {
    let response;
    try { response = JSON.parse(line); } catch (error) {
      for (const waiter of pending.values()) waiter.reject(new Error(`Invalid MCP JSON line: ${line}`, { cause: error }));
      return;
    }
    const key = String(response.id);
    const waiter = pending.get(key);
    if (waiter) {
      pending.delete(key);
      clearTimeout(waiter.timer);
      waiter.resolve(response);
    } else {
      early.set(key, response);
    }
  });
  child.once('error', error => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  child.once('close', code => {
    children.delete(child);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP subprocess closed with code ${code}: ${stderr}`));
    }
    pending.clear();
  });

  return {
    child,
    request(id, method, params = {}) {
      const key = String(id);
      if (early.has(key)) {
        const response = early.get(key);
        early.delete(key);
        return Promise.resolve(response);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(key);
          reject(new Error(`Timed out waiting for MCP response ${id}: ${stderr}`));
        }, 15_000);
        pending.set(key, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', error => {
          if (!error) return;
          clearTimeout(timer);
          pending.delete(key);
          reject(error);
        });
      });
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.stdin.end();
      const closed = once(child, 'close');
      const timer = setTimeout(() => killProcessTree(child.pid), 3_000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
      children.delete(child);
    }
  };
}

function parseToolValue(response) {
  assert.equal(response?.jsonrpc, '2.0');
  assert.ok(response.result?.content?.[0]?.text, 'MCP tool reply has JSON text content');
  const value = JSON.parse(response.result.content[0].text);
  assert.equal(response.result.isError, undefined, JSON.stringify(value));
  return value;
}

test('CLI subprocess and MCP stdio workflows use isolated mock adapters end to end', async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'ai-companion-cli-e2e-'));
  const children = new Set();
  const workerPids = new Set();
  let mcp;
  t.after(async () => {
    await mcp?.close();
    for (const pid of workerPids) killProcessTree(pid);
    for (const child of children) killProcessTree(child.pid);
    await Promise.all([...children].map(child => Promise.race([once(child, 'close'), delay(2_000)])));
    await rm(homeDir, { recursive: true, force: true });
  });

  // The public binary exposes version/help without needing a configured home.
  const version = await cli(homeDir, ['--version'], { children });
  assert.equal(version.stdout.trim(), APP_VERSION);
  const help = await cli(homeDir, ['help'], { children });
  assert.match(help.stdout, /Usage: aic <command>/);
  assert.match(help.stdout, /run \[prompt\.\.\.\]/);

  const initialized = await cliJson(homeDir, ['init', '--json'], { children });
  assert.equal(initialized.path, path.join(homeDir, 'config.json'));

  const workDir = path.join(homeDir, 'workspace');
  const adapterDir = path.join(homeDir, 'adapters');
  await mkdir(workDir, { recursive: true });
  await mkdir(adapterDir, { recursive: true });
  const jsonWorker = path.join(homeDir, 'mock-json-worker.mjs');
  await writeFile(jsonWorker, [
    "let prompt = '';",
    "for await (const chunk of process.stdin) prompt += chunk.toString();",
    "process.stdout.write(JSON.stringify({ session_id: 'json-session-1', result: { adapter: 'json', prompt } }) + '\\n');"
  ].join('\n'));
  await writeFile(path.join(adapterDir, 'mock-json.json'), JSON.stringify({
    type: 'cli', id: 'mock-json', displayName: 'Mock JSON Adapter', command: process.execPath,
    args: [jsonWorker], resumeArgs: ['--resume', '{{sessionId}}'], promptViaStdin: true,
    outputFormat: 'json', outputField: 'result', sessionIdField: 'session_id',
    sandboxModes: ['read-only', 'workspace-write', 'danger']
  }, null, 2));

  await writeFile(path.join(adapterDir, 'mock-mjs.mjs'), [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const output = { status: "completed", summary: "Mock structured result.", changed_files: [], verification: [], blockers: [] };',
    'const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));',
    'export default function createMockAdapter({ homeDir }) {',
    '  return {',
    '    id: "mock-mjs", displayName: "Mock MJS Adapter", kind: "plugin",',
    '    capabilities: { streaming: true, resume: true, structuredOutput: "prompt-enforced", sandboxModes: ["read-only", "workspace-write", "danger"], multiAccount: false, quotaAware: false },',
    '    async checkAvailability() { return { available: true, version: "local fixture" }; },',
    '    async execute(ctx) {',
    '      const match = /MOCK_MODE:([a-z-]+)/.exec(ctx.prompt);',
    '      const mode = ctx.prompt.includes("Continue the existing task.") ? "resume" : match?.[1] ?? "repair-turn";',
    '      const call = { taskId: ctx.taskId, runNumber: ctx.runNumber, mode, model: ctx.model, sandbox: ctx.sandbox, cwd: ctx.cwd, sessionId: ctx.sessionId, prompt: ctx.prompt };',
    '      fs.appendFileSync(path.join(homeDir, "mjs-calls.jsonl"), JSON.stringify(call) + "\\n");',
    '      ctx.logRaw?.(`mock-mjs:${mode}:run${ctx.runNumber}`);',
    '      if (mode === "repair" || mode === "repair-turn") {',
    '        if (!ctx.sessionId) return { rawOutput: "missing frontmatter", exitCode: 0, sessionId: "native-mjs-session" };',
    '        return { rawOutput: "---\\nstatus: completed\\nsummary: Mock structured result.\\n---\\nDone.", exitCode: 0, sessionId: ctx.sessionId };',
    '      }',
    '      if (["watch", "fanin-slow", "fanin-fast", "cancel", "abandon", "mcp"].includes(mode)) {',
    '        ctx.emit({ type: "progress.report", text: `[progress 1/2] ${mode}` });',
    '        if (mode === "fanin-slow") {',
    '          while (!fs.existsSync(path.join(homeDir, "release-fanin-slow"))) await sleep(25);',
    '        } else if (mode === "cancel" || mode === "abandon") await sleep(30_000);',
    '        else await sleep(mode === "fanin-fast" ? 150 : mode === "watch" ? 700 : 100);',
    '      }',
    '      return { rawOutput: JSON.stringify({ adapter: "mjs", mode }), exitCode: 0, sessionId: ctx.sessionId ?? "native-mjs-session" };',
    '    }',
    '  };',
    '}'
  ].join('\n'));

  const config = JSON.parse(await readFile(path.join(homeDir, 'config.json'), 'utf8'));
  assert.equal(Object.hasOwn(config, 'roles'), false, 'init stores roles in roles.json');
  config.watchdog = { inactivityMs: 30_000, initialReportMs: 30_000, noReportMs: 30_000,
    repeatMs: 30_000, exitGraceMs: 30_000, silenceTimeoutMs: 5_000 };
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(config, null, 2));

  const rolesConfig = JSON.parse(await readFile(path.join(homeDir, 'roles.json'), 'utf8'));
  rolesConfig['e2e-custom'] = {
    description: 'Local E2E repair and resume role.', agent: 'mock-mjs', model: 'fixture-model-v1',
    effort: 'high', sandbox: 'danger', schema: 'code-change', cwd: workDir
  };
  await writeFile(path.join(homeDir, 'roles.json'), JSON.stringify(rolesConfig, null, 2));

  const roles = await cliJson(homeDir, ['roles', '--json'], { children });
  assert.ok(Array.isArray(roles));
  assert.equal(roles.find(role => role.name === 'e2e-custom')?.agent, 'mock-mjs');
  const agents = await cliJson(homeDir, ['agents', '--json'], { children, timeoutMs: 20_000 });
  assert.ok(Array.isArray(agents));
  assert.ok(agents.some(agent => agent.id === 'mock-json'), 'the declarative JSON adapter is registered');
  assert.ok(agents.some(agent => agent.id === 'mock-mjs' && agent.available));

  // --agent=value and -- preserve a leading-dash token as prompt text.
  const jsonRun = await cliJson(homeDir, [
    'run', '--agent=mock-json', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--json', '--', '--literal-mock-prompt-token'
  ], { children });
  assert.equal(jsonRun.task.agent, 'mock-json');
  assert.equal(jsonRun.result.status, 'completed');
  assert.deepEqual(JSON.parse(jsonRun.result.rawOutput), {
    adapter: 'json', prompt: '--literal-mock-prompt-token'
  });
  const inlinePrompt = '  한글과 "따옴표" & $변수\n둘째 줄  ';
  const inlineRun = await cliJson(homeDir, [
    'run', '--agent=mock-json', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only',
    '--no-protocol', '--json', '--prompt', inlinePrompt
  ], { children });
  assert.equal(JSON.parse(inlineRun.result.rawOutput).prompt, inlinePrompt);
  const followupPrompt = '--후속 요청\n다음 줄';
  const inlineResume = await cliJson(homeDir, [
    'resume', inlineRun.task.taskId, '--no-protocol', '--json', `-p=${followupPrompt}`
  ], { children });
  assert.equal(JSON.parse(inlineResume.result.rawOutput).prompt, followupPrompt);
  const jsonLogs = await cli(homeDir, ['logs', jsonRun.task.taskId, '--raw'], { children });
  assert.match(jsonLogs.stdout, /json-session-1/);
  const followedLogs = await cli(homeDir, ['logs', jsonRun.task.taskId, '-f'], { children });
  assert.match(followedLogs.stdout, /task\.completed/);

  const rejectedOption = await runProcess(process.execPath, [BIN_PATH, 'run', 'should-not-run', '--running'], {
    homeDir, children
  });
  assert.notEqual(rejectedOption.code, 0);
  assert.match(rejectedOption.stderr, /Unknown option '--running' for run/);

  // Mock output omits frontmatter once, receives the saved native session
  // for the repair turn, then parses status cleanly.
  const foreground = await cliJson(homeDir, [
    'run', 'MOCK_MODE:repair', '--role', 'e2e-custom', '--json'
  ], { children });
  assert.equal(foreground.task.agent, 'mock-mjs');
  assert.equal(foreground.task.role, 'e2e-custom');
  assert.equal(foreground.task.model, 'fixture-model-v1');
  assert.equal(foreground.task.sandbox, 'danger');
  assert.equal(foreground.task.cwd, workDir);
  assert.equal(foreground.result.status, 'completed');
  assert.equal(foreground.result.repairAttempted, true);
  assert.equal(foreground.result.sessionId, 'native-mjs-session');
  assert.equal(foreground.result.reportStatus, 'completed');
  assert.equal(foreground.result.reportSummary, 'Mock structured result.');
  let mjsCalls = await readCalls(homeDir);
  const run1Calls = mjsCalls.filter(call => call.taskId === foreground.task.taskId && call.runNumber === 1);
  assert.match(run1Calls[0].prompt, /^\[startup-probe\]/);
  const repairCalls = run1Calls.slice(1);
  assert.equal(repairCalls.length, 2, 'an invalid schema response triggers exactly one repair execution');
  assert.equal(repairCalls[0].sessionId, null);
  assert.equal(repairCalls[1].sessionId, 'native-mjs-session');
  assert.match(repairCalls[1].prompt, /Repair the previous response/);

  const resumed = await cliJson(homeDir, [
    'resume', foreground.task.taskId, '--json'
  ], { children });
  assert.equal(resumed.task.runCount, 2);
  assert.equal(resumed.task.agent, 'mock-mjs');
  assert.equal(resumed.task.model, 'fixture-model-v1');
  assert.equal(resumed.task.sandbox, 'danger');
  assert.equal(resumed.task.cwd, workDir);
  assert.equal(resumed.task.agentSessionId, 'native-mjs-session');
  assert.equal(resumed.result.status, 'completed');
  mjsCalls = await readCalls(homeDir);
  const resumeCall = mjsCalls.find(call => call.taskId === foreground.task.taskId && call.runNumber === 2);
  assert.ok(resumeCall, 'resume invokes the saved mock agent');
  assert.equal(resumeCall.mode, 'resume');
  assert.equal(resumeCall.model, 'fixture-model-v1');
  assert.equal(resumeCall.sandbox, 'danger');
  assert.equal(resumeCall.cwd, workDir);
  assert.equal(resumeCall.sessionId, 'native-mjs-session');

  const directResult = await cliJson(homeDir, ['result', foreground.task.taskId, '--json'], { children });
  assert.equal(directResult.status, 'completed');
  assert.equal(Object.hasOwn(directResult, 'task'), false, 'result --json returns the core result directly');
  const shown = await cliJson(homeDir, ['show', foreground.task.taskId, '--json'], { children });
  assert.equal(shown.task.taskId, foreground.task.taskId);
  assert.ok(Array.isArray(shown.events));
  assert.equal(shown.result.status, 'completed');
  const listed = await cliJson(homeDir, ['ps', '--all', '--json'], { children });
  assert.ok(Array.isArray(listed));
  assert.deepEqual(listed.find(task => task.taskId === foreground.task.taskId), {
    taskId: shown.task.taskId,
    status: shown.task.status,
    agent: shown.task.agent,
    role: shown.task.role,
    account: shown.task.account,
    model: shown.task.model,
    effort: shown.task.effort,
    cwd: shown.task.cwd,
    owner: shown.task.owner,
    updatedAt: shown.task.updatedAt
  });

  // A detached run reports a PID. The first watch wakes at initial_report and
  // the second watch resumes its cursor until the final result is available.
  const detached = await cliJson(homeDir, [
    'run', 'MOCK_MODE:watch', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--detach', '--json'
  ], { children });
  workerPids.add(detached.pid);
  assert.equal(typeof detached.taskId, 'string');
  assert.ok(Number.isInteger(detached.pid) && detached.pid > 0);
  assert.ok(['starting', 'running'].includes(detached.status));
  await waitForCall(homeDir, call => call.taskId === detached.taskId && call.mode === 'watch');
  const alert = await cliJson(homeDir, [
    'watch', detached.taskId, '--wake-on-alert', '--json', '--poll-interval-ms', '10', '--timeout-ms', '5000'
  ], { children });
  assert.equal(alert.status, 'alert');
  assert.equal(alert.triggeredTaskId, detached.taskId);
  assert.equal(alert.alerts[0].kind, 'initial_report');
  const completedWatch = await cliJson(homeDir, [
    'watch', detached.taskId, '--json', '--poll-interval-ms', '10', '--timeout-ms', '5000'
  ], { children });
  assert.equal(completedWatch.status, 'completed');
  assert.equal(completedWatch.results[0].status, 'completed');
  workerPids.delete(detached.pid);

  // Fan-in watch --any wakes when either detached task completes while keeping
  // both task snapshots in the returned report; --all then drains the other.
  const fanInSlow = await cliJson(homeDir, [
    'run', 'MOCK_MODE:fanin-slow', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--detach', '--json'
  ], { children });
  const fanInFast = await cliJson(homeDir, [
    'run', 'MOCK_MODE:fanin-fast', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--detach', '--json'
  ], { children });
  for (const run of [fanInSlow, fanInFast]) {
    workerPids.add(run.pid);
    assert.ok(Number.isInteger(run.pid) && run.pid > 0);
  }
  await waitForCall(homeDir, call => call.taskId === fanInSlow.taskId && call.mode === 'fanin-slow');
  await waitForCall(homeDir, call => call.taskId === fanInFast.taskId && call.mode === 'fanin-fast');
  const anyWatch = await cliJson(homeDir, [
    'watch', fanInSlow.taskId, fanInFast.taskId, '--any', '--json', '--poll-interval-ms', '10', '--timeout-ms', '5000'
  ], { children });
  assert.equal(anyWatch.status, 'completed');
  assert.equal(anyWatch.triggeredTaskId, fanInFast.taskId);
  assert.deepEqual(new Set(anyWatch.tasks.map(task => task.taskId)), new Set([fanInSlow.taskId, fanInFast.taskId]));
  assert.equal(anyWatch.tasks.find(task => task.taskId === fanInSlow.taskId).status, 'running',
    'the slower fan-in worker remains active when --any returns');
  await writeFile(path.join(homeDir, 'release-fanin-slow'), 'continue');
  const allWatch = await cliJson(homeDir, [
    'watch', fanInSlow.taskId, fanInFast.taskId, '--all', '--json', '--poll-interval-ms', '10', '--timeout-ms', '5000'
  ], { children });
  assert.ok(allWatch.tasks.every(task => task.status === 'completed'));
  workerPids.delete(fanInSlow.pid);
  workerPids.delete(fanInFast.pid);

  // Cancel an active detached worker and confirm the returned core task state.
  const toCancel = await cliJson(homeDir, [
    'run', 'MOCK_MODE:cancel', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--detach', '--json'
  ], { children });
  workerPids.add(toCancel.pid);
  await waitForCall(homeDir, call => call.taskId === toCancel.taskId && call.mode === 'cancel');
  const cancelled = await cliJson(homeDir, ['cancel', toCancel.taskId, '--reason', 'E2E cleanup', '--json'], { children });
  assert.equal(cancelled.taskId, toCancel.taskId);
  assert.equal(cancelled.status, 'cancelled');
  workerPids.delete(toCancel.pid);

  const restarted = await cliJson(homeDir, ['resume', toCancel.taskId, '--json'], { children });
  assert.equal(restarted.result.status, 'completed');
  const restartCall = (await readCalls(homeDir)).find(call => call.taskId === toCancel.taskId && call.runNumber === 2);
  assert.ok(restartCall, 'resume invokes the worker after cancellation');
  assert.equal(restartCall.sessionId, null);
  assert.match(restartCall.prompt, /Verify the outcome of any interrupted operation/);
  assert.match(restartCall.prompt, /Original task request:\nMOCK_MODE:cancel/);

  // Kill one intentionally stuck detached worker so CLI gc reaps it as lost.
  const abandoned = await cliJson(homeDir, [
    'run', 'MOCK_MODE:abandon', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--no-protocol', '--detach', '--json'
  ], { children });
  workerPids.add(abandoned.pid);
  await waitForCall(homeDir, call => call.taskId === abandoned.taskId && call.mode === 'abandon');
  killProcessTree(abandoned.pid);
  await delay(100);
  const collected = await cliJson(homeDir, ['gc', '--json'], { children });
  assert.ok(collected.closed.some(task => task.taskId === abandoned.taskId && task.status === 'lost'));
  workerPids.delete(abandoned.pid);

  // MCP uses the real binary's stdio transport and shares the isolated home.
  mcp = createMcpClient(homeDir, children);
  const initializedMcp = await mcp.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  assert.equal(initializedMcp.result.serverInfo.name, 'ai-companion');
  assert.equal(initializedMcp.result.protocolVersion, '2024-11-05');
  const toolList = await mcp.request(2, 'tools/list');
  assert.ok(toolList.result.tools.some(tool => tool.name === 'run_task'));
  assert.ok(toolList.result.tools.some(tool => tool.name === 'wait_events'));
  assert.ok(toolList.result.tools.some(tool => tool.name === 'get_result'));

  const mcpRoles = parseToolValue(await mcp.request(3, 'tools/call', {
    name: 'list_roles', arguments: {}
  }));
  assert.ok(mcpRoles.roles.some(role => role.name === 'e2e-custom'));
  const mcpRun = parseToolValue(await mcp.request(4, 'tools/call', {
    name: 'run_task', arguments: {
      prompt: 'MOCK_MODE:mcp', agent: 'mock-mjs', model: 'mcp-fixture-model', effort: 'medium',
      sandbox: 'workspace-write', cwd: workDir, noProtocol: true
    }
  }));
  workerPids.add(mcpRun.pid);
  assert.ok(Number.isInteger(mcpRun.pid) && mcpRun.pid > 0);
  const mcpWait = parseToolValue(await mcp.request(5, 'tools/call', {
    name: 'wait_events', arguments: {
      taskIds: [mcpRun.taskId], any: true, wakeOnAlert: false,
      silenceTimeoutSec: 5, timeoutSec: 10
    }
  }));
  assert.equal(mcpWait.status, 'completed');
  assert.equal(mcpWait.tasks[0].taskId, mcpRun.taskId);
  const mcpResult = parseToolValue(await mcp.request(6, 'tools/call', {
    name: 'get_result', arguments: { taskId: mcpRun.taskId }
  }));
  assert.equal(mcpResult.status, 'completed');
  assert.equal(mcpResult.taskId, mcpRun.taskId);
  workerPids.delete(mcpRun.pid);

  // Configure an unavailable adapter and verify CLI dry-run + MCP run_task fall back to an overriding agent,
  // and verify explicit agent without an override uses agent defaultModel when the role uses default model.
  config.customAdapters = {
    'unavailable-mock': {
      type: 'cli',
      displayName: 'Unavailable Mock',
      command: 'definitely-missing-aic-binary-xyz',
      outputFormat: 'text',
      sandboxModes: ['read-only']
    }
  };
  config.agents ??= {};
  config.agents['mock-mjs'] = {};
  config.agents['mock-json'] = {};
  await writeFile(path.join(homeDir, 'config.json'), JSON.stringify(config, null, 2));

  rolesConfig['e2e-fallback'] = {
    description: 'Fallback role when primary is unavailable.',
    agent: 'unavailable-mock',
    model: 'missing-model',
    effort: 'high',
    sandbox: 'read-only',
    cwd: workDir,
    candidates: [
      { id: 'fallback', agent: 'mock-mjs', model: 'mjs-override-model', effort: 'low', sandbox: 'read-only' }
    ]
  };
  rolesConfig['e2e-default-model'] = {
    description: 'Role using default model.',
    agent: 'mock-mjs',
    model: null,
    effort: 'medium',
    sandbox: 'read-only',
    cwd: workDir
  };
  await writeFile(path.join(homeDir, 'roles.json'), JSON.stringify(rolesConfig, null, 2));

  const fallbackPreview = await cliJson(homeDir, [
    'run', '--role', 'e2e-fallback', '--dry-run', '--json', 'probe'
  ], { children });
  assert.equal(fallbackPreview.plan.agent, 'mock-mjs');
  assert.equal(fallbackPreview.plan.model, 'mjs-override-model');
  assert.equal(fallbackPreview.plan.effort, 'low');

  const missingModelPreview = await runProcess(process.execPath, [
    BIN_PATH, 'run', '--role', 'e2e-default-model', '--agent', 'mock-json', '--dry-run', '--json', 'probe'
  ], { homeDir, children });
  assert.notEqual(missingModelPreview.code, 0);
  assert.match(missingModelPreview.stderr, /A model is required/);

  await mcp.close();
  mcp = createMcpClient(homeDir, children);
  await mcp.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
  const mcpFallbackRun = parseToolValue(await mcp.request(2, 'tools/call', {
    name: 'run_task',
    arguments: { prompt: 'MOCK_MODE:mcp-fallback', role: 'e2e-fallback', cwd: workDir, noProtocol: true }
  }));
  workerPids.add(mcpFallbackRun.pid);
  assert.equal(mcpFallbackRun.agent, 'mock-mjs');
  assert.equal(mcpFallbackRun.model, 'mjs-override-model');
  assert.equal(mcpFallbackRun.effort, 'low');
  const mcpFallbackWait = parseToolValue(await mcp.request(3, 'tools/call', {
    name: 'wait_events',
    arguments: { taskIds: [mcpFallbackRun.taskId], any: true, wakeOnAlert: false, silenceTimeoutSec: 5, timeoutSec: 10 }
  }));
  assert.equal(mcpFallbackWait.status, 'completed');
  workerPids.delete(mcpFallbackRun.pid);

  // Verify --exclude CLI flag in help, dry-run planning, and conflict rejection with --account.
  const helpRun = await cli(homeDir, ['help', 'run'], { children });
  assert.match(helpRun.stdout, /--exclude <a,b>/);

  const excludePreview = await cliJson(homeDir, [
    'run', '--agent', 'mock-mjs', '--model', 'm', '--effort', 'medium', '--sandbox', 'read-only', '--exclude', 'acc-a,acc-b', '--dry-run', '--json', 'probe'
  ], { children });
  assert.equal(excludePreview.plan.exclude, 'acc-a,acc-b');

  const conflict = await runProcess(process.execPath, [
    BIN_PATH, 'run', '--agent', 'mock-mjs', '--account', 'acc-a', '--exclude', 'acc-b', '--dry-run', 'probe'
  ], { homeDir, children });
  assert.notEqual(conflict.code, 0);
  assert.match(conflict.stderr, /cannot be combined/);

  const badExclude = await runProcess(process.execPath, [
    BIN_PATH, 'run', '--agent', 'mock-mjs', '--exclude', 'acc-a,,acc-b', '--dry-run', 'probe'
  ], { homeDir, children });
  assert.notEqual(badExclude.code, 0);
  assert.match(badExclude.stderr, /--exclude requires a comma-separated list/);
});
