import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { scanRunningTasks, scanMultipleRunningTasks } from '../scripts/running-tasks.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/running-tasks.mjs', import.meta.url));
const NOW = new Date(2026, 10, 5, 12, 34, 56);
const CLOSE_REASON = '비정상 종료로 정리됨(프로세스 없음)';

function makeDataDir(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orchestrator-running-tasks-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

function makeJob(id, pid, options = {}) {
  const job = {
    id,
    status: 'running',
    phase: 'running',
    pid,
    workspaceRoot: `/workspace/${id}`,
    ...options
  };
  if (!Object.hasOwn(options, 'startedAt') && !Object.hasOwn(options, 'createdAt')) {
    job.startedAt = NOW.toISOString();
  }
  return job;
}

function writeWorkspace(dataDir, workspaceId, jobs, {
  stateMtime = NOW,
  omitJobFiles = [],
  jobFileOverrides = {}
} = {}) {
  const dir = path.join(dataDir, 'state', workspaceId);
  const jobsDir = path.join(dir, 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const state = { workspaceId, preserved: { keep: true }, jobs };
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  fs.utimesSync(stateFile, stateMtime, stateMtime);
  for (const job of jobs) {
    if (omitJobFiles.includes(job.id)) continue;
    const jobFile = path.join(jobsDir, `${path.basename(job.id)}.json`);
    const value = { ...job, ...jobFileOverrides[job.id] };
    fs.writeFileSync(jobFile, `${JSON.stringify(value, null, 2)}\n`);
  }
  return { dir, jobsDir, stateFile };
}

function makeInspector({ alive = () => true, lines = new Map(), commandLines } = {}) {
  const aliveCalls = [];
  const bulkCalls = [];
  return {
    aliveCalls,
    bulkCalls,
    async isAlive(pid) {
      aliveCalls.push(pid);
      return alive(pid);
    },
    async commandLines(pids) {
      bulkCalls.push([...pids]);
      if (commandLines) return commandLines([...pids]);
      return new Map(pids.map(pid => [pid, lines instanceof Map ? lines.get(pid) : lines[pid]]));
    }
  };
}

function companionLine(args = 'task') {
  return `node /plugin/scripts/codex-companion.mjs ${args}`;
}

function cutoffFor(now) {
  const cutoff = new Date(now);
  cutoff.setDate(cutoff.getDate() - 1);
  cutoff.setHours(0, 0, 0, 0);
  return cutoff;
}

function snapshotTree(root) {
  const result = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      const stat = fs.statSync(file);
      const relative = path.relative(root, file).split(path.sep).join('/');
      result.push({
        relative,
        type: entry.isDirectory() ? 'directory' : 'file',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        bytes: entry.isFile() ? fs.readFileSync(file).toString('base64') : null
      });
      if (entry.isDirectory()) visit(file);
    }
  }
  visit(root);
  return result;
}

test('reports task --resume jobs, model forms, and createdAt fallback', async t => {
  const dataDir = makeDataDir(t);
  const createdAt = new Date(NOW.getTime() - 60_000).toISOString();
  const jobs = [
    makeJob('separate-model', 101, { threadId: 'task-a' }),
    makeJob('equals-model', 102, { targetThreadId: 'task-b', createdAt }),
    makeJob('without-model', 103, { threadId: 'task-c' })
  ];
  writeWorkspace(dataDir, 'workspace-a', jobs);
  const inspector = makeInspector({ lines: new Map([
    [101, companionLine('task --resume separate-model --model gpt-6.1-sol')],
    [102, companionLine('task --model=gpt-6.1-luna')],
    [103, companionLine('task --resume without-model')]
  ]) });

  const result = await scanRunningTasks({ dataDir, now: () => NOW, close: false, inspector });

  assert.deepEqual(result, {
    count: 3,
    tasks: [
      { taskId: 'task-a', jobId: 'separate-model', workspaceRoot: '/workspace/separate-model', pid: 101,
        model: 'gpt-6.1-sol', startedAt: NOW.toISOString() },
      { taskId: 'task-b', jobId: 'equals-model', workspaceRoot: '/workspace/equals-model', pid: 102,
        model: 'gpt-6.1-luna', startedAt: createdAt },
      { taskId: 'task-c', jobId: 'without-model', workspaceRoot: '/workspace/without-model', pid: 103,
        model: null, startedAt: NOW.toISOString() }
    ],
    closed: [],
    skipped: []
  });
  assert.deepEqual(inspector.bulkCalls, [[101, 102, 103]]);
  assert.deepEqual(inspector.aliveCalls, [101, 102, 103]);
});

test('includes old running jobs and closes dead ones', async t => {
  const dataDir = makeDataDir(t);
  const old = new Date(NOW.getTime() - 48 * 3600_000).toISOString();
  writeWorkspace(dataDir, 'old', [makeJob('live', 201, { startedAt: old, tier: 'pro' }), makeJob('dead', 202, { startedAt: old })], { stateMtime: new Date(old) });
  const result = await scanRunningTasks({ dataDir, now: () => NOW, inspector: makeInspector({ alive: pid => pid === 201, lines: new Map([[201, companionLine()]]) }) });
  assert.equal(result.count, 1); assert.equal(result.tasks[0].tier, 'pro'); assert.equal(result.closed[0].jobId, 'dead');
});
test('null PID grace and multi-account bulk query', async t => {
  const a = makeDataDir(t), b = makeDataDir(t);
  writeWorkspace(a, 'a', [makeJob('pending', null), makeJob('a', 11)]);
  writeWorkspace(b, 'b', [makeJob('b', 12)]);
  const inspector = makeInspector({ lines: new Map([[11, companionLine()], [12, companionLine()]]) });
  const results = await scanMultipleRunningTasks([{ key: 'a', dataDir: a }, { key: 'b', dataDir: b }], { now: () => NOW, inspector, close: true });
  assert.deepEqual(inspector.bulkCalls, [[11, 12]]);
  assert.equal(results.get('a').skipped[0].reason, 'pid_pending_grace');
  assert.equal(Object.hasOwn(results.get('a').tasks[0], 'tier'), false);
  const expired = await scanRunningTasks({ dataDir: a, now: () => new Date(NOW.getTime() + 61_000), inspector });
  assert.equal(expired.closed[0].jobId, 'pending');
  writeWorkspace(b, 'pending', [makeJob('zero', null)]);
  const zero = await scanRunningTasks({ dataDir: b, now: () => NOW, inspector, nullPidGraceMs: 0 });
  assert.equal(zero.closed[0].jobId, 'zero');
});

test('checks duplicate task jobs newest first and stops at the first live process', async t => {
  const dataDir = makeDataDir(t);
  const jobs = [
    makeJob('older', 301, { threadId: 'shared-task', startedAt: new Date(NOW.getTime() - 180_000).toISOString() }),
    makeJob('middle', 302, { threadId: 'shared-task', startedAt: new Date(NOW.getTime() - 120_000).toISOString() }),
    makeJob('newest', 303, { threadId: 'shared-task', startedAt: new Date(NOW.getTime() - 60_000).toISOString() })
  ];
  const { stateFile, jobsDir } = writeWorkspace(dataDir, 'workspace-a', jobs);
  const inspector = makeInspector({
    alive: pid => {
      if (pid === 301) throw new Error('older job must remain unexamined');
      return pid === 302;
    },
    lines: new Map([[302, companionLine('task --model gpt-6.1-sol')]])
  });

  const result = await scanRunningTasks({ dataDir, now: () => NOW, inspector });

  assert.equal(result.count, 1);
  assert.deepEqual(result.tasks, [{ taskId: 'shared-task', jobId: 'middle',
    workspaceRoot: '/workspace/middle', pid: 302, model: 'gpt-6.1-sol',
    startedAt: jobs[1].startedAt }]);
  assert.deepEqual(inspector.aliveCalls, [303, 302]);
  assert.deepEqual(inspector.bulkCalls, [[301, 302, 303]]);
  assert.deepEqual(result.closed, [{ jobId: 'newest', taskId: 'shared-task',
    workspaceRoot: '/workspace/newest', pid: 303, reason: CLOSE_REASON }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobsDir, 'newest.json'), 'utf8')).status, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobsDir, 'older.json'), 'utf8')).status, 'running');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).jobs.find(job => job.id === 'older').status, 'running');
});

test('groups by targetThreadId and treats jobs without either task id separately', async t => {
  const dataDir = makeDataDir(t);
  const jobs = [
    makeJob('target-older', 401, { targetThreadId: 'target-task', startedAt: new Date(NOW.getTime() - 60_000).toISOString() }),
    makeJob('target-newer', 402, { targetThreadId: 'target-task' }),
    makeJob('anonymous-a', 403),
    makeJob('anonymous-b', 404)
  ];
  writeWorkspace(dataDir, 'workspace-a', jobs);
  const inspector = makeInspector({ lines: new Map(jobs.map(job => [job.pid, companionLine()])) });

  const result = await scanRunningTasks({ dataDir, now: () => NOW, close: false, inspector });

  assert.equal(result.count, 3);
  assert.deepEqual(result.tasks.map(task => [task.taskId, task.jobId]), [
    ['target-task', 'target-newer'], [null, 'anonymous-a'], [null, 'anonymous-b']
  ]);
  assert.deepEqual(inspector.aliveCalls, [402, 403, 404]);
});

test('unknown command lines keep live jobs open and report them as skipped', async t => {
  for (const mode of ['null', 'throw']) {
    const dataDir = makeDataDir(t);
    const job = makeJob(`unknown-${mode}`, mode === 'null' ? 501 : 502);
    const { dir, jobsDir, stateFile } = writeWorkspace(dataDir, 'workspace-a', [job]);
    const beforeJob = fs.readFileSync(path.join(jobsDir, `${job.id}.json`));
    const beforeState = fs.readFileSync(stateFile);
    const inspector = makeInspector({
      commandLines: async pids => {
        if (mode === 'throw') throw new Error('process query unavailable');
        return new Map(pids.map(pid => [pid, null]));
      }
    });

    const result = await scanRunningTasks({ dataDir, now: () => NOW, inspector });

    assert.equal(result.count, 1);
    assert.equal(result.tasks[0].jobId, job.id);
    assert.equal(result.tasks[0].model, null);
    assert.deepEqual(result.closed, []);
    assert.deepEqual(result.skipped, [{ jobId: job.id, reason: 'command_line_unavailable' }]);
    assert.deepEqual(inspector.aliveCalls, [job.pid]);
    assert.deepEqual(fs.readFileSync(path.join(jobsDir, `${job.id}.json`)), beforeJob);
    assert.deepEqual(fs.readFileSync(stateFile), beforeState);
    assert.equal(fs.existsSync(path.join(dir, 'state.lock')), false);
  }
});

test('closes null, dead, and reused PIDs while preserving other job fields', async t => {
  const dataDir = makeDataDir(t);
  const jobs = [
    makeJob('null-pid', null, { custom: 'kept-null' }),
    makeJob('dead-pid', 601, { custom: 'kept-dead' }),
    makeJob('reused-pid', 602, { custom: 'kept-reused' }),
    makeJob('wrong-command', 603, { custom: 'kept-wrong-command' })
  ];
  const { jobsDir, stateFile, dir } = writeWorkspace(dataDir, 'workspace-a', jobs);
  const completedAt = new Date(NOW.getTime() + 1234).toISOString();
  const inspector = makeInspector({
    alive: pid => pid !== 601,
    lines: new Map([
      [602, 'node /plugin/another-script.mjs task --model gpt-6.1-sol'],
      [603, 'node /plugin/scripts/codex-companion.mjs status --model gpt-6.1-luna']
    ])
  });

  const result = await scanRunningTasks({ dataDir, now: () => new Date(completedAt), inspector, nullPidGraceMs: 0 });

  assert.equal(result.count, 0);
  assert.deepEqual(result.tasks, []);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.closed.map(item => item.jobId), ['null-pid', 'dead-pid', 'reused-pid', 'wrong-command']);
  assert.deepEqual(result.closed.map(item => item.reason), jobs.map(() => CLOSE_REASON));
  assert.deepEqual(inspector.bulkCalls, [[601, 602, 603]]);
  assert.deepEqual(inspector.aliveCalls, [601, 602, 603]);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(state.preserved, { keep: true });
  for (const job of jobs) {
    const fileJob = JSON.parse(fs.readFileSync(path.join(jobsDir, `${job.id}.json`), 'utf8'));
    const indexJob = state.jobs.find(item => item.id === job.id);
    for (const updated of [fileJob, indexJob]) {
      assert.equal(updated.custom, job.custom);
      assert.equal(updated.status, 'failed');
      assert.equal(updated.phase, 'failed');
      assert.equal(updated.pid, null);
      assert.equal(updated.completedAt, completedAt);
      assert.equal(updated.errorMessage, CLOSE_REASON);
    }
  }
  assert.equal(fs.existsSync(path.join(dir, 'state.lock')), false);
});

test('close:false leaves every file byte and mtime unchanged', async t => {
  const dataDir = makeDataDir(t);
  const job = makeJob('readonly-api', 701);
  writeWorkspace(dataDir, 'workspace-a', [job]);
  const before = snapshotTree(dataDir);
  const inspector = makeInspector({ alive: () => false, lines: new Map() });

  const result = await scanRunningTasks({ dataDir, now: () => NOW, close: false, inspector });

  assert.deepEqual(result.closed, []);
  assert.equal(result.count, 0);
  assert.deepEqual(snapshotTree(dataDir), before);
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'workspace-a', 'state.lock')), false);
});

test('re-reads a candidate before closing it and preserves a terminal update', async t => {
  const dataDir = makeDataDir(t);
  const job = makeJob('raced-job', 801);
  const { jobsDir, stateFile } = writeWorkspace(dataDir, 'workspace-a', [job]);
  const jobFile = path.join(jobsDir, `${job.id}.json`);
  const inspector = makeInspector({
    alive: () => {
      const current = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
      fs.writeFileSync(jobFile, `${JSON.stringify({ ...current, status: 'completed', phase: 'completed' }, null, 2)}\n`);
      return false;
    }
  });

  const result = await scanRunningTasks({ dataDir, now: () => NOW, inspector });

  assert.deepEqual(result.closed, []);
  assert.equal(JSON.parse(fs.readFileSync(jobFile, 'utf8')).status, 'completed');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).jobs[0].status, 'running');
});

test('does not write when a live lock holder prevents close', async t => {
  const dataDir = makeDataDir(t);
  const job = makeJob('locked-job', 901);
  const { dir } = writeWorkspace(dataDir, 'workspace-a', [job]);
  const lockFile = path.join(dir, 'state.lock');
  fs.writeFileSync(lockFile, String(process.pid));
  const before = snapshotTree(dataDir);
  const previousTimeout = process.env.CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS;
  process.env.CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS = '1';
  try {
    const result = await scanRunningTasks({
      dataDir,
      now: () => NOW,
      inspector: makeInspector({ alive: () => false })
    });
    assert.deepEqual(result.closed, []);
    assert.deepEqual(result.skipped, [{ jobId: job.id, reason: 'state_lock_timeout' }]);
    assert.deepEqual(snapshotTree(dataDir), before);
  } finally {
    if (previousTimeout === undefined) delete process.env.CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS;
    else process.env.CODEX_COMPANION_STATE_LOCK_TIMEOUT_MS = previousTimeout;
  }
});

test('takes over a stale lock and closes a dead job', async t => {
  const dataDir = makeDataDir(t);
  const job = makeJob('stale-lock-job', 902);
  const { dir } = writeWorkspace(dataDir, 'workspace-a', [job]);
  const lockFile = path.join(dir, 'state.lock');
  fs.writeFileSync(lockFile, String(process.pid));
  const expired = new Date(Date.now() - 61_000);
  fs.utimesSync(lockFile, expired, expired);

  const result = await scanRunningTasks({
    dataDir,
    now: () => NOW,
    inspector: makeInspector({ alive: () => false })
  });

  assert.deepEqual(result.closed.map(item => item.jobId), [job.id]);
  assert.deepEqual(result.skipped, []);
  assert.equal(fs.existsSync(lockFile), false);
});

test('CLI emits JSON and defaults to a byte-for-byte readonly scan', t => {
  const dataDir = makeDataDir(t);
  const job = makeJob('cli-readonly', null, { startedAt: new Date().toISOString() });
  writeWorkspace(dataDir, 'workspace-cli', [job], { stateMtime: new Date() });
  const before = snapshotTree(dataDir);

  const child = spawnSync(process.execPath, [SCRIPT, dataDir], {
    encoding: 'utf8',
    windowsHide: true
  });

  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.deepEqual(result, { count: 0, tasks: [], closed: [], skipped: [{ jobId: 'cli-readonly', reason: 'pid_pending_grace' }] });
  assert.deepEqual(snapshotTree(dataDir), before);
  assert.equal(fs.existsSync(path.join(dataDir, 'state', 'workspace-cli', 'state.lock')), false);
});
