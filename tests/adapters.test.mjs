import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAcpAdapter } from '../src/adapters/acp/index.mjs';
import { parseCommandCodeQuota } from '../src/adapters/acp/command-code-quota.mjs';
import { createAgyAdapter, parseAgyStreamEvent } from '../src/adapters/agy/index.mjs';
import { parseAgyQuota } from '../src/adapters/agy/quota.mjs';
import { createClaudeAdapter, parseClaudeStreamEvent } from '../src/adapters/claude/index.mjs';
import { createCodexAdapter } from '../src/adapters/codex/index.mjs';
import {
  fetchAccountRateLimits, lastRateLimits, latestRollouts, parseCodexRateLimits,
  readAccountUsage, readServerUsageAsync
} from '../src/adapters/codex/quota.mjs';
import { createDeclarativeAdapter } from '../src/adapters/declarative/index.mjs';
import { createAdapterRegistry } from '../src/adapters/registry.mjs';
import { createLineSplitter, classifyCommonFailure, spawnAgentProcess } from '../src/adapters/common.mjs';
import { summarizeToolEvent } from '../src/contracts.mjs';

function context(overrides = {}) {
  return {
    taskId: 'task-test', runNumber: 1, prompt: 'do the work', cwd: process.cwd(),
    model: null, effort: null, sandbox: 'read-only', sessionId: null,
    schema: null, schemaPath: null, account: null, accountHome: null,
    env: {}, signal: new AbortController().signal, emit() {}, logRaw() {},
    ...overrides
  };
}

const tempRoots = new Set();
const liveChildren = new Set();

function trackChild(child) {
  liveChildren.add(child);
  child.once('close', () => liveChildren.delete(child));
  return child;
}

after(async () => {
  const children = [...liveChildren];
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await Promise.all(children.map(child => Promise.race([
    new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', resolve);
    }),
    new Promise(resolve => setTimeout(resolve, 1_000))
  ])));
  await Promise.all([...tempRoots].map(root => fs.promises.rm(root, { recursive: true, force: true })));
});

async function makeTempRoot() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ai-companion-adapters-'));
  tempRoots.add(root);
  return root;
}

async function writeFixture(root, name, source) {
  const filename = path.join(root, name);
  await fs.promises.writeFile(filename, source, 'utf8');
  return filename;
}

function withTimeout(promise, milliseconds = 8_000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${milliseconds} ms`)), milliseconds);
    })
  ]).finally(() => clearTimeout(timer));
}

function createFixtureSpawner(fixture, extraEnv = {}) {
  const sessions = [];
  function spawnFixture(_command, _args, options = {}) {
    const child = trackChild(spawn(process.execPath, [fixture], {
      ...options,
      env: { ...options.env, ...extraEnv }
    }));
    const session = { child, clientMessages: [], serverMessages: [], clientWaiters: [], serverWaiters: [] };

    function record(messages, waiters, message) {
      messages.push(message);
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        if (waiters[index].predicate(message)) {
          const [waiter] = waiters.splice(index, 1);
          waiter.resolve(message);
        }
      }
    }

    function observe(stream, messages, waiters) {
      let remainder = '';
      stream.on('data', chunk => {
        remainder += chunk.toString();
        const lines = remainder.split('\n');
        remainder = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          try { record(messages, waiters, JSON.parse(line)); } catch { /* Fixture output is JSONL. */ }
        }
      });
    }

    observe(child.stdout, session.serverMessages, session.serverWaiters);
    let remainder = '';
    const originalWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...args) => {
      remainder += Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
      const lines = remainder.split('\n');
      remainder = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try { record(session.clientMessages, session.clientWaiters, JSON.parse(line)); } catch { /* RPC writes are JSONL. */ }
      }
      return originalWrite(chunk, ...args);
    };
    session.waitForClient = predicate => {
      const found = session.clientMessages.find(predicate);
      if (found) return Promise.resolve(found);
      return new Promise(resolve => session.clientWaiters.push({ predicate, resolve }));
    };
    session.waitForServer = predicate => {
      const found = session.serverMessages.find(predicate);
      if (found) return Promise.resolve(found);
      return new Promise(resolve => session.serverWaiters.push({ predicate, resolve }));
    };
    session.command = _command;
    session.args = _args;
    sessions.push(session);
    return child;
  }
  return { spawnCommand: spawnFixture, get session() { return sessions.at(-1); } };
}

const rpcFixtureSource = String.raw`
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';

const protocol = process.env.MOCK_PROTOCOL;
const mode = process.env.MOCK_MODE ?? 'complete';
const threadId = process.env.MOCK_THREAD_ID ?? 'thread-1';
const log = [];
const send = message => process.stdout.write(JSON.stringify(protocol === 'acp' ? { jsonrpc: '2.0', ...message } : message) + '\n');
const result = (id, value) => send({ id, result: value });
const notify = (method, params) => send({ method, params });

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  log.push(message);
  if (message.method === 'initialize') {
    result(message.id, protocol === 'acp' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } } : {});
  } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
    const id = message.params.threadId ?? threadId;
    notify('thread/started', { thread: { id } });
    result(message.id, { thread: { id } });
  } else if (message.method === 'turn/start') {
    result(message.id, { turn: { id: 'turn-1' } });
    if (mode !== 'cancel') {
      notify('turn/started', { threadId: message.params.threadId, turn: { id: 'turn-1' } });
      notify('item/started', {
        threadId: message.params.threadId, turnId: 'turn-1',
        item: { id: 'item-1', type: 'commandExecution', command: 'npm test' }
      });
      notify('item/completed', {
        threadId: message.params.threadId, turnId: 'turn-1',
        item: { id: 'item-1', type: 'commandExecution', command: 'npm test', exitCode: 0 }
      });
      notify('item/started', {
        threadId: message.params.threadId, turnId: 'turn-1',
        item: {
          id: 'item-sub-1', type: 'subAgentActivity', kind: 'started',
          model: 'gpt-6-luna', reasoningEffort: 'max', agentPath: '/root/trace',
          agentThreadId: 'sub-thread-1'
        }
      });
      notify('item/completed', {
        threadId: message.params.threadId, turnId: 'turn-1',
        item: {
          id: 'item-sub-1', type: 'subAgentActivity', kind: 'started',
          model: 'gpt-6-luna', reasoningEffort: 'max', agentPath: '/root/trace',
          agentThreadId: 'sub-thread-1'
        }
      });
      notify('item/completed', {
        threadId: message.params.threadId, turnId: 'turn-1',
        item: { id: 'item-2', type: 'agentMessage', phase: 'commentary', text: '[progress 1/2] checked the files' }
      });
      notify('turn/completed', {
        threadId: message.params.threadId,
        turn: { id: 'turn-1', status: 'completed', items: [
          { type: 'agentMessage', phase: 'final_answer', text: 'finished cleanly' }
        ] }
      });
    }
  } else if (message.method === 'turn/interrupt') {
    result(message.id, {});
  } else if (message.method === 'session/new') {
    result(message.id, { sessionId: 'acp-session-1', ...JSON.parse(process.env.MOCK_ACP_SESSION ?? '{}') });
  } else if (message.method === 'session/set_config_option') {
    result(message.id, {});
  } else if (message.method === 'session/prompt') {
    const sessionId = message.params.sessionId;
    if (process.env.MOCK_ACP_MULTITURN === '1') {
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[진행 1/2] 첫 단계' }
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'read', title: 'Read file', status: 'running'
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', kind: 'read', title: 'Read file', status: 'completed'
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[진행 2/2] 마무리' }
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'tool-2', kind: 'read', title: 'Read second', status: 'running'
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-2', kind: 'read', title: 'Read second', status: 'completed'
      } });
      notify('session/update', { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '---\nstatus: completed\nsummary: ok\n---\n# Final' }
      } });
      result(message.id, { stopReason: 'end_turn' });
      continue;
    }
    notify('session/update', { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[progress 1/2] inspect\n[progress 2/2] finish\ncomplete' }
    } });
    notify('session/update', { sessionId, update: {
      sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'read', title: 'Read file', status: 'running'
    } });
    notify('session/update', { sessionId, update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', kind: 'read', title: 'Read file', status: 'completed'
    } });
    notify('session/update', { sessionId, update: {
      sessionUpdate: 'plan', entries: [{ content: 'Inspect the workspace' }, { content: 'Report findings' }]
    } });
    send({ id: 'permission-read', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'read' }, options: [
        { kind: 'allow_once', optionId: 'allow-read-once' },
        { kind: 'allow_always', optionId: 'allow-read-always' }
      ]
    } });
    send({ id: 'permission-execute', method: 'session/request_permission', params: {
      sessionId, toolCall: { kind: 'execute' }, options: [
        { kind: 'allow_once', optionId: 'allow-execute-once' },
        { kind: 'reject_once', optionId: 'reject-execute-once' }
      ]
    } });
    for (const [id, toolCall] of Object.entries(JSON.parse(process.env.MOCK_ACP_SESSION_TOOLS ?? '{}'))) {
      send({ id, method: 'session/request_permission', params: {
        sessionId, toolCall, options: [
          { kind: 'allow_once', optionId: 'allow' },
          { kind: 'reject_once', optionId: 'reject' }
        ].filter(option => !(id === 'persistent-only' && option.kind === 'allow_once'))
          .concat({ kind: 'allow_always', optionId: 'always' })
      } });
    }
    result(message.id, { stopReason: 'end_turn' });
  }
}

await fs.writeFile(process.env.MOCK_LOG, JSON.stringify(log));
`;

const cliFixtureSource = String.raw`
import fs from 'node:fs';
let input = '';
for await (const chunk of process.stdin) input += chunk.toString();
fs.writeFileSync(process.env.ARGS_CAPTURE_FILE, JSON.stringify({ args: process.argv.slice(2), input }));
const line = value => process.stdout.write(JSON.stringify(value) + '\n');
if (process.env.MOCK_AGENT === 'claude') {
  line({ type: 'assistant', session_id: 'claude-session', message: { content: [
    { type: 'text', text: 'claude progress' }, { type: 'tool_use', name: 'Read' }
  ] } });
  line({ type: 'result', session_id: 'claude-session', result: 'claude final', usage: { input_tokens: 3 } });
} else if (process.env.MOCK_AGENT === 'agy') {
  line({ event: 'init', conversation_id: 'agy-session' });
  line({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file'
  } });
  line({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file'
  } });
  line({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 2, step_type: 'agent_response', text_delta: '[progress 1/1] inspected'
  } });
  line({ event: 'result', result: { conversation_id: 'agy-session', status: 'SUCCESS', response: 'agy final' } });
} else {
  line({ sid: 'declarative-session', text: '[progress 1/2] preparing' });
  line({ sid: 'declarative-session', text: 'declarative final' });
}
`;

test('Codex app-server initializes, starts a thread and turn, and maps notifications', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'codex-log.json');
  const spawner = createFixtureSpawner(fixture, { MOCK_PROTOCOL: 'codex', MOCK_LOG: logPath });
  const emitted = [];
  const adapter = createCodexAdapter({ spawnCommand: spawner.spawnCommand });
  const result = await withTimeout(adapter.execute(context({
    cwd: root, sessionDir: path.join(root, 'session docs'), model: 'gpt-test', effort: 'high', sandbox: 'workspace-write',
    emit: event => emitted.push(event)
  })));
  const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));

  assert.deepEqual(messages.map(message => message.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  assert.equal(messages[0].jsonrpc, undefined, 'Codex app-server uses its vendor stdio envelope');
  assert.deepEqual(messages[1].params, {});
  assert.equal(messages[2].params.cwd, root);
  assert.equal(messages[3].params.model, 'gpt-test');
  assert.equal(messages[3].params.effort, 'high');
  assert.equal(messages[3].params.approvalPolicy, 'never');
  assert.equal(messages[3].params.threadId, 'thread-1');
  assert.equal(messages[3].params.sandbox, 'workspace-write');
  assert.deepEqual(messages[3].params.sandboxPolicy, {
    type: 'workspaceWrite', writableRoots: [root, path.join(root, 'session docs')]
  });
  assert.deepEqual(messages[3].params.input, [{ type: 'text', text: 'do the work', text_elements: [] }]);
  assert.equal(result.sessionId, 'thread-1');
  assert.equal(result.rawOutput, 'finished cleanly');
  assert.equal(result.exitCode, 0);
  assert.ok(emitted.some(event => event.type === 'session.bound' && event.sessionId === 'thread-1'));
  assert.ok(emitted.some(event => event.type === 'tool.start' && event.tool === 'commandExecution' && event.toolCallId === 'item-1'));
  assert.ok(emitted.some(event => event.type === 'tool.end' && event.toolCallId === 'item-1' && event.ok));
  assert.ok(emitted.some(event => event.type === 'tool.start' && event.tool === 'subAgentActivity'
    && event.toolCallId === 'item-sub-1' && event.summary === '/root/trace'
    && event.input?.model === 'gpt-6-luna' && event.input?.agentThreadId === 'sub-thread-1'));
  assert.ok(emitted.some(event => event.type === 'tool.end' && event.tool === 'subAgentActivity'
    && event.toolCallId === 'item-sub-1' && event.ok));
  assert.ok(emitted.some(event => event.type === 'progress.report' && event.text === '[progress 1/2] checked the files'));
  assert.ok(spawner.session.child.pid, 'fixture was launched as a child process');
});

test('Codex resumes through thread/resume instead of starting a new thread', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'codex-resume-log.json');
  const spawner = createFixtureSpawner(fixture, {
    MOCK_PROTOCOL: 'codex', MOCK_LOG: logPath, MOCK_THREAD_ID: 'thread-existing'
  });
  const adapter = createCodexAdapter({ spawnCommand: spawner.spawnCommand });
  const result = await withTimeout(adapter.execute(context({ cwd: root, sessionId: 'thread-existing' })));
  const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));

  assert.deepEqual(messages.map(message => message.method), ['initialize', 'initialized', 'thread/resume', 'turn/start']);
  assert.equal(messages[2].params.threadId, 'thread-existing');
  assert.equal(result.sessionId, 'thread-existing');
  assert.equal(result.exitCode, 0);
});

test('Codex sends turn/interrupt after its AbortSignal fires', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'codex-cancel-log.json');
  const spawner = createFixtureSpawner(fixture, {
    MOCK_PROTOCOL: 'codex', MOCK_MODE: 'cancel', MOCK_LOG: logPath
  });
  const controller = new AbortController();
  const adapter = createCodexAdapter({ spawnCommand: spawner.spawnCommand });
  const execution = adapter.execute(context({ cwd: root, signal: controller.signal }));
  const turnStart = await withTimeout(spawner.session.waitForClient(message => message.method === 'turn/start'));
  await withTimeout(spawner.session.waitForServer(message => message.id === turnStart.id && !message.method));
  controller.abort(new Error('test cancellation'));
  const result = await withTimeout(execution);
  const interrupt = spawner.session.clientMessages.find(message => message.method === 'turn/interrupt');
  const interruptResponse = spawner.session.serverMessages.find(message => message.id === interrupt?.id && !message.method);

  assert.ok(interrupt);
  assert.ok(interruptResponse, 'the mock server acknowledged turn/interrupt');
  assert.deepEqual(interrupt.params, { threadId: 'thread-1', turnId: 'turn-1' });
  assert.equal(result.exitCode, 130);
  assert.equal(result.sessionId, 'thread-1');
  assert.match(result.failure.message, /test cancellation/);
});

function quotaEvent(used5h, usedWeek, resetsAt = 4_000_000_000) {
  return JSON.stringify({
    type: 'event_msg', payload: {
      type: 'token_count', rate_limits: {
        primary: { used_percent: used5h, resets_at: resetsAt },
        secondary: { used_percent: usedWeek, resets_at: resetsAt }
      }
    }
  });
}

test('Codex quota scans rollout files newest first and reads the latest valid rate limits backwards', async () => {
  const root = await makeTempRoot();
  const sessions = path.join(root, 'sessions', '2026', '12');
  await fs.promises.mkdir(sessions, { recursive: true });
  const older = path.join(sessions, 'rollout-old.jsonl');
  const newer = path.join(sessions, 'rollout-new.jsonl');
  await fs.promises.writeFile(older, `${quotaEvent(10, 20)}\n`);
  await fs.promises.writeFile(newer, [
    quotaEvent(20, 30),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 101, resets_at: 4_000_000_000 } } } }),
    '{}'.repeat(40_000)
  ].join('\n'));
  const baseline = new Date('2026-12-01T00:00:00Z');
  const latest = new Date('2026-12-02T00:00:00Z');
  await fs.promises.utimes(older, baseline, baseline);
  await fs.promises.utimes(newer, latest, latest);

  assert.deepEqual(latestRollouts(root), [newer, older]);
  assert.deepEqual(lastRateLimits(newer), {
    primary: { used_percent: 20, resets_at: 4_000_000_000 },
    secondary: { used_percent: 30, resets_at: 4_000_000_000 }
  });
});

test('Codex quota prefers valid server pools and falls back to local rollout data', async () => {
  const root = await makeTempRoot();
  const sessionDir = path.join(root, 'sessions', '2026');
  await fs.promises.mkdir(sessionDir, { recursive: true });
  await fs.promises.writeFile(path.join(sessionDir, 'rollout-usage.jsonl'), `${quotaEvent(25, 60)}\n`);
  const now = 1_700_000_000_000;
  const resetsAt = now / 1000 + 3600;
  const serverPools = {
    'codex/work/codex_5h': { remaining_percent: 40, resets_at: resetsAt },
    'codex/work/codex_weekly': { remaining_percent: 70, resets_at: resetsAt }
  };
  const server = readAccountUsage({ alias: 'work', home: root, serverPools, now });
  assert.equal(server.source, 'server');
  assert.equal(server.fiveHourRemaining, 40);
  assert.equal(server.weeklyRemaining, 70);

  const warnings = [];
  const local = readAccountUsage({ alias: 'work', home: root, serverPools: null, now, warnings });
  assert.equal(local.source, 'rollout');
  assert.equal(local.fiveHourRemaining, 75);
  assert.equal(local.weeklyRemaining, 40);
  assert.equal(warnings[0].source, 'rollout');

  const unknown = readAccountUsage({ alias: 'missing', home: path.join(root, 'empty'), serverPools, now, warnings });
  assert.equal(unknown.source, 'unknown');
  assert.equal(unknown.fiveHourRemaining, 100);
  assert.equal(unknown.weeklyRemaining, 100);
  assert.equal(warnings[1].source, 'unknown');

  let clock = now;
  let calls = 0;
  const options = {
    config: { agents: { codex: { quotaCommand: ['fixture-quota', '--json'] } } },
    homeDir: root, ttlMs: 1000, now: () => clock,
    run: async (command, args) => {
      calls += 1;
      assert.equal(command, 'fixture-quota');
      assert.deepEqual(args, ['--json']);
      return { status: 0, stdout: JSON.stringify({ pools: serverPools }) };
    }
  };
  assert.deepEqual(await readServerUsageAsync(options), serverPools);
  clock += 999;
  assert.deepEqual(await readServerUsageAsync(options), serverPools);
  assert.equal(calls, 1);
  clock += 1;
  assert.deepEqual(await readServerUsageAsync(options), serverPools);
  assert.equal(calls, 2);
});

test('Codex quota parses app-server rate limits directly and falls back per failed account', async () => {
  const parsedSwapped = parseCodexRateLimits({
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 4_000_005_000 },
        secondary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 4_000_001_000 }
      }
    },
    rateLimits: {
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 4_000_000_000 },
      secondary: { usedPercent: 99, windowDurationMins: 10080, resetsAt: 4_000_000_000 }
    }
  });
  assert.equal(parsedSwapped.codex_5h.remaining_percent, 88);
  assert.equal(parsedSwapped.codex_weekly.remaining_percent, 65);
  assert.equal(parsedSwapped.codex_5h.source, 'codex-rpc');

  const unstarted = parseCodexRateLimits({
    rateLimits: {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: null }
    }
  });
  assert.equal(unstarted.codex_5h.resets_at, null);
  assert.equal(unstarted.codex_5h.remaining_percent, 100);
  assert.throws(() => parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }),
    /weekly window/i);
  assert.throws(() => parseCodexRateLimits({
    rateLimits: {
      primary: { usedPercent: 101, windowDurationMins: 300, resetsAt: 4_000_001_000 },
      secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 4_000_005_000 }
    }
  }), /usedPercent/i);

  const root = await makeTempRoot();
  const alphaHome = path.join(root, 'alpha');
  const betaHome = path.join(root, 'beta');
  const betaSessions = path.join(betaHome, 'sessions', '2026');
  await fs.promises.mkdir(alphaHome, { recursive: true });
  await fs.promises.mkdir(betaSessions, { recursive: true });
  await fs.promises.writeFile(path.join(betaSessions, 'rollout-fallback.jsonl'), `${quotaEvent(30, 55)}\n`);
  const jwtPayload = Buffer.from(JSON.stringify({ email: 'local@example.test' })).toString('base64url');
  await fs.promises.writeFile(path.join(betaHome, 'auth.json'), JSON.stringify({ tokens: { id_token: `e30.${jwtPayload}.fixture` } }));

  const fixture = await writeFixture(root, 'mock-codex-quota.mjs', String.raw`
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write('non-json diagnostic banner\n');
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'mock-codex' } } }) + '\n');
  } else if (msg.method === 'account/rateLimits/read') {
    if (process.env.CODEX_HOME?.endsWith('beta')) {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'not logged in' } }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        result: {
          rateLimitsByLimitId: {
            codex: {
              primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 4_000_001_000 },
              secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 4_000_005_000 }
            }
          }
        }
      }) + '\n');
    }
  } else if (msg.method === 'account/read') {
    const response = msg.params.refreshToken === false && !process.env.AIC_TEST_REJECT_ACCOUNT_READ
      ? { result: { account: { email: 'rpc@example.test' } } }
      : { error: { code: -32601, message: 'unsupported' } };
    process.stdout.write(JSON.stringify({ id: msg.id, ...response }) + '\n');
  }
}
`);

  const spawner = createFixtureSpawner(fixture);
  let spawnCount = 0;
  const spawnCommand = (...args) => {
    spawnCount += 1;
    return spawner.spawnCommand(...args);
  };
  const direct = await withTimeout(fetchAccountRateLimits({
    command: 'codex', home: alphaHome, spawnCommand
  }));
  assert.equal(direct.codex_5h.remaining_percent, 85);
  assert.equal(direct.codex_weekly.remaining_percent, 60);
  assert.equal(direct.identity, 'rpc@example.test');
  const withoutIdentity = await withTimeout(fetchAccountRateLimits({
    command: 'codex', home: alphaHome, spawnCommand, env: { AIC_TEST_REJECT_ACCOUNT_READ: '1' }
  }));
  assert.equal(withoutIdentity.codex_5h.remaining_percent, 85);
  assert.equal(Object.hasOwn(withoutIdentity, 'identity'), false);

  let clock = 1_700_000_000_000;
  const warnings = [];
  const adapter = createCodexAdapter({ command: 'codex', spawnCommand });
  const accounts = { alpha: { home: alphaHome }, beta: { home: betaHome } };
  const pools = await withTimeout(adapter.quotaProvider.readServerUsageAsync({
    config: { agents: { codex: { accounts } } },
    accounts, homeDir: root, ttlMs: 1000, now: () => clock,
    warn: entry => warnings.push(entry)
  }));
  assert.equal(pools['codex/alpha/codex_5h'].remaining_percent, 85);
  assert.equal(pools['codex/alpha/codex_weekly'].remaining_percent, 60);
  assert.equal(pools['codex/beta/codex_5h'], undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].account, 'beta');
  assert.equal(warnings[0].source, 'codex-rpc');

  const alphaUsage = readAccountUsage({ alias: 'alpha', home: alphaHome, serverPools: pools, now: clock });
  assert.equal(alphaUsage.source, 'codex-rpc');
  assert.equal(alphaUsage.fiveHourRemaining, 85);
  assert.equal(alphaUsage.weeklyRemaining, 60);
  assert.equal(alphaUsage.identity, 'rpc@example.test');

  const betaWarnings = [];
  const betaUsage = readAccountUsage({ alias: 'beta', home: betaHome, serverPools: pools, now: clock, warnings: betaWarnings });
  assert.equal(betaUsage.source, 'rollout');
  assert.equal(betaUsage.fiveHourRemaining, 70);
  assert.equal(betaUsage.weeklyRemaining, 45);
  assert.equal(betaUsage.identity, 'local@example.test');
  assert.equal(betaWarnings[0].source, 'rollout');

  const unstartedUsage = readAccountUsage({
    alias: 'fresh', home: alphaHome, now: clock,
    serverPools: { 'codex/fresh/codex_5h': unstarted.codex_5h, 'codex/fresh/codex_weekly': unstarted.codex_weekly }
  });
  assert.equal(unstartedUsage.source, 'codex-rpc');
  assert.equal(unstartedUsage.fiveHourRemaining, 100);
  assert.equal(unstartedUsage.fiveHourReset, null);

  const spawnCountBeforeCacheHit = spawnCount;
  clock += 500;
  const cachedPools = await withTimeout(adapter.quotaProvider.readServerUsageAsync({
    config: { agents: { codex: { accounts } } },
    accounts, homeDir: root, ttlMs: 1000, now: () => clock
  }));
  assert.deepEqual(cachedPools, pools);
  assert.equal(spawnCount, spawnCountBeforeCacheHit);
});

test('Claude and Agy stream-json parsers expose session, progress, tool and final output data', () => {
  const claude = parseClaudeStreamEvent({
    type: 'assistant', session_id: 'claude-session', message: { content: [
      { type: 'thinking' }, { type: 'tool_use', name: 'Read' },
      { type: 'server_tool_use', id: 'srv-1', name: 'web_search', input: { query: 'usb pool' } },
      { type: 'text', text: 'checking files' }
    ] }
  });
  assert.equal(claude.sessionId, 'claude-session');
  assert.equal(claude.text, 'checking files');
  assert.ok(claude.events.some(event => event.type === 'session.bound'));
  assert.ok(claude.events.some(event => event.type === 'tool.start' && event.tool === 'Read'));
  assert.ok(claude.events.some(event => event.type === 'tool.start' && event.tool === 'web_search' && event.toolCallId === 'srv-1'));
  assert.ok(claude.events.some(event => event.type === 'progress.report' && event.text === 'checking files'));
  const claudeFinal = parseClaudeStreamEvent({ type: 'result', result: 'done', usage: { input_tokens: 2 } });
  assert.equal(claudeFinal.output, 'done');
  assert.deepEqual(claudeFinal.metadata.tokenUsage, { input_tokens: 2 });

  const activeTools = new Set();
  const agyStart = parseAgyStreamEvent({ event: 'init', conversation_id: 'agy-session' }, activeTools);
  assert.equal(agyStart.sessionId, 'agy-session');
  const checkpoint = { event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 260, state: 'DONE', step_type: 'checkpoint',
    duration_seconds: 36.3489573
  } };
  assert.deepEqual(parseAgyStreamEvent(checkpoint, activeTools).events.find(event => event.type === 'activity'),
    { type: 'activity', phase: 'running', label: 'Checkpoint' });
  assert.equal(parseAgyStreamEvent(checkpoint, activeTools).events.some(event => event.type === 'activity'), false);
  const active = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 1, state: 'ACTIVE', step_type: 'tool',
    tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'README.md' } }
  } }, activeTools);
  const done = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 1, state: 'DONE', step_type: 'tool',
    tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'README.md' } }
  } }, activeTools);
  assert.ok(active.events.some(event => event.type === 'tool.start' && event.tool === 'read_file'
    && event.input?.Path === 'README.md'));
  assert.ok(!active.events.some(event => event.type === 'activity'),
    'tool.start should not emit a redundant activity label that overwrites lastMessage');
  assert.ok(done.events.some(event => event.type === 'tool.end' && event.tool === 'read_file' && event.ok));
  const subActive = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 17, state: 'ACTIVE', step_type: 'subagent',
    tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'Core Researcher' }] }
  } }, activeTools);
  const subDone = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 17, state: 'DONE', step_type: 'subagent',
    tool_name: 'invoke_subagent', subagent_info: { subagents: [{ type_name: 'research', role: 'Core Researcher', conversation_id: 'sub-1' }] }
  } }, activeTools);
  assert.ok(subActive.events.some(event => event.type === 'tool.start' && event.tool === 'invoke_subagent'
    && event.toolCallId === 'agy-session:17' && event.input?.subagents?.[0]?.role === 'Core Researcher'));
  assert.ok(subDone.events.some(event => event.type === 'tool.end' && event.tool === 'invoke_subagent'
    && event.toolCallId === 'agy-session:17' && event.input?.subagents?.[0]?.conversation_id === 'sub-1' && event.ok));
  const builtinActive = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 18, state: 'ACTIVE', step_type: 'web_search',
    tool_name: 'search_web', tool_info: { parameters: { query: 'WinFsp' } }
  } }, activeTools);
  assert.ok(builtinActive.events.some(event => event.type === 'tool.start' && event.tool === 'search_web'
    && event.toolCallId === 'agy-session:18' && event.input?.query === 'WinFsp'));
  const sysMsg = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 19, state: 'DONE', step_type: 'system_message'
  } }, activeTools);
  assert.ok(!sysMsg.events.some(event => event.type === 'tool.start' || event.type === 'tool.end'));
  const response = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 2, step_type: 'agent_response', text_delta: '[progress 1/1] inspected'
  } }, activeTools);
  assert.equal(response.text, '[progress 1/1] inspected');
  assert.ok(response.events.some(event => event.type === 'progress.report' && event.text === '[progress 1/1] inspected'));

  // Streamed agent_response deltas are buffered per step: completed lines are emitted
  // as progress as they arrive (no generic "Agent message" label), the trailing partial
  // line is flushed at DONE, and structured JSON in DONE is not emitted as progress.
  const chunk1 = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '[진행 1/2] 프로'
  } }, activeTools);
  const chunk2 = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '젝트 조사'
  } }, activeTools);
  const chunkDone = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '{"status":"done"}\n'
  } }, activeTools);
  assert.ok(!chunk1.events.some(event => event.type === 'progress.report'),
    'a partial line without a newline is held in the buffer');
  assert.equal(chunk1.events.filter(event => event.type === 'activity').length, 0,
    'agent_response must not emit a generic "Agent message" activity label');
  assert.equal(chunk2.events.filter(event => event.type === 'activity').length, 0);
  assert.deepEqual(
    chunkDone.events.filter(event => event.type === 'progress.report').map(event => event.text),
    ['[진행 1/2] 프로젝트 조사']
  );
  const lined = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: '첫 줄 기록\n둘째 줄 절반'
  } }, activeTools);
  assert.deepEqual(
    lined.events.filter(event => event.type === 'progress.report').map(event => event.text),
    ['첫 줄 기록'],
    'completed lines stream out immediately during ACTIVE'
  );
  const linedDone = parseAgyStreamEvent({ event: 'step_update', step_update: {
    conversation_id: 'agy-session', step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: ' 완료'
  } }, activeTools);
  assert.deepEqual(
    linedDone.events.filter(event => event.type === 'progress.report').map(event => event.text),
    ['둘째 줄 절반 완료'],
    'the buffered remainder is flushed at DONE'
  );

  const agyFinal = parseAgyStreamEvent({ event: 'result', result: {
    conversation_id: 'agy-session', status: 'SUCCESS', response: 'done'
  } }, activeTools);
  assert.equal(agyFinal.output, 'done');
});

// Contract: tool events render as a one-line summary naming the tool (never a bare
// call ID); subagent calls additionally carry title/type/role/model details.
test('tool event summaries name the tool and enrich subagent calls', () => {
  assert.equal(
    summarizeToolEvent({ tool: 'read_file', toolCallId: 'agy-session:1', input: { Path: 'README.md' } }),
    'read_file · README.md');
  assert.equal(
    summarizeToolEvent({ tool: 'read_file', toolCallId: 'agy-session:1', input: { Path: 'README.md' } }, { includeDetail: false }),
    'read_file');
  assert.equal(
    summarizeToolEvent({ tool: 'invoke_subagent', toolCallId: 'agy-session:17',
      input: { subagents: [{ type_name: 'research', role: 'Core Researcher' }] } }),
    'invoke_subagent · research · Core Researcher');
  assert.equal(
    summarizeToolEvent({ tool: 'subAgentActivity', toolCallId: 'item-sub-1', summary: '/root/trace',
      input: { kind: 'started', model: 'gpt-6-luna', reasoningEffort: 'max', agentPath: '/root/trace' } }),
    'subAgentActivity · /root/trace · gpt-6-luna · max');
  assert.equal(
    summarizeToolEvent({ tool: 'collabToolCall', toolCallId: 'item-9',
      input: { tool: 'spawn_agent', title: '파일 조사', model: 'gpt-6-luna', agentPath: '/root/scout' } }),
    'collabToolCall · spawn_agent · 파일 조사 · /root/scout · gpt-6-luna');
  assert.equal(
    summarizeToolEvent({ tool: 'Agent', toolCallId: 'toolu_1',
      input: { description: '파일 구조 조사', subagent_type: 'explore', model: 'claude-sonnet-4-5', prompt: '긴 위임 프롬프트' } }),
    'Agent · 파일 구조 조사 · explore · claude-sonnet-4-5');
  assert.equal(
    summarizeToolEvent({ tool: 'commandExecution', toolCallId: 'item-1', summary: 'npm test' }),
    'commandExecution · npm test');
  assert.equal(
    summarizeToolEvent({ tool: 'commandExecution', toolCallId: 'item-1', summary: 'npm test' }, { includeDetail: false }),
    'commandExecution');
  assert.equal(summarizeToolEvent({ toolCallId: 'call-only' }), '');
  const long = summarizeToolEvent({ tool: 'search_web', input: { query: 'x'.repeat(400) } });
  assert.ok(long.startsWith('search_web · ') && long.length <= 160 && long.endsWith('…'),
    'summaries stay on one bounded line');
  assert.ok(!summarizeToolEvent({ tool: 'Bash', input: { command: 'echo one\ntwo' } }).includes('\n'));
});

test('Claude and Agy run deterministic local stream-json mock CLIs', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'cli-fixture.mjs', cliFixtureSource);
  const claudeArgsPath = path.join(root, 'claude-args.json');
  const claudeEvents = [];
  const claude = createClaudeAdapter({ command: process.execPath, args: [fixture] });
  const claudePrompt = 'quote " safely\nand keep this line';
  const sessionDir = path.join(root, 'session docs');
  const claudeResult = await withTimeout(claude.execute(context({
    cwd: root, sessionDir, prompt: claudePrompt, sandbox: 'workspace-write',
    env: { MOCK_AGENT: 'claude', ARGS_CAPTURE_FILE: claudeArgsPath },
    emit: event => claudeEvents.push(event)
  })));
  const claudeInvocation = JSON.parse(await fs.promises.readFile(claudeArgsPath, 'utf8'));
  assert.equal(claudeResult.sessionId, 'claude-session');
  assert.equal(claudeResult.rawOutput, 'claude final');
  assert.equal(claudeResult.exitCode, 0);
  assert.ok(claudeInvocation.args.includes(claudePrompt));
  assert.ok(claudeInvocation.args.includes('--output-format'));
  assert.ok(claudeInvocation.args.includes('stream-json'));
  assert.ok(claudeInvocation.args.includes('acceptEdits'));
  assert.deepEqual(claudeInvocation.args.slice(-2), ['--add-dir', sessionDir]);
  assert.ok(claudeEvents.some(event => event.type === 'tool.start' && event.tool === 'Read'));

  const agyArgsPath = path.join(root, 'agy-args.json');
  const agyEvents = [];
  const agy = createAgyAdapter({ command: process.execPath, args: [fixture] });
  const agyResult = await withTimeout(agy.execute(context({
    cwd: root, sessionDir, sessionId: 'agy-prior', prompt: 'inspect repository', sandbox: 'workspace-write',
    env: { MOCK_AGENT: 'agy', ARGS_CAPTURE_FILE: agyArgsPath },
    emit: event => agyEvents.push(event)
  })));
  const agyInvocation = JSON.parse(await fs.promises.readFile(agyArgsPath, 'utf8'));
  assert.equal(agyResult.sessionId, 'agy-session');
  assert.equal(agyResult.rawOutput, 'agy final');
  assert.equal(agyResult.exitCode, 0);
  assert.equal(agyInvocation.input, 'inspect repository');
  assert.ok(!agyInvocation.args.includes('-p'), 'agy should receive prompt via stdin to avoid Windows ENAMETOOLONG');
  assert.ok(agyInvocation.args.includes('--output-format'));
  assert.ok(agyInvocation.args.includes('stream-json'));
  assert.deepEqual(agyInvocation.args.slice(-2), ['--add-dir', sessionDir]);
  assert.equal(agyInvocation.args[agyInvocation.args.indexOf('--resume') + 1], 'agy-prior');
  assert.ok(agyEvents.some(event => event.type === 'tool.start' && event.tool === 'read_file'));
  assert.ok(agyEvents.some(event => event.type === 'tool.end' && event.tool === 'read_file' && event.ok));
});

test('ACP initializes, creates a session, streams updates and answers permission requests', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'acp-log.json');
  const spawner = createFixtureSpawner(fixture, { MOCK_PROTOCOL: 'acp', MOCK_LOG: logPath });
  const emitted = [];
  const adapter = createAcpAdapter({
    id: 'mock-acp', displayName: 'Mock ACP', command: 'mock-acp', args: ['acp'],
    spawnCommand: spawner.spawnCommand
  });
  const result = await withTimeout(adapter.execute(context({
    cwd: root, sandbox: 'workspace-write', emit: event => emitted.push(event)
  })));
  const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));
  const methods = messages.filter(message => message.method).map(message => message.method);
  const readPermission = messages.find(message => message.id === 'permission-read');
  const executePermission = messages.find(message => message.id === 'permission-execute');

  assert.deepEqual(methods.slice(0, 3), ['initialize', 'session/new', 'session/prompt']);
  assert.equal(messages[0].jsonrpc, '2.0');
  assert.deepEqual(messages[2].params.prompt, [{ type: 'text', text: 'do the work' }]);
  assert.deepEqual(readPermission.result, { outcome: { outcome: 'selected', optionId: 'allow-read-once' } });
  assert.deepEqual(executePermission.result, { outcome: { outcome: 'selected', optionId: 'reject-execute-once' } });
  assert.equal(result.sessionId, 'acp-session-1');
  assert.equal(result.rawOutput, '[progress 1/2] inspect\n[progress 2/2] finish\ncomplete');
  assert.equal(result.exitCode, 0);
  assert.ok(emitted.some(event => event.type === 'progress.report' && event.text === '[progress 1/2] inspect'));
  assert.ok(emitted.some(event => event.type === 'progress.report' && event.text === '[progress 2/2] finish'));
  assert.ok(emitted.some(event => event.type === 'tool.start' && event.tool === 'Read file'));
  assert.ok(emitted.some(event => event.type === 'tool.end' && event.tool === 'Read file' && event.toolCallId === 'tool-1' && event.ok));
  assert.ok(emitted.some(event => event.type === 'progress.report' && event.text === 'Inspect the workspace\nReport findings'));
});

test('ACP read-only grants one-time access to session documents and rejects out-of-scope requests', async () => {
  const root = await makeTempRoot();
  const sessionDir = path.join(root, 'session');
  const neighbor = path.join(root, 'session-other');
  await fs.promises.mkdir(sessionDir);
  await fs.promises.mkdir(neighbor);
  const doc = path.join(sessionDir, 'plan.md');
  const outside = path.join(neighbor, 'plan.md');
  await fs.promises.writeFile(doc, 'plan');
  await fs.promises.writeFile(outside, 'outside');
  const link = path.join(sessionDir, 'linked');
  await fs.promises.symlink(neighbor, link, 'junction');
  const read = { kind: 'read', locations: [{ path: doc }] };
  const tools = {
    'session-read': read,
    'session-search': { kind: 'search', locations: [{ path: sessionDir }] },
    'mixed-read': { kind: 'read', locations: [{ path: doc }, { path: outside }] },
    'linked-read': { kind: 'read', locations: [{ path: path.join(link, 'plan.md') }] },
    'session-edit': { ...read, kind: 'edit' },
    'persistent-only': read
  };
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'acp-permissions.json');
  const { spawnCommand } = createFixtureSpawner(fixture, {
    MOCK_PROTOCOL: 'acp', MOCK_LOG: logPath, MOCK_ACP_SESSION_TOOLS: JSON.stringify(tools)
  });
  const adapter = createAcpAdapter({ id: 'mock-acp', command: 'mock-acp', spawnCommand });
  const result = await withTimeout(adapter.execute(context({ cwd: root, sessionDir, sandbox: 'read-only' })));
  assert.equal(result.exitCode, 0);
  const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));
  for (const id of Object.keys(tools)) {
    const optionId = id === 'session-read' || id === 'session-search' ? 'allow' : 'reject';
    assert.deepEqual(messages.find(message => message.id === id)?.result, {
      outcome: { outcome: 'selected', optionId }
    }, id);
  }
});

// Contract: ACP separates pre-tool progress chunks from the final post-tool report so
// intermediate "[진행 n/m]" messages without trailing newlines are emitted individually
// and never glued onto the final YAML frontmatter. Every completed agent-message line
// is emitted as-is (no generic label), while the final segment stays the raw output.
test('ACP isolates pre-tool progress chunks from final post-tool report', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'acp-multiturn-log.json');
  const spawner = createFixtureSpawner(fixture, {
    MOCK_PROTOCOL: 'acp', MOCK_LOG: logPath, MOCK_ACP_MULTITURN: '1'
  });
  const adapter = createAcpAdapter({
    id: 'opencode', displayName: 'OpenCode', command: 'opencode', args: ['acp'],
    spawnCommand: spawner.spawnCommand
  });
  const emitted = [];
  const result = await withTimeout(adapter.execute(context({
    cwd: root, prompt: 'audit', sandbox: 'read-only',
    emit: event => emitted.push(event)
  })));

  assert.equal(result.exitCode, 0);
  assert.equal(result.rawOutput, '---\nstatus: completed\nsummary: ok\n---\n# Final');
  const reports = emitted.filter(event => event.type === 'progress.report').map(event => event.text);
  assert.deepEqual(reports, ['[진행 1/2] 첫 단계', '[진행 2/2] 마무리',
    '---', 'status: completed', 'summary: ok', '---', '# Final']);
  assert.ok(!emitted.some(event => event.label === 'Agent message'),
    'agent message chunks must not be replaced by a generic activity label');
});

// Contract (delegated role-candidate decision): when an ACP session advertises
// selectable model and effort values, the chosen values are set before prompting.
test('ACP applies advertised model and effort before sending the prompt', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const logPath = path.join(root, 'acp-settings-log.json');
  const spawner = createFixtureSpawner(fixture, {
    MOCK_PROTOCOL: 'acp', MOCK_LOG: logPath,
    MOCK_ACP_SESSION: JSON.stringify({ configOptions: [
      { type: 'select', id: 'model-picker', category: 'model', currentValue: 'default-model',
        options: [{ value: 'default-model' }, { value: 'candidate-model' }] },
      { type: 'select', id: 'reasoning_effort', category: 'thought_level', currentValue: 'low',
        options: [{ value: 'low' }, { value: 'high' }] }
    ] })
  });
  const adapter = createAcpAdapter({
    id: 'candidate-acp', command: 'candidate-acp', args: ['--acp'], spawnCommand: spawner.spawnCommand
  });

  const result = await withTimeout(adapter.execute(context({
    cwd: root, model: 'candidate-model', effort: 'high'
  })));
  const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));
  const methods = messages.map(message => message.method);
  const promptIndex = methods.indexOf('session/prompt');
  const settingCalls = messages.filter(message => message.method === 'session/set_config_option');

  assert.equal(result.exitCode, 0);
  assert.deepEqual(methods.slice(0, promptIndex + 1), [
    'initialize', 'session/new', 'session/set_config_option', 'session/set_config_option', 'session/prompt'
  ]);
  assert.deepEqual(settingCalls.map(message => [message.params.sessionId, message.params.configId, message.params.value]), [
    ['acp-session-1', 'model-picker', 'candidate-model'],
    ['acp-session-1', 'reasoning_effort', 'high']
  ]);
  assert.deepEqual(messages[promptIndex].params.prompt, [{ type: 'text', text: 'do the work' }]);
});

test('ACP model discovery reads grouped choices and legacy models without sending a prompt', async t => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'rpc-fixture.mjs', rpcFixtureSource);
  const cases = [
    {
      name: 'config options',
      session: { configOptions: [
        { type: 'select', id: 'provider', options: [{ value: 'provider' }] },
        { type: 'select', id: 'model-picker', category: 'model', options: [
          { group: 'group', name: 'Group', options: [{ value: 'provider/one', name: 'Model One' }] },
          { value: 'provider/two', name: 'Model Two' }
        ] }
      ] },
      models: [{ id: 'provider/one', name: 'Model One' }, { id: 'provider/two', name: 'Model Two' }]
    },
    {
      name: 'legacy models',
      session: { models: { availableModels: [{ modelId: 'provider/legacy', name: 'Legacy Model' }] } },
      models: [{ id: 'provider/legacy', name: 'Legacy Model' }]
    }
  ];
  for (const [index, { name, session, models }] of cases.entries()) {
    await t.test(name, async () => {
      const logPath = path.join(root, `models-${index}.json`);
      const spawner = createFixtureSpawner(fixture);
      const adapter = createAcpAdapter({
        id: 'custom-acp', command: 'custom-command', args: ['--acp'], spawnCommand: spawner.spawnCommand,
        env: { MOCK_PROTOCOL: 'acp', MOCK_LOG: logPath, MOCK_ACP_SESSION: JSON.stringify(session) }
      });
      assert.deepEqual(await adapter.listModels({ timeoutMs: 5000 }), models);
      assert.equal(spawner.session.command, 'custom-command');
      assert.deepEqual(spawner.session.args, ['--acp']);
      const messages = JSON.parse(await fs.promises.readFile(logPath, 'utf8'));
      assert.deepEqual(messages.map(message => message.method), ['initialize', 'session/new']);
    });
  }
});

test('declarative CLI and ACP definitions preserve substitutions and advertise resume support', async () => {
  const root = await makeTempRoot();
  const fixture = await writeFixture(root, 'cli-fixture.mjs', cliFixtureSource);
  const capturePath = path.join(root, 'declarative-capture.json');
  const emitted = [];
  const cli = createDeclarativeAdapter({
    id: 'fixture-cli', type: 'cli', command: process.execPath,
    args: [fixture, '--cwd', '{{cwd}}'], resumeArgs: ['--resume', '{{sessionId}}'],
    promptViaStdin: true, outputFormat: 'ndjson', sessionIdField: 'sid', outputField: 'text'
  });
  const prompt = 'line one\nline two "quoted"';
  const result = await withTimeout(cli.execute(context({
    cwd: root, prompt, sessionId: 'previous-session',
    env: { MOCK_AGENT: 'declarative', ARGS_CAPTURE_FILE: capturePath },
    emit: event => emitted.push(event)
  })));
  const captured = JSON.parse(await fs.promises.readFile(capturePath, 'utf8'));
  assert.equal(cli.capabilities.resume, true);
  assert.ok(captured.args.includes(root));
  assert.deepEqual(captured.args.slice(-2), ['--resume', 'previous-session']);
  assert.equal(captured.input, prompt);
  assert.equal(result.sessionId, 'declarative-session');
  assert.equal(result.rawOutput, 'declarative final');
  assert.ok(emitted.some(event => event.type === 'progress.report' && event.text === '[progress 1/2] preparing'));

  const acp = createDeclarativeAdapter({
    id: 'fixture-acp', type: 'acp', command: 'fixture-acp', args: ['--acp'], resume: true
  });
  assert.equal(acp.kind, 'acp');
  assert.equal(acp.capabilities.resume, true);
});

test('adapter registry loads an external .mjs plugin lazily', async () => {
  const root = await makeTempRoot();
  const adapterDir = path.join(root, 'adapters');
  await fs.promises.mkdir(adapterDir, { recursive: true });
  await fs.promises.writeFile(path.join(adapterDir, 'disk-adapter.json'), JSON.stringify({
    id: 'disk-adapter', type: 'cli', displayName: 'Disk adapter', command: process.execPath
  }), 'utf8');
  await fs.promises.writeFile(path.join(adapterDir, 'collision.json'), JSON.stringify({
    id: 'collision', type: 'cli', displayName: 'Disk version', command: process.execPath
  }), 'utf8');
  await fs.promises.writeFile(path.join(adapterDir, 'fixture-plugin.mjs'), `
export default ({ config }) => ({
  id: 'fixture-plugin', displayName: 'Fixture plugin', kind: 'plugin',
  capabilities: {
    streaming: false, resume: false, structuredOutput: 'prompt-enforced',
    sandboxModes: ['read-only'], multiAccount: false, quotaAware: false
  },
  checkAvailability: async () => ({ available: true, binary: 'fixture-plugin' }),
  execute: async ctx => ({ rawOutput: ctx.cwd + ':' + config.suffix, sessionId: null, exitCode: 0, failure: null })
});
`, 'utf8');
  const warnings = [];
  const registry = createAdapterRegistry({
    homeDir: root,
    config: {
      suffix: 'loaded',
      customAdapters: { collision: { type: 'cli', displayName: 'Inline override', command: process.execPath } }
    },
    warn: message => warnings.push(message)
  });
  assert.equal(registry.get('disk-adapter').displayName, 'Disk adapter');
  assert.equal(registry.get('collision').displayName, 'Inline override');
  assert.equal(registry.get('fixture-plugin'), undefined);
  await registry.loadExternal();
  const plugin = registry.get('fixture-plugin');
  assert.equal(registry.get('collision').displayName, 'Inline override');
  assert.equal(plugin.kind, 'plugin');
  assert.deepEqual(await plugin.checkAvailability(), { available: true, binary: 'fixture-plugin' });
  assert.equal((await plugin.execute(context({ cwd: root })).then(result => result.rawOutput)), `${root}:loaded`);
  assert.deepEqual(warnings, []);
});

test('common failure classification and line splitting remain deterministic across chunks', () => {
  const failure = classifyCommonFailure({ message: 'HTTP 429 rate limit' });
  assert.equal(failure.type, 'rate_limit');
  assert.equal(failure.retryable, true);
  assert.equal(failure.action, 'report_to_orchestrator');

  const lines = [];
  const splitter = createLineSplitter(line => lines.push(line));
  splitter(Buffer.from('first\r\nse'));
  splitter(Buffer.from('cond\nlast'));
  splitter.end();
  assert.deepEqual(lines, ['first', 'second', 'last']);
});

test('Windows .cmd and .ps1 npm-style shims preserve quoted and multiline prompt arguments', {
  skip: process.platform !== 'win32'
}, async () => {
  const root = await makeTempRoot();
  const capturePath = path.join(root, 'shim-capture.json');
  const entry = await writeFixture(root, 'entry.mjs', String.raw`
import fs from 'node:fs';
fs.writeFileSync(process.env.ARGS_CAPTURE_FILE, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ type: 'result', result: 'ok' }) + '\n');
`);
  const prompt = 'quotes "stay" literal\nsecond line %PATH% ! &';
  for (const [extension, source] of [
    ['cmd', '@echo off\r\nGOTO start\r\n"%dp0%.\\entry.mjs" %*\r\n'],
    ['ps1', '#!/usr/bin/env pwsh\r\n"$basedir\\.\\entry.mjs" $args\r\n']
  ]) {
    const shim = path.join(root, `mock-npm.${extension}`);
    await fs.promises.writeFile(shim, source, 'utf8');
    const adapter = createClaudeAdapter({
      command: shim,
      spawnCommand: (...args) => trackChild(spawnAgentProcess(...args))
    });
    const result = await withTimeout(adapter.execute(context({
      cwd: root, prompt, env: { ARGS_CAPTURE_FILE: capturePath }
    })));
    const argv = JSON.parse(await fs.promises.readFile(capturePath, 'utf8'));
    assert.equal(result.exitCode, 0);
    assert.ok(argv.includes(prompt));
    assert.ok(argv.includes('-p'));
  }
  assert.ok(fs.existsSync(entry));
});
test('Antigravity reports model-group quotas and leaves an absent five-hour window unknown', () => {
  const bucket = (remaining_fraction, reset_time) => ({ window: 'weekly', remaining_fraction, reset_time });
  const usage = parseAgyQuota({
    status: 'SUCCESS',
    command: { data: { groups: [
      { name: 'Gemini Models', buckets: [bucket(0.75, '1970-01-01T00:00:00Z')] },
      { name: 'Claude and GPT models', buckets: [bucket(0, '2030-01-01T00:00:00Z')] }
    ] } }
  });
  assert.deepEqual(usage.groups.map(group => [group.name, group.weeklyRemaining, group.weeklyReset]), [
    ['Gemini Models', 75, null],
    ['Claude and GPT models', 0, '2030-01-01T00:00:00.000Z']
  ]);
  assert.equal(usage.weeklyRemaining, 0);
  assert.equal(usage.fiveHourRemaining, null);
});

test('Antigravity adapter supports multi-account via authentication storage slots', () => {
  const adapter = createAgyAdapter();
  assert.equal(adapter.capabilities.multiAccount, true);
  assert.equal(adapter.capabilities.quotaAware, true);
  assert.deepEqual(adapter.resolveAccountEnv({ home: '/legacy-profile' }), {});
  assert.deepEqual(adapter.resolveAccountEnv({ authMode: 'isolated' }), { AGY_UNIFIED_LOGIN: 'false' });
  assert.deepEqual(adapter.resolveAccountUnset({ authMode: 'file' }),
    ['AGY_UNIFIED_LOGIN', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'AGY_ADC_AUTH']);
});

test('Command Code converts used credits to remaining quota and preserves a valid partial response', () => {
  const warnings = [];
  const usage = parseCommandCodeQuota({ windowLimits: {
    fiveHour: { used: '0', cap: 100, resetAt: 0 },
    weekly: { used: 12, cap: 40, resetAt: Date.UTC(2030, 0, 1) }
  } }, warning => warnings.push(warning));
  assert.equal(usage.fiveHourRemaining, null);
  assert.equal(usage.weeklyRemaining, 70);
  assert.equal(usage.weeklyReset, '2030-01-01T00:00:00.000Z');
  assert.equal(warnings.length, 1);
  assert.equal(parseCommandCodeQuota({ windowLimits: { limited: false } }).source, 'unlimited');
});
