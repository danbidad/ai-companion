import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAdapterRegistry } from '../src/adapters/registry.mjs';
import { initConfig, resolveExecutionPlan } from '../src/core/config.mjs';
import { createSession, detectHostSessionId, listSessions, readSession, resolveResultDocPath } from '../src/core/sessions.mjs';
import { prepareNewTask, prepareResumeTask, runTaskWorker } from '../src/core/worker-runtime.mjs';

async function makeHome(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ai-companion-sessions-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('sessions create, list, read, and guard against path traversal', async t => {
  const homeDir = await makeHome(t);
  const created = createSession({ name: 'winusb perf', cwd: homeDir, homeDir });
  assert.match(created.sessionId, /^ses_\d{8}_\d{6}_winusb-perf$/);
  assert.ok(fs.existsSync(created.dir));
  assert.ok(fs.existsSync(created.promptsDir));

  const fetched = readSession(created.sessionId, { homeDir });
  assert.equal(fetched.dir, created.dir);
  const listed = listSessions({ homeDir });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, created.sessionId);

  const doc = resolveResultDocPath({
    sessionId: created.sessionId, docName: 'plan-01', role: 'architect', taskId: 'tsk_1', homeDir
  });
  assert.equal(doc, path.join(created.dir, 'plan-01.md'));
  assert.throws(() => resolveResultDocPath({
    sessionId: created.sessionId, docName: '../escape.md', role: 'architect', taskId: 'tsk_1', homeDir
  }), /stay inside the session directory/i);
});

test('worker-runtime passes the session directory and saves final reports on run and resume', async t => {
  const homeDir = await makeHome(t);
  const config = initConfig({ homeDir });
  const session = createSession({ name: 'handoff', cwd: homeDir, homeDir });
  const prompts = [];

  const registry = new Map([['mock-doc', {
    id: 'mock-doc',
    displayName: 'Mock Doc',
    kind: 'plugin',
    capabilities: {
      streaming: false, resume: true,
      sandboxModes: ['read-only', 'workspace-write', 'danger'], multiAccount: false, quotaAware: false
    },
    checkAvailability: async () => ({ available: true, binary: 'mock' }),
    async execute(ctx) {
      prompts.push(ctx.prompt);
      assert.equal(ctx.cwd, homeDir);
      assert.equal(ctx.sessionDir, session.dir);
      assert.doesNotMatch(ctx.prompt, /세션 문서 공간/);
      if (ctx.runNumber === 1) {
        return { rawOutput: '---\nstatus: continue\nsummary: Plan 1\n---\n# Custom Worker Plan\n\nSaved by aic.', sessionId: 'sess-1', exitCode: 0, failure: null };
      }
      return { rawOutput: '---\nstatus: completed\nsummary: Run 2\n---\n# Run 2 Output\n\nSaved on resume.', sessionId: 'sess-1', exitCode: 0, failure: null };
    }
  }]]);

  const plan = resolveExecutionPlan({
    config, agent: 'mock-doc', model: 'mock-model', effort: 'medium', sandbox: 'read-only', cwd: homeDir, session: session.sessionId, doc: 'plan-01.md'
  });
  const task = prepareNewTask({ promptText: 'Design the feature.', plan, homeDir });
  assert.equal(task.session, session.sessionId);
  assert.equal(task.resultDoc, path.join(session.dir, 'plan-01.md'));

  const result1 = await runTaskWorker(task.taskId, { homeDir, registry, config });
  assert.equal(result1.status, 'completed');
  assert.equal(result1.reportStatus, 'continue');
  assert.equal(result1.resultDoc, path.join(session.dir, 'plan-01.md'));
  assert.equal(result1.resultDocSource, 'aic');
  assert.match(result1.rawOutput, /Saved by aic/, '--doc without --doc-only keeps rawOutput');
  assert.match(fs.readFileSync(result1.resultDoc, 'utf8'), /Saved by aic/);

  assert.throws(() => resolveExecutionPlan({
    config, agent: 'mock-doc', model: 'mock-model', effort: 'medium', sandbox: 'read-only', cwd: homeDir, docOnly: true
  }), /--doc-only requires --doc/);

  const resumed = prepareResumeTask(task.taskId, {
    promptText: 'Review worker reports.', overrides: { doc: 'report-02.md', docOnly: true }, homeDir, config
  });
  assert.equal(resumed.session, session.sessionId);
  assert.equal(resumed.resultDoc, path.join(session.dir, 'report-02.md'));

  const result2 = await runTaskWorker(task.taskId, { homeDir, registry, config });
  assert.equal(result2.status, 'completed');
  assert.equal(result2.reportStatus, 'completed');
  assert.equal(result2.reportSummary, 'Run 2');
  assert.equal(result2.rawOutput, null, '--doc-only omits rawOutput from result');
  assert.equal(result2.resultDoc, resumed.resultDoc);
  assert.equal(result2.resultDocSource, 'aic');
  assert.match(fs.readFileSync(result2.resultDoc, 'utf8'), /Saved on resume/);
  const taskPrompts = prompts.filter(prompt => !prompt.startsWith('[startup-probe]'));
  assert.equal(taskPrompts.length, 2);
});

test('auto-detects host chat session ID only when --doc is used, keeping standalone calls session-free', async t => {
  const homeDir = await makeHome(t);
  const config = initConfig({ homeDir });

  assert.equal(detectHostSessionId({ ANTIGRAVITY_ROOT_CONVERSATION_ID: 'root-abc', ANTIGRAVITY_CONVERSATION_ID: 'child-xyz' }), 'root-abc');
  assert.equal(detectHostSessionId({ CODEX_THREAD_ID: 'thr_123' }), 'thr_123');
  assert.equal(detectHostSessionId({ CLAUDE_CODE_SESSION_ID: 'cl_456' }), 'cl_456');
  assert.equal(detectHostSessionId({ OPENCODE_SESSION_ID: 'oc_789' }), 'oc_789');
  assert.equal(detectHostSessionId({}), null);

  // Without --doc (e.g. luna-subagent), no session document workspace is attached.
  const standalone = resolveExecutionPlan({
    config, role: 'explore', cwd: homeDir, env: { CODEX_THREAD_ID: 'thr_123' }
  });
  assert.equal(standalone.session, null);
  assert.equal(standalone.doc, null);

  // With --doc (orchestrator / full-orchestrator), host chat session ID is auto-detected.
  const docPlan = resolveExecutionPlan({
    config, role: 'architect', cwd: homeDir, doc: 'plan-01.md', env: { CODEX_THREAD_ID: 'thr_123' }
  });
  assert.equal(docPlan.session, 'thr_123');
  assert.equal(docPlan.doc, 'plan-01.md');
});
