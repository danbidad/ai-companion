import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskMonitor } from '../scripts/task-monitor.mjs';

// Unit tests must not inherit the orchestrator context of their caller.
delete process.env.CODEX_ORCHESTRATOR_CONTEXT;

function fixture(t, options = {}) {
  let time = 0;
  const output = [];
  const monitor = createTaskMonitor({ job: { id: 'job-1', workspaceRoot: '/workspace' } }, {
    warnMs: 100, initialReportMs: 100, reportWarnMs: 200, repeatMs: 300,
    checkIntervalMs: 2147483647, now: () => time,
    write: line => output.push(JSON.parse(line)), exit: () => {}, ...options
  });
  t.after(() => monitor.stop());
  return {
    monitor, output,
    at(value) { time = value; },
    warnings: () => output.filter(event => event.orchestratorWarning).map(event => event.orchestratorWarning)
  };
}

test('continued activity still warns about a missing initial report', t => {
  const f = fixture(t);
  f.monitor.start('stdio');
  for (const time of [50, 99, 100]) {
    f.at(time);
    f.monitor.touch('command');
    f.monitor.check();
  }
  const [warning] = f.warnings();
  assert.equal(f.warnings().length, 1);
  assert.equal(warning.type, 'missing_initial_report');
  assert.equal(warning.silentMs, 100);
  assert.equal(warning.thresholdMs, 100);
  assert.equal(warning.activitiesSinceReport, 3);
  assert.equal(warning.repeated, false);
  assert.equal(warning.warnCount, 1);
  assert.equal(warning.transport, 'stdio');
  f.at(399);
  f.monitor.touch('reasoning');
  f.monitor.check();
  assert.equal(f.warnings().length, 1);
  f.at(400);
  f.monitor.touch('reasoning');
  f.monitor.check();
  assert.equal(f.warnings()[1].warnCount, 2);
  assert.equal(f.warnings()[1].repeated, true);
});

test('initial monitor selection preserves account usage warnings as structured metadata', () => {
  const previousContext = process.env.CODEX_ORCHESTRATOR_CONTEXT;
  const selectionWarnings = [
    { type: 'usage_lookup_failed', source: 'server', reason: 'synthetic timeout' },
    { type: 'usage_fallback', account: 'sample', source: 'unknown', reason: 'no local usage',
      assumedFiveHourRemaining: 100, assumedWeeklyRemaining: 100 }
  ];
  process.env.CODEX_ORCHESTRATOR_CONTEXT = JSON.stringify({
    account: 'sample', codexHome: '/sample-home', cwd: '/workspace', taskId: 'sample-task',
    selection: { account: 'sample', source: 'unknown', warnings: selectionWarnings }
  });

  try {
    const output = [];
    const monitor = createTaskMonitor({ job: { id: 'job-1', threadId: 'sample-task', workspaceRoot: '/workspace' } }, {
      warnMs: 0, initialReportMs: 0, reportWarnMs: 0, write: line => output.push(JSON.parse(line)), exit: () => {}
    });
    monitor.start('stdio');

    assert.equal(output.length, 1);
    assert.equal(output[0].orchestratorSelection.source, 'unknown');
    assert.deepEqual(output[0].orchestratorSelection.warnings, selectionWarnings);
    assert.equal(Object.hasOwn(output[0], 'orchestratorWarning'), false);
  } finally {
    if (previousContext === undefined) delete process.env.CODEX_ORCHESTRATOR_CONTEXT;
    else process.env.CODEX_ORCHESTRATOR_CONTEXT = previousContext;
  }
});

test('activity does not postpone report warnings or their repetitions; reports reset them', t => {
  const f = fixture(t);
  f.at(10);
  f.monitor.report({ workerReport: { text: 'started' } });
  for (const time of [100, 209, 210, 509, 510]) {
    f.at(time);
    f.monitor.touch('command');
    f.monitor.check();
  }
  assert.deepEqual(f.warnings().map(w => [w.type, w.silentMs, w.repeated, w.warnCount]), [
    ['worker_no_report', 200, false, 1], ['worker_no_report', 500, true, 2]
  ]);
  assert.equal(f.warnings()[1].activitiesSinceReport, 5);
  f.at(520);
  f.monitor.report({ workerReport: { text: 'progress' } });
  f.monitor.check();
  assert.equal(f.warnings().length, 2);
  f.at(719);
  f.monitor.touch('command');
  f.monitor.check();
  assert.equal(f.warnings().length, 2);
  f.at(720);
  f.monitor.check();
  assert.deepEqual([f.warnings()[2].repeated, f.warnings()[2].warnCount, f.warnings()[2].activitiesSinceReport], [false, 1, 1]);
});

test('inactivity uses only touches and keeps repetition state independent of reports', t => {
  const f = fixture(t);
  f.at(100);
  f.monitor.check();
  assert.deepEqual(f.warnings().map(w => w.type), ['worker_inactivity', 'missing_initial_report']);
  f.at(399);
  f.monitor.report({ workerReport: { text: 'still working' } });
  f.monitor.check();
  assert.equal(f.warnings().length, 2);
  f.at(400);
  f.monitor.check();
  assert.equal(f.warnings()[2].type, 'worker_inactivity');
  assert.equal(f.warnings()[2].warnCount, 2);
  assert.equal(f.warnings()[2].silentMs, 400);
  f.monitor.touch('command');
  f.at(499);
  f.monitor.check();
  assert.equal(f.warnings().length, 3);
  f.at(500);
  f.monitor.check();
  assert.equal(f.warnings()[3].type, 'worker_inactivity');
  assert.equal(f.warnings()[3].warnCount, 1);
  assert.equal(f.warnings()[3].repeated, false);
  assert.equal(f.warnings()[3].silentMs, 100);
});

for (const disabled of ['warnMs', 'initialReportMs', 'reportWarnMs']) {
  test(`zero ${disabled} disables only its warning`, t => {
    const f = fixture(t, { [disabled]: 0 });
    assert.equal(f.monitor.enabled, true);
    f.at(100);
    f.monitor.check();
    assert.deepEqual(f.warnings().map(w => w.type), [
      ...(disabled === 'warnMs' ? [] : ['worker_inactivity']),
      ...(disabled === 'initialReportMs' ? [] : ['missing_initial_report'])
    ]);
    f.monitor.report({ workerReport: { text: 'progress' } });
    f.at(300);
    f.monitor.check();
    assert.equal(f.warnings().some(w => w.type === 'worker_no_report'), disabled !== 'reportWarnMs');
  });
}

test('all nonpositive thresholds disable the timer', t => {
  const f = fixture(t, { warnMs: 0, initialReportMs: -1, reportWarnMs: 0,
    checkIntervalMs: { valueOf() { throw new Error('timer must not be created'); } } });
  assert.equal(f.monitor.enabled, false);
  f.at(10000);
  f.monitor.check();
  assert.deepEqual(f.output, []);
});

test('only worker reports advance progress sequence and reset activity counts', t => {
  const f = fixture(t);
  f.monitor.touch('command');
  f.monitor.report(null);
  f.monitor.report({ threadId: 'sample-task', turnId: 'turn-1' });
  f.monitor.report({ workerReport: { text: '' } });
  assert.equal(f.output.filter(event => event.orchestratorProgress).length, 0);
  f.monitor.report({ workerReport: { text: 'first', sequence: 99 } });
  f.at(10);
  f.monitor.report({ workerReport: { text: 'second' } });
  assert.deepEqual(f.output.filter(event => event.orchestratorProgress).map(event => event.orchestratorProgress.report.sequence), [1, 2]);
  assert.equal(f.output.filter(event => event.orchestratorProgress)[1].orchestratorProgress.taskId, 'sample-task');
  assert.equal(Object.hasOwn(f.output.filter(event => event.orchestratorProgress)[1].orchestratorProgress, 'turnId'), false);
  f.at(210);
  f.monitor.check();
  assert.equal(f.warnings().find(w => w.type === 'worker_no_report').activitiesSinceReport, 0);
});

test('stop forces exit with a lingering_handles warning after the grace period', async () => {
  const output = [];
  let exited = 0;
  const monitor = createTaskMonitor({ job: { id: 'job-1', workspaceRoot: '/workspace' } }, {
    warnMs: 0, initialReportMs: 0, reportWarnMs: 0, exitGraceMs: 10,
    write: line => output.push(JSON.parse(line)), exit: () => { exited++; }
  });
  monitor.stop();
  assert.equal(exited, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(exited, 1);
  const warning = output.at(-1).orchestratorWarning;
  assert.equal(warning.type, 'lingering_handles');
  assert.equal(warning.action, 'forced_exit');
  assert.ok(Array.isArray(warning.handles));
});

test('no handle is emitted before task creation and all commands then use taskId', t => {
  const f = fixture(t);
  f.monitor.start('stdio');
  assert.equal(f.output.length, 0);
  f.at(100); f.monitor.check();
  for (const event of f.output) {
    const value = Object.values(event)[0];
    assert.equal(Object.hasOwn(value, 'commands'), false);
    assert.equal(Object.hasOwn(value, 'taskId'), false);
    assert.equal(Object.hasOwn(value, 'jobId'), false);
    assert.equal(Object.hasOwn(value, 'turnId'), false);
  }
  f.output.length = 0;
  f.monitor.report({ threadId: 'stable-task', workerReport: { text: 'plan' } });
  f.at(300); f.monitor.check();
  for (const event of f.output) {
    const value = Object.values(event)[0];
    assert.equal(value.taskId, 'stable-task');
    assert.equal(Object.hasOwn(value, 'jobId'), false);
    assert.equal(Object.hasOwn(value, 'turnId'), false);
    assert.deepEqual(Object.keys(value.commands), ['status', 'result', 'cancel', 'resume']);
    for (const command of Object.values(value.commands)) {
      assert.ok(command.includes('stable-task'));
      assert.ok(!command.includes('job-1'));
    }
  }
});
