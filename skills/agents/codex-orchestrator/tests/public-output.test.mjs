import assert from 'node:assert/strict';
import test from 'node:test';
import { publicPayload, renderPublicOutput } from '../scripts/public-output.mjs';

const jobs = [{ id: 'task-abc-123', threadId: 'sample-task' }];
const hidden = /threadId|turnId|targetThreadId|jobFile|stateFile|logFile/;

test('result metadata uses taskId while plugin-rendered text stays unchanged', () => {
  const rendered = 'Job: task-abc-123\nFailed task-list-item.';
  const payload = publicPayload({ job: { id: 'task-abc-123', status: 'failed' }, storedJob: { id: 'task-abc-123', rendered, jobFile: '/task-abc-123.json', stateFile: '/state.json', logFile: '/task-abc-123.log' } }, jobs);
  assert.doesNotMatch(JSON.stringify(payload), /jobId|jobFile|logFile|stateFile/);
  assert.equal(payload.job.taskId, 'sample-task');
  assert.equal(payload.storedJob.rendered, rendered);
  assert.equal(renderPublicOutput('result', payload), `Task: sample-task\n${rendered}\n`);
});

test('cancel reports taskId without the internal record ID', () => {
  const payload = publicPayload({ jobId: 'task-abc-123', status: 'cancelled' }, [], 'sample-task');
  assert.deepEqual(payload, { status: 'cancelled', taskId: 'sample-task' });
  assert.equal(renderPublicOutput('cancel', payload), 'Cancelled running job for taskId sample-task.\n');
});

test('pre-task status records keep jobId and a null taskId without commands or file handles', () => {
  const payload = publicPayload({ running: [{ id: 'task-abc-123', status: 'running', threadId: null, commands: null, logFile: '/task-abc-123.log' }] }, [], null, { status: true });
  assert.deepEqual(payload.running[0], { status: 'running', taskId: null, jobId: 'task-abc-123' });
  assert.equal(renderPublicOutput('status', payload), 'Task not created | Job: task-abc-123 | running\n');
});

for (const field of ['summary', 'rendered', 'errorMessage', 'rawOutput', 'stdout', 'text']) {
  test(`${field} preserves worker text and known internal IDs literally`, () => {
    const text = 'task-list-item review-list-item plan-review-list-item job-list-item task-abc-123';
    const payload = publicPayload({ storedJob: { id: 'task-abc-123', [field]: text } }, jobs);
    assert.equal(payload.storedJob[field], text);
    assert.equal(payload.storedJob.taskId, 'sample-task');
  });
}

for (const command of ['status', 'result', 'cancel']) {
  test(`${command} keeps only the permitted metadata fields`, () => {
    const source = command === 'status'
      ? { job: { id: 'task-abc-123', threadId: 'sample-task', turnId: 'private-status', status: 'running' } }
      : command === 'result'
        ? { job: { id: 'task-abc-123', threadId: 'sample-task', turnId: 'private-result' }, storedJob: { turnId: 'private-stored', result: { turnId: 'private-nested', rawOutput: 'done' } } }
        : { jobId: 'task-abc-123', turnId: 'private-cancel', status: 'cancelled' };
    const payload = publicPayload(source, jobs, 'sample-task', { status: command === 'status' });
    assert.doesNotMatch(JSON.stringify(payload), hidden);
    assert.doesNotMatch(renderPublicOutput(command, payload), /thread|execution|turnId|private-/);
    assert.match(JSON.stringify(payload), /sample-task/);
    if (command === 'status') {
      assert.equal(payload.job.jobId, 'task-abc-123');
      assert.equal(renderPublicOutput(command, payload), 'Task: sample-task | Job: task-abc-123 | running\n');
    } else assert.doesNotMatch(JSON.stringify(payload), /jobId/);
  });
}

test('status retains every record even with matching taskId, status and summary', () => {
  const source = { running: [
    { id: 'task-aaa-111', threadId: 'same-task', status: 'running', summary: 'same' },
    { id: 'task-bbb-222', threadId: 'same-task', status: 'running', summary: 'same' },
    { id: 'task-ccc-333', status: 'running' },
    { id: 'task-ddd-444', status: 'running' }
  ] };
  const payload = publicPayload(source, [], null, { status: true });
  assert.equal(payload.running.length, 4);
  assert.deepEqual(payload.running.map(item => item.jobId), source.running.map(item => item.id));
  assert.deepEqual(payload.running.map(item => item.taskId), ['same-task', 'same-task', null, null]);
  const lines = renderPublicOutput('status', payload).trimEnd().split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines.filter(line => line.startsWith('Task: same-task | Job:')).length, 2);
  assert.equal(lines.filter(line => line.startsWith('Task not created | Job:')).length, 2);
});

test('plugin-authored terminology is preserved', () => {
  const rendered = 'Job: stored execution. Turn interrupt failed.';
  const payload = publicPayload({ storedJob: { rendered } });
  assert.equal(payload.storedJob.rendered, rendered);
});

test('plugin object and interrupt keys retain their original names and values', () => {
  const source = { job: { id: 'task-abc-123', threadId: 'sample-task', jobClass: 'task' }, storedJob: { result: { rawOutput: 'done' } }, jobs: [{ jobClass: 'review' }], turnInterruptAttempted: true, turnInterrupted: false };
  const payload = publicPayload(source, jobs);
  assert.deepEqual(Object.keys(payload), ['job', 'storedJob', 'jobs', 'turnInterruptAttempted', 'turnInterrupted']);
  assert.equal(payload.job.jobClass, 'task');
  assert.equal(payload.job.taskId, 'sample-task');
  assert.equal(payload.jobs[0].jobClass, 'review');
  assert.equal(payload.turnInterruptAttempted, true);
  assert.equal(payload.turnInterrupted, false);
  assert.doesNotMatch(JSON.stringify(payload), /storedTask|taskClass|interruptAttempted|"tasks"/);
});

// The public boundary must sanitize known metadata fields while preserving the worker's opaque structured result.
test('structured output keeps worker fields verbatim while nested stored results drop private turn IDs', () => {
  const structuredOutput = {
    id: 'worker-id', jobId: 'worker-job', logFile: 'worker-log',
    threadId: 'worker-thread', commands: { run: ['node', 'worker'] },
    job: { id: 'nested-job', turnId: 'nested-turn' }
  };
  const source = {
    structuredOutput,
    storedJob: { result: { structuredOutput, turnId: 'stored-turn' } }
  };
  const payload = publicPayload(source, jobs);

  assert.deepEqual(payload.structuredOutput, structuredOutput);
  assert.deepEqual(payload.storedJob.result.structuredOutput, structuredOutput);
  assert.equal(payload.storedJob.result.turnId, undefined);
});

test('task and result render structuredOutput as pretty JSON and surface schemaError warnings', () => {
  const structured = { status: 'completed', summary: 'done', changed_files: ['a.js'], verification: [], blockers: [] };
  const taskPayload = publicPayload({ rawOutput: '{"status":"completed"}', structuredOutput: structured, threadId: 'sample-task' }, jobs);
  assert.equal(renderPublicOutput('task', taskPayload), `${JSON.stringify(structured, null, 2)}\n`);

  const resultPayload = publicPayload({ job: { id: 'task-abc-123' }, storedJob: { id: 'task-abc-123', result: { rawOutput: '{}', structuredOutput: structured } } }, jobs);
  assert.equal(renderPublicOutput('result', resultPayload), `Task: sample-task\n${JSON.stringify(structured, null, 2)}\n`);

  const invalidPayload = publicPayload({ rawOutput: 'plain text', structuredOutput: null, schemaError: 'Invalid JSON output: unexpected token' }, jobs);
  assert.equal(renderPublicOutput('task', invalidPayload), '[Schema validation failed: Invalid JSON output: unexpected token]\nplain text\n');
});
