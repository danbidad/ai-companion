import assert from 'node:assert/strict';
import test from 'node:test';
import { readFailureMessage, taskFailed, failureNotice } from '../scripts/task-failure.mjs';

const LOG = [
  '[2026-11-11T15:10:00.929Z] Turn started (abc).',
  '[2026-11-11T15:10:56.467Z] Codex error: You’ve hit your usage limit. Upgrade to Pro, or try again at 3:47 AM.',
  '[2026-11-11T15:10:56.480Z] Turn failed.',
  '[2026-11-11T15:10:56.763Z] Final output',
  '',
  '마지막 어시스턴트 메시지'
].join('\n');

const identity = { account: 'vncx', cwd: '/w', codexHome: '/h', wrapper: '/wrapper.mjs' };

test('작업 로그 끝에서 Codex error 사유를 찾는다', () => {
  assert.match(readFailureMessage('x.log', { read: () => LOG }), /usage limit/);
  assert.equal(readFailureMessage('x.log', { read: () => '[t] Turn started.\n' }), null);
  assert.equal(readFailureMessage(undefined), null);
  assert.equal(readFailureMessage('missing.log', { read: () => { throw new Error('ENOENT'); } }), null);
});

test('종료 코드, payload.status, 저장된 job 상태 중 하나라도 실패면 실패다', () => {
  assert.equal(taskFailed({ exitCode: 1, payload: { status: 0 }, job: { status: 'completed' } }), true);
  assert.equal(taskFailed({ exitCode: 0, payload: { status: 1 }, job: { status: 'completed' } }), true);
  assert.equal(taskFailed({ exitCode: 0, payload: { status: 0 }, job: { status: 'failed' } }), true);
  assert.equal(taskFailed({ exitCode: 0, payload: { status: 0 }, job: { status: 'completed' } }), false);
  assert.equal(taskFailed({ exitCode: 0, payload: null, job: undefined }), false);
});

test('한도 오류 실패 알림은 usage_limit 으로 분류하고 이어가기 명령을 싣는다', () => {
  const { orchestratorFailure: failure } = failureNotice({
    identity, taskId: 'thread-1', resumeOptions: ['--danger'], exitCode: 1,
    payload: { status: 1, taskId: 'thread-1' }, job: { logFile: 'x.log', status: 'failed' }, readLog: () => LOG
  });
  assert.equal(failure.type, 'usage_limit');
  assert.equal(failure.usageLimit, true);
  assert.equal(failure.action, 'retry_with_other_account');
  assert.equal(failure.account, 'vncx');
  assert.equal(failure.taskId, 'thread-1');
  assert.match(failure.message, /usage limit/);
  assert.ok(failure.commands.status.includes('thread-1'));
  assert.ok(failure.commands.resume.includes('--danger'));
});

test('한도와 무관한 실패는 worker_failed 이고 사유가 없으면 안내 문구를 싣는다', () => {
  const other = failureNotice({
    identity, taskId: 'thread-2', exitCode: 1, payload: { status: 1 },
    job: { logFile: 'x.log' }, readLog: () => '[t] Codex error: network unreachable\n'
  }).orchestratorFailure;
  assert.equal(other.type, 'worker_failed');
  assert.equal(other.usageLimit, false);
  assert.equal(other.action, 'report_to_orchestrator');

  const unknown = failureNotice({ identity, exitCode: 1, payload: null, job: undefined }).orchestratorFailure;
  assert.equal(unknown.type, 'worker_failed');
  assert.match(unknown.message, /status/);
  assert.equal(unknown.commands, undefined);
});

// Structured usage-limit codes outrank generic rate-limit symptoms, while ordinary retry wording stays a worker failure.
test('분류기는 usage limit과 429 rate limit을 구분하고 단순 재시도 문구를 과분류하지 않는다', () => {
  const notice = payload => failureNotice({ identity, exitCode: 1, payload, job: { status: 'failed' } }).orchestratorFailure;
  assert.equal(notice({ failure: { code: 'usage_limit_reached', httpStatus: 429 } }).type, 'usage_limit');
  assert.equal(notice({ failure: { httpStatus: 429, code: 'rate_limit_exceeded' } }).type, 'rate_limit');
  assert.equal(notice({ failure: { code: 'insufficient_quota', message: 'quota exceeded' } }).type, 'usage_limit');
  assert.equal(notice({ failure: { message: 'try again at 3:00 AM' } }).type, 'worker_failed');
});

// Stored string failure statuses are recognized by the same predicate as numeric failures.
test('문자열 failed 상태를 작업 실패로 판정한다', () => {
  assert.equal(taskFailed({ exitCode: 0, payload: { status: 'failed' }, job: null }), true);
});

// Failure lookup scans the full bounded tail so late diagnostics survive logs larger than 16 KiB.
test('16KB 이후 로그 끝부분에서도 Codex error를 찾는다', () => {
  const text = `${'x'.repeat(20 * 1024)}\nCodex error: quota exceeded\n`;
  assert.equal(readFailureMessage('large.log', { read: () => text }), 'quota exceeded');
});
