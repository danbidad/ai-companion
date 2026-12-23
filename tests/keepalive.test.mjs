import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { initConfig, resolveExecutionPlan } from '../src/core/config.mjs';
import { evaluateKeepAlive, runKeepAliveDaemon, stopKeepAlive } from '../src/core/keepalive.mjs';
import { createSession, getSessionActivity } from '../src/core/sessions.mjs';
import { readEvents, readResult, readTask, updateTaskMeta, writeResult } from '../src/core/store.mjs';
import { prepareNewTask, prepareResumeTask, runTaskWorker } from '../src/core/worker-runtime.mjs';

async function makeHome(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ai-companion-keepalive-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('evaluateKeepAlive pings while session has active workers and stops on idle or missing session', () => {
  const baseTime = Date.parse('2026-12-16T10:00:00.000Z');
  const task = {
    taskId: 'tsk_arch',
    status: 'completed',
    agentSessionId: 'conv-1',
    session: 'ses_1',
    completedAt: new Date(baseTime).toISOString(),
    keepAlive: { enabled: true, intervalMs: 45 * 60_000, idleStopMs: 15 * 60_000, maxPings: 12, pingCount: 0 }
  };
  const continueResult = { structuredOutput: { status: 'continue' } };

  // Active worker in session + 50m elapsed -> shouldPing: true
  const activeHit = evaluateKeepAlive({
    task, result: continueResult,
    sessionActivity: { activeCount: 1, latestActivityMs: baseTime + 40 * 60_000 },
    now: baseTime + 50 * 60_000
  });
  assert.equal(activeHit.active, true);
  assert.equal(activeHit.shouldPing, true);

  // No active workers + 65m idle (> 60m idleStopMs) -> auto stop
  const idleStop = evaluateKeepAlive({
    task: { ...task, keepAlive: { ...task.keepAlive, idleStopMs: 60 * 60_000 } }, result: continueResult,
    sessionActivity: { activeCount: 0, latestActivityMs: baseTime },
    now: baseTime + 65 * 60_000
  });
  assert.equal(idleStop.active, false);
  assert.equal(idleStop.reason, 'session_idle');

  // Architect returned status: "done" -> keep alive until idle timeout (follow-up requests may still arrive)
  const doneKeep = evaluateKeepAlive({
    task, result: { runNumber: 1, structuredOutput: { status: 'done' } },
    sessionActivity: { activeCount: 1, latestActivityMs: baseTime + 1000 },
    now: baseTime + 2000
  });
  assert.equal(doneKeep.active, true);
  assert.equal(doneKeep.reason, 'session_active_tasks');

  const done = { runNumber: 1, structuredOutput: { status: 'done' } };
  for (const status of ['starting', 'running']) {
    assert.equal(evaluateKeepAlive({
      task: { ...task, status, runCount: 2 }, result: done, now: baseTime
    }).reason, 'task_running');
  }
  assert.equal(evaluateKeepAlive({ task: { ...task, runCount: 1 }, result: done, now: baseTime + 20 * 60_000 }).reason, 'session_idle');

  // Task without a session cannot track main-session activity -> refuse infinite keep-alive
  const noSession = evaluateKeepAlive({
    task: { ...task, session: null }, result: continueResult,
    sessionActivity: null, now: baseTime + 50 * 60_000
  });
  assert.equal(noSession.active, false);
  assert.equal(noSession.reason, 'no_doc_session');
});

test('runKeepAliveDaemon preserves schema/options, refreshes cache while worker runs, and auto-stops when session goes idle', async t => {
  const homeDir = await makeHome(t);
  const config = initConfig({ homeDir });
  const session = createSession({ name: 'ka-test', cwd: homeDir, homeDir });

  const adapterCalls = [];
  const registry = new Map([['mock-arch', {
    id: 'mock-arch',
    displayName: 'Mock Arch',
    kind: 'plugin',
    capabilities: {
      streaming: false, resume: true, structuredOutput: 'native',
      sandboxModes: ['read-only', 'workspace-write', 'danger'], multiAccount: false, quotaAware: false
    },
    checkAvailability: async () => ({ available: true, binary: 'mock' }),
    async execute(ctx) {
      adapterCalls.push({
        prompt: ctx.prompt, sessionId: ctx.sessionId, model: ctx.model,
        effort: ctx.effort, sandbox: ctx.sandbox
      });
      return {
        rawOutput: '---\nstatus: continue\nsummary: plan\n---\n# Plan',
        sessionId: 'arch-native-session',
        exitCode: 0,
        failure: null,
        metadata: { tokenUsage: { cache_read_tokens: 95_000 } }
      };
    }
  }]]);

  const plan = resolveExecutionPlan({
    config, role: 'architect', agent: 'mock-arch', cwd: homeDir,
    session: session.sessionId, doc: 'plan-01.md',
    keepAlive: true, keepAliveIntervalMs: 1000, keepAliveIdleMs: 2000
  });
  const archTask = prepareNewTask({ promptText: 'Design system.', plan, homeDir });
  const archResult = await runTaskWorker(archTask.taskId, { homeDir, registry, config });
  assert.equal(archResult.status, 'completed');
  assert.equal(archResult.reportStatus, 'continue');

  // Create a sibling running worker in the same session to represent active work.
  const siblingPlan = resolveExecutionPlan({
    config, agent: 'mock-arch', model: 'mock-model', effort: 'medium', sandbox: 'read-only', cwd: homeDir, session: session.sessionId, keepAlive: false
  });
  const sibling = prepareNewTask({ promptText: 'Implement task.', plan: siblingPlan, homeDir });
  updateTaskMeta(sibling.taskId, { status: 'running', pid: process.pid, pidCreatedAt: null }, { homeDir });

  // Simulate clock advancing: first 1500ms while sibling runs (triggers 1 ping),
  // then sibling finishes and 5000ms pass with no activity (triggers session_idle stop).
  let clock = Date.now();
  let step = 0;
  const daemonOutcome = await runKeepAliveDaemon(archTask.taskId, {
    homeDir, registry, config,
    now: () => clock,
    isAlive: pid => pid === process.pid,
    async sleep() {
      step += 1;
      if (step === 1) {
        clock += 1_500; // past 1000ms interval while sibling is running -> triggers ping #1
      } else if (step === 2) {
        updateTaskMeta(sibling.taskId, { status: 'completed', completedAt: new Date(clock).toISOString() }, { homeDir });
        clock += 5_000; // past 2000ms idleStopMs with no active workers -> stops automatically
      } else {
        throw new Error('Daemon should have stopped on session_idle');
      }
    }
  });

  assert.equal(daemonOutcome.started, true);
  assert.equal(daemonOutcome.stopReason, 'session_idle');
  const mainAndPingCalls = adapterCalls.filter(call => !call.prompt.startsWith('[startup-probe]'));
  assert.equal(mainAndPingCalls.length, 2, '1 original run + 1 keep-alive ping');
  assert.match(mainAndPingCalls[1].prompt, /^\[keep-alive\]/);
  assert.equal(mainAndPingCalls[1].sessionId, 'arch-native-session');
  assert.equal(mainAndPingCalls[1].model, mainAndPingCalls[0].model);
  assert.equal(mainAndPingCalls[1].effort, mainAndPingCalls[0].effort);

  // Original result.json and runCount must remain completely untouched by the ping.
  const afterMeta = readTask(archTask.taskId, { homeDir });
  const afterResult = readResult(archTask.taskId, { homeDir });
  assert.equal(afterMeta.runCount, 1);
  assert.equal(afterMeta.keepAlive.pingCount, 1);
  assert.equal(afterMeta.keepAlive.lastCacheReadTokens, 95_000);
  assert.equal(afterMeta.keepAlive.status, 'stopped');
  assert.equal(afterMeta.keepAlive.stopReason, 'session_idle');
  assert.equal(afterResult.reportSummary, 'plan');

  const events = readEvents(archTask.taskId, { homeDir }).events;
  assert.ok(events.some(e => e.type === 'keepalive.started'));
  assert.ok(events.some(e => e.type === 'keepalive.ping' && e.cacheReadTokens === 95_000));
  assert.ok(events.some(e => e.type === 'keepalive.stopped' && e.reason === 'session_idle'));
});

test('getSessionActivity ignores dead zombie worker PIDs and stopKeepAlive disables immediately', async t => {
  const homeDir = await makeHome(t);
  const config = initConfig({ homeDir });
  const session = createSession({ name: 'zombie', cwd: homeDir, homeDir });
  const plan = resolveExecutionPlan({ config, role: 'architect', cwd: homeDir, session: session.sessionId });
  const task = prepareNewTask({ promptText: 'Plan', plan, homeDir });
  const zombie = prepareNewTask({
    promptText: 'Dead worker',
    plan: resolveExecutionPlan({ config, agent: 'codex', model: 'gpt-test', effort: 'medium', sandbox: 'read-only', cwd: homeDir, session: session.sessionId }),
    homeDir
  });
  updateTaskMeta(zombie.taskId, { status: 'running', pid: 999999 }, { homeDir });

  const activity = getSessionActivity(session.sessionId, {
    homeDir, tasks: [readTask(task.taskId, { homeDir }), readTask(zombie.taskId, { homeDir })],
    excludeTaskId: task.taskId, isAlive: () => false
  });
  assert.equal(activity.activeCount, 0, 'dead worker PID must not keep session alive');

  writeResult(task.taskId, { taskId: task.taskId, runNumber: 1, status: 'completed', structuredOutput: { status: 'continue' } }, { homeDir });
  updateTaskMeta(task.taskId, { status: 'running', agentSessionId: 'conv-1' }, { homeDir });
  let stopped;
  await runKeepAliveDaemon(task.taskId, {
    homeDir, config, isAlive: () => false,
    sleep: async () => { stopped = stopKeepAlive(task.taskId, { homeDir, reason: 'manual' }); }
  });
  assert.equal(stopped.keepAlive.enabled, false);
  assert.equal(stopped.keepAlive.status, 'stopped');
  assert.equal(stopped.keepAlive.stopReason, 'manual');
  const repeated = stopKeepAlive(task.taskId, { homeDir, reason: 'second stop' });
  assert.deepEqual(repeated, stopped);
  const events = readEvents(task.taskId, { homeDir }).events.filter(event => event.type === 'keepalive.stopped');
  assert.deepEqual(events.map(event => event.reason), ['manual']);
});

test('keep-alive ping does not self-reset idle timer when intervalMs < idleStopMs, and resume re-enables keep-alive', async t => {
  const homeDir = await makeHome(t);
  const config = initConfig({ homeDir });
  const session = createSession({ name: 'ka-self-idle', cwd: homeDir, homeDir });

  const registry = new Map([['mock-arch', {
    id: 'mock-arch',
    displayName: 'Mock Arch',
    kind: 'plugin',
    capabilities: {
      streaming: false, resume: true, structuredOutput: 'native',
      sandboxModes: ['read-only', 'workspace-write', 'danger'], multiAccount: false, quotaAware: false
    },
    checkAvailability: async () => ({ available: true, binary: 'mock' }),
    async execute() {
      return {
        rawOutput: '---\nstatus: continue\nsummary: plan\n---\n# Plan',
        sessionId: 'arch-sess-2',
        exitCode: 0,
        failure: null
      };
    }
  }]]);

  // intervalMs (45m) < idleStopMs (60m): scaled down to 4500ms / 6000ms.
  const plan = resolveExecutionPlan({
    config, role: 'architect', agent: 'mock-arch', cwd: homeDir,
    session: session.sessionId, doc: 'plan-01.md',
    keepAlive: true, keepAliveIntervalMs: 4500, keepAliveIdleMs: 6000
  });
  const archTask = prepareNewTask({ promptText: 'Design.', plan, homeDir });
  await runTaskWorker(archTask.taskId, { homeDir, registry, config });

  // No sibling workers running; at +5000ms (< 6000ms idle) ping #1 fires and updates task.updatedAt,
  // then at +6500ms (> 6000ms since last real session activity) daemon MUST stop on session_idle.
  let clock = Date.now();
  let step = 0;
  const outcome = await runKeepAliveDaemon(archTask.taskId, {
    homeDir, registry, config,
    now: () => clock,
    async sleep() {
      step += 1;
      if (step === 1) clock += 5_000;
      else if (step === 2) clock += 1_500; // total 6500ms since completion, only 1500ms since ping #1
      else throw new Error('Ping must not self-reset the session idle timer');
    }
  });

  assert.equal(outcome.stopReason, 'session_idle');
  const stoppedMeta = readTask(archTask.taskId, { homeDir });
  assert.equal(stoppedMeta.keepAlive.pingCount, 1);
  assert.equal(stoppedMeta.keepAlive.status, 'stopped');

  // Later, main session resumes architect -> keep-alive is re-enabled and pingCount resets to 0.
  const resumed = prepareResumeTask(archTask.taskId, {
    promptText: 'Back from break, continue.', overrides: {}, homeDir, config
  });
  assert.equal(resumed.keepAlive.enabled, true);
  assert.equal(resumed.keepAlive.pingCount, 0);
  assert.equal(resumed.keepAlive.stopReason, null);
});
